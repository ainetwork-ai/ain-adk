import { StatusCodes } from "http-status-codes";
import type { ArtifactContentResolver, ArtifactModule } from "@/modules";
import {
	extractArtifactText,
	isTextExtractable,
} from "@/modules/artifacts/extract-text.js";
import { AinHttpError } from "@/types/agent";
import type {
	ArtifactDownloadResult,
	ArtifactObject,
	ArtifactPutInput,
} from "@/types/artifact";
import type { ArtifactContentPart, MessageContentPart } from "@/types/memory";
import type {
	QueryArtifactInputPart,
	QueryMessageInput,
} from "@/types/message-input";
import { loggers } from "@/utils/logger.js";

/** Lifetime of share URLs handed to peer agents. */
export const SHARE_URL_TTL_SECONDS = 60 * 60;
/** Cap for a peer-shared file when no upload limit is configured. */
export const REMOTE_ARTIFACT_MAX_BYTES = 20 * 1024 * 1024;
/**
 * Cap for a result file a peer agent returned. Not the user upload limit:
 * query results are routinely larger than what users may upload.
 */
// ponytail: imports buffer the whole file in memory; stream store-to-store if results outgrow this
export const IMPORTED_ARTIFACT_MAX_BYTES = 100 * 1024 * 1024;
const REMOTE_FETCH_TIMEOUT_MS = 30_000;

export class ArtifactService {
	private artifactModule?: ArtifactModule;

	constructor(artifactModule?: ArtifactModule) {
		this.artifactModule = artifactModule;
	}

	private getStore() {
		const store = this.artifactModule?.getStore();
		if (!store) {
			throw new AinHttpError(
				StatusCodes.SERVICE_UNAVAILABLE,
				"Artifact module is not initialized",
				"ARTIFACT_STORE_NOT_CONFIGURED",
			);
		}
		return store;
	}

	private assertArtifactAccess(userId: string, artifact: ArtifactObject): void {
		if (artifact.userId && artifact.userId !== userId) {
			throw new AinHttpError(
				StatusCodes.FORBIDDEN,
				"Artifact access denied",
				"ARTIFACT_ACCESS_DENIED",
			);
		}
	}

	private assertArtifactReady(artifact: ArtifactObject): void {
		if (artifact.status !== "ready") {
			throw new AinHttpError(
				StatusCodes.CONFLICT,
				"Artifact is not ready",
				"ARTIFACT_NOT_READY",
			);
		}
	}

	private buildDownloadUrl(artifactId: string): string {
		return `/api/artifacts/${artifactId}/download`;
	}

	public async getArtifact(
		userId: string,
		artifactId: string,
	): Promise<ArtifactObject> {
		const store = this.getStore();
		const artifact = await store.get(artifactId);
		if (!artifact) {
			throw new AinHttpError(
				StatusCodes.NOT_FOUND,
				"Artifact not found",
				"ARTIFACT_NOT_FOUND",
			);
		}

		this.assertArtifactAccess(userId, artifact);
		return artifact;
	}

	public async openDownload(
		userId: string,
		artifactId: string,
	): Promise<ArtifactDownloadResult> {
		await this.getArtifact(userId, artifactId);
		return this.getStore().openDownload(artifactId);
	}

	/** Loader for native model input: owner + ready checks on every load. */
	public createArtifactContentResolver(
		userId: string,
	): ArtifactContentResolver {
		return async (artifactId) => {
			const artifact = await this.getArtifact(userId, artifactId);
			this.assertArtifactReady(artifact);
			return this.getStore().openDownload(artifactId);
		};
	}

