import { getArtifactModule } from "@/config/modules.js";
import type { IArtifactStore } from "@/modules/artifacts/base.artifact.js";
import { EXTRACTED_TEXT_MAX_CHARS } from "@/modules/artifacts/extract-text.js";
import type { ArtifactContentPart } from "@/types/memory.js";
import type { StreamEvent } from "@/types/stream.js";
import { loggers } from "@/utils/logger.js";
import { INLINE_RESULT_MAX_CHARS, toResultFile } from "@/utils/result-file.js";

/** Who a stored tool output belongs to; `storeArtifacts: false` skips storing. */
export type ToolOutputContext = {
	userId?: string;
	threadId?: string;
	storeArtifacts?: boolean;
};

function safeGetArtifactStore(): IArtifactStore | undefined {
	try {
		return getArtifactModule()?.getStore();
	} catch {
		// Modules not initialized (standalone module usage): no artifact storage.
		return undefined;
	}
}

function safeGetArtifactOptions() {
	try {
		return getArtifactModule()?.getOptions();
	} catch {
		return undefined;
	}
}

type BinaryBlock = { data: string; mimeType: string; name: string };

/** Recognizes MCP binary content blocks: image/audio base64 and resource blobs. */
function extractBinaryBlock(
	block: unknown,
	toolName: string,
	index: number,
): BinaryBlock | undefined {
	if (!block || typeof block !== "object") {
		return undefined;
	}
	const candidate = block as {
		type?: string;
		data?: unknown;
		mimeType?: unknown;
		resource?: { uri?: unknown; mimeType?: unknown; blob?: unknown };
	};

	if (
		(candidate.type === "image" || candidate.type === "audio") &&
		typeof candidate.data === "string" &&
		typeof candidate.mimeType === "string"
	) {
		const subtype = candidate.mimeType.split("/")[1]?.split("+")[0] || "bin";
		return {
			data: candidate.data,
			mimeType: candidate.mimeType,
			name: `${toolName}-output-${index}.${subtype}`,
		};
	}

	if (
		candidate.type === "resource" &&
		typeof candidate.resource?.blob === "string"
	) {
		const uri =
			typeof candidate.resource.uri === "string" ? candidate.resource.uri : "";
		return {
			data: candidate.resource.blob,
			mimeType:
				typeof candidate.resource.mimeType === "string"
					? candidate.resource.mimeType
					: "application/octet-stream",
			name:
				uri.split("/").filter(Boolean).pop() ||
				`${toolName}-output-${index}.bin`,
		};
	}

	return undefined;
}

/**
 * Replaces binary content blocks with artifact references (when a store is
 * configured) or omission notes, so base64 payloads never reach model
 * context. Returns the sanitized content plus artifact_ready events.
 */
export async function storeToolOutputs(
	toolName: string,
	content: unknown,
	context?: { userId?: string; threadId?: string; storeArtifacts?: boolean },
): Promise<{ content: unknown; events: StreamEvent[] }> {
	if (!Array.isArray(content)) {
		return { content, events: [] };
	}

	const skipStore = context?.storeArtifacts === false;
	const store = skipStore ? undefined : safeGetArtifactStore();
	const events: StreamEvent[] = [];
	const blocks = await Promise.all(
		content.map(async (block, index) => {
			const binary = extractBinaryBlock(block, toolName, index);
			if (!binary) {
				return store
					? replaceLargeTextBlock(
							toolName,
							block,
							index,
							store,
							context,
							events,
						)
					: block;
			}

			const bytes = Buffer.from(binary.data, "base64");
			if (store) {
				try {
					const artifact = await store.put({
						name: binary.name,
						mimeType: binary.mimeType,
						data: bytes,
						userId: context?.userId,
						threadId: context?.threadId,
					});
					const part: ArtifactContentPart = {
						kind: "artifact",
						artifactId: artifact.artifactId,
						name: artifact.name,
						mimeType: artifact.mimeType,
						size: artifact.size,
						downloadUrl: `/api/artifacts/${artifact.artifactId}/download`,
					};
					events.push({ event: "artifact_ready", data: part });
					return { type: (block as { type?: string }).type, artifact: part };
				} catch (error) {
					loggers.agent.warn("Failed to store tool binary output", {
						toolName,
						error,
					});
					return {
						type: (block as { type?: string }).type,
						mimeType: binary.mimeType,
						note: `binary content omitted (${bytes.byteLength} bytes; failed to store artifact)`,
					};
				}
			}

			return {
				type: (block as { type?: string }).type,
				mimeType: binary.mimeType,
				note: `binary content omitted (${bytes.byteLength} bytes; ${skipStore ? "artifact not stored for this run" : "artifact storage not configured"})`,
			};
		}),
	);
	return { content: blocks, events };
}

/**
 * Saves an oversized text result as a file (CSV for tabular data) and
 * leaves the model a short preview. The complete result reaches the user
 * and peer agents as that file, so no row depends on a model copying it.
 */
async function replaceLargeTextBlock(
	toolName: string,
	block: unknown,
	index: number,
	store: IArtifactStore,
	context: { userId?: string; threadId?: string } | undefined,
	events: StreamEvent[],
): Promise<unknown> {
	const text = (block as { type?: string; text?: unknown })?.text;
	const options = safeGetArtifactOptions();
	const limit = options?.inlineResultMaxChars ?? INLINE_RESULT_MAX_CHARS;
	if (
		(block as { type?: string })?.type !== "text" ||
		typeof text !== "string" ||
		text.length <= limit
	) {
		return block;
	}

	try {
		const file = toResultFile(
			text,
			options?.modelTextMaxChars ?? EXTRACTED_TEXT_MAX_CHARS,
		);
		const artifact = await store.put({
			name: `${toolName}-result-${index}.${file.extension}`,
			mimeType: file.mimeType,
			data: file.data,
			userId: context?.userId,
			threadId: context?.threadId,
			previewText: file.preview,
			previewStatus: "ready",
		});
		const part: ArtifactContentPart = {
			kind: "artifact",
			artifactId: artifact.artifactId,
			name: artifact.name,
			mimeType: artifact.mimeType,
			size: artifact.size,
			downloadUrl: `/api/artifacts/${artifact.artifactId}/download`,
			previewText: file.preview,
		};
		events.push({ event: "artifact_ready", data: part });
		return {
			type: "text",
			file: artifact.name,
			rows: file.rows,
			columns: file.columns,
			...(file.complete
				? { content: file.preview }
				: { preview: file.preview }),
			note: file.complete
				? "The complete result is in `content`; it was also saved as this file, which is attached to the answer as is. Use the content freely, but point to the file instead of reproducing all of its rows."
				: "The complete result was saved as this file and is attached to the answer as is. Only the preview is shown here: describe the result and point to the file, do not reproduce or reconstruct its rows.",
		};
	} catch (error) {
		loggers.agent.warn("Failed to store large tool result as a file", {
			toolName,
			error,
		});
		return block;
	}
}