	/**
	 * Share URL for a peer agent, or undefined when the store cannot issue
	 * one or the user may not read the artifact. Never throws.
	 */
	private async createShareUrl(
		userId: string,
		artifactId: string,
	): Promise<string | undefined> {
		const store = this.artifactModule?.getStore();
		if (!store?.createShareUrl) {
			return undefined;
		}
		try {
			const artifact = await this.getArtifact(userId, artifactId);
			this.assertArtifactReady(artifact);
			return await store.createShareUrl(artifactId, {
				expiresInSeconds: SHARE_URL_TTL_SECONDS,
			});
		} catch (error) {
			loggers.agent.warn("Artifact share URL not issued", {
				artifactId,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/**
	 * Prepares parts for a peer agent: artifact parts the user may read get a
	 * store-issued share URL as `downloadUrl`. Other parts are returned as is.
	 */
	public async shareArtifactParts<T extends MessageContentPart>(
		userId: string,
		parts: T[],
	): Promise<T[]> {
		return Promise.all(
			parts.map(async (part) => {
				if (part.kind !== "artifact") {
					return part;
				}
				const downloadUrl = await this.createShareUrl(userId, part.artifactId);
				return downloadUrl ? { ...part, downloadUrl } : part;
			}),
		);
	}

	/**
	 * Loader for files a peer agent sent by link. A link is opened by the
	 * store when it recognizes it as its own (shared storage), otherwise only
	 * URLs from `trustedShareOrigins` are fetched (no redirects), so a peer
	 * cannot make this agent request arbitrary hosts. Undefined when neither
	 * is available.
	 */
	public createRemoteArtifactResolver(
		parts: QueryMessageInput["parts"],
		maxBytesOverride?: number,
	): ArtifactContentResolver | undefined {
		const options = this.artifactModule?.getOptions();
		const trusted = options?.trustedShareOrigins ?? [];
		const store = this.artifactModule?.getStore();
		if (!trusted.length && !store?.openShareUrl) {
			return undefined;
		}
		const maxBytes =
			maxBytesOverride ?? options?.maxSizeBytes ?? REMOTE_ARTIFACT_MAX_BYTES;
		const urls = new Map<string, string>();
		for (const part of parts) {
			if (part.kind === "artifact" && part.downloadUrl) {
				urls.set(part.artifactId, part.downloadUrl);
			}
		}

		return async (artifactId) => {
			const raw = urls.get(artifactId);
			const tooLarge = () =>
				new AinHttpError(
					StatusCodes.REQUEST_TOO_LONG,
					"Shared artifact is too large",
					"ARTIFACT_TOO_LARGE",
				);
			const fromStore = raw ? await store?.openShareUrl?.(raw) : undefined;
			if (fromStore) {
				if (fromStore.body.byteLength > maxBytes) {
					throw tooLarge();
				}
				return fromStore;
			}

			let url: URL | undefined;
			try {
				url = raw ? new URL(raw) : undefined;
			} catch {
				url = undefined;
			}
			if (!url || !trusted.includes(url.origin)) {
				throw new AinHttpError(
					StatusCodes.FORBIDDEN,
					"Artifact URL is not from a trusted share origin",
					"ARTIFACT_ACCESS_DENIED",
				);
			}

			const response = await fetch(url, {
				redirect: "error",
				signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS),
			});
			if (!response.ok) {
				throw new AinHttpError(
					StatusCodes.BAD_GATEWAY,
					`Shared artifact fetch failed (${response.status})`,
					"ARTIFACT_NOT_FOUND",
				);
			}
			if (Number(response.headers.get("content-length")) > maxBytes) {
				throw tooLarge();
			}
			// ponytail: buffers the whole body before the size check; stream
			// with a running cap if trusted origins can serve unbounded bodies.
			const body = new Uint8Array(await response.arrayBuffer());
			if (body.byteLength > maxBytes) {
				throw tooLarge();
			}
			return {
				body,
				mimeType:
					response.headers.get("content-type") ?? "application/octet-stream",
				contentLength: body.byteLength,
			};
		};
	}

	/**
	 * Takes ownership of a file a peer agent returned by link: copies it into
	 * this agent's store under the requesting user and thread, so the user can
	 * download it here and thread deletion cleans it up. Falls back to the
	 * peer's reference when the link cannot be opened. Never throws.
	 */
	public async importSharedArtifact(
		userId: string,
		threadId: string | undefined,
		part: ArtifactContentPart,
	): Promise<ArtifactContentPart> {
		const store = this.artifactModule?.getStore();
		const resolve = this.createRemoteArtifactResolver(
			[part],
			IMPORTED_ARTIFACT_MAX_BYTES,
		);
		if (!store || !resolve || !part.downloadUrl) {
			return part;
		}
		try {
			const { body, mimeType } = await resolve(part.artifactId);
			const name = part.name ?? part.artifactId;
			// The peer sends only the link; the text is read here.
			const previewText =
				part.previewText ??
				(await this.readText({
					name,
					mimeType: part.mimeType ?? mimeType,
					data: body,
				}).catch(() => undefined));
			const artifact = await store.put({
				name,
				mimeType: part.mimeType ?? mimeType,
				data: body,
				userId,
				threadId,
				previewText,
				previewStatus: previewText ? "ready" : undefined,
				metadata: { sourceArtifactId: part.artifactId },
			});
			return {
				kind: "artifact",
				artifactId: artifact.artifactId,
				name: artifact.name,
				mimeType: artifact.mimeType,
				size: artifact.size,
				downloadUrl: this.buildDownloadUrl(artifact.artifactId),
				previewText: artifact.previewText,
			};
		} catch (error) {
			loggers.agent.warn("Shared artifact not imported", {
				artifactId: part.artifactId,
				error: error instanceof Error ? error.message : String(error),
			});
			return part;
		}
	}

	/**
	 * Receiving side of a link-shared file: the sender ships only the link,
	 * so text is extracted here from the original. Parts that already carry
	 * preview text, cannot be opened, or have no text to extract are returned
	 * unchanged. Never throws.
	 */
	public async extractRemoteArtifactText(
		input: QueryMessageInput,
	): Promise<QueryMessageInput> {
		const resolve = this.createRemoteArtifactResolver(input.parts);
		if (!resolve) {
			return input;
		}
		const parts = await Promise.all(
			input.parts.map(async (part) => {
				if (
					part.kind !== "artifact" ||
					part.previewText ||
					!part.mimeType ||
					!part.downloadUrl ||
					!isTextExtractable(part.mimeType)
				) {
					return part;
				}
				try {
					const { body } = await resolve(part.artifactId);
					const previewText = await this.readText({
						name: part.name ?? part.artifactId,
						mimeType: part.mimeType,
						data: body,
					});
					return previewText ? { ...part, previewText } : part;
				} catch (error) {
					loggers.agent.warn("Shared artifact text not extracted", {
						artifactId: part.artifactId,
						error: error instanceof Error ? error.message : String(error),
					});
					return part;
				}
			}),
		);
		return { parts };
	}

	/**
	 * Best-effort cleanup of a deleted thread's artifacts. Never throws:
	 * thread deletion must not fail because binaries could not be removed.
	 * No-ops when no artifact module is configured or the store does not
	 * implement `listByThread`.
	 */
	public async deleteThreadArtifacts(
		userId: string,
		threadId: string,
	): Promise<void> {
		try {
			const store = this.artifactModule?.getStore();
			if (!store?.listByThread) {
				return;
			}

			const artifacts = await store.listByThread(threadId);
			await Promise.all(
				artifacts
					.filter((artifact) => !artifact.userId || artifact.userId === userId)
					.map((artifact) => store.delete(artifact.artifactId)),
			);
		} catch (error) {
			loggers.agent.warn("Failed to clean up thread artifacts", {
				threadId,
				error,
			});
		}
	}

	public async deleteArtifact(
		userId: string,
		artifactId: string,
	): Promise<void> {
		await this.getArtifact(userId, artifactId);
		await this.getStore().delete(artifactId);
	}

	private assertUploadAllowed(input: Omit<ArtifactPutInput, "userId">): void {
		const { maxSizeBytes, allowedMimeTypes } =
			this.artifactModule?.getOptions?.() ?? {};

		if (maxSizeBytes !== undefined && input.data.byteLength > maxSizeBytes) {
			throw new AinHttpError(
				StatusCodes.REQUEST_TOO_LONG,
				`Artifact exceeds the maximum upload size of ${maxSizeBytes} bytes`,
				"ARTIFACT_TOO_LARGE",
			);
		}

		if (
			allowedMimeTypes &&
			!allowedMimeTypes.some(
				(allowed) =>
					allowed === input.mimeType ||
					(allowed.endsWith("/*") &&
						input.mimeType.startsWith(allowed.slice(0, -1))),
			)
		) {
			throw new AinHttpError(
				StatusCodes.UNSUPPORTED_MEDIA_TYPE,
				`Artifact mime type '${input.mimeType}' is not allowed`,
				"ARTIFACT_TYPE_NOT_ALLOWED",
			);
		}
	}

	private readText(input: {
		name: string;
		mimeType: string;
		data: Uint8Array;
	}): Promise<string | undefined> {
		return extractArtifactText(
			input,
			this.artifactModule?.getOptions?.().modelTextMaxChars,
		);
	}

	public async uploadArtifact(
		userId: string,
		input: Omit<ArtifactPutInput, "userId">,
	): Promise<ArtifactObject> {
		this.assertUploadAllowed(input);
		let preview: Pick<ArtifactPutInput, "previewText" | "previewStatus"> = {};
		try {
			const previewText = await this.readText(input);
			if (previewText !== undefined) {
				preview = { previewText, previewStatus: "ready" };
			}
		} catch {
			loggers.agent.warn("Failed to extract artifact text", {
				name: input.name,
				mimeType: input.mimeType,
			});
			preview = { previewStatus: "failed" };
		}
		return this.getStore().put({
			...input,
			...preview,
			userId,
		});
	}

	public async resolveQueryInputArtifacts(
		userId: string,
		input: QueryMessageInput,
	): Promise<QueryMessageInput> {
		const parts = await Promise.all(
			input.parts.map(async (part) => {
				if (part.kind !== "artifact") {
					return part;
				}

				const artifact = await this.getArtifact(userId, part.artifactId);
				this.assertArtifactReady(artifact);

				const resolvedPart: QueryArtifactInputPart = {
					kind: "artifact",
					artifactId: artifact.artifactId,
					name: artifact.name,
					mimeType: artifact.mimeType,
					size: artifact.size,
					downloadUrl: this.buildDownloadUrl(artifact.artifactId),
					previewText: artifact.previewText,
				};

				return resolvedPart;
			}),
		);

		return { parts };
	}
}
