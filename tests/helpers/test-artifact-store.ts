import { randomUUID } from "node:crypto";
import type { IArtifactStore } from "@/modules";
import type {
	ArtifactDownloadResult,
	ArtifactObject,
	ArtifactPutInput,
} from "@/types/artifact";

export type TestDrive = Map<string, { artifact: ArtifactObject; data: Uint8Array }>;

/**
 * In-memory IArtifactStore for tests. Stores created on the same `drive`
 * with `shared` behave like agents on a shared drive, exchanging `mem://`
 * links. Real stores live in ain-adk-providers.
 */
export class TestArtifactStore implements IArtifactStore {
	public createShareUrl?: IArtifactStore["createShareUrl"];
	public openShareUrl?: IArtifactStore["openShareUrl"];

	constructor(
		private drive: TestDrive = new Map(),
		shared = false,
	) {
		if (shared) {
			this.createShareUrl = async (artifactId) => `mem://drive/${artifactId}`;
			this.openShareUrl = async (url) => {
				const artifactId = url.startsWith("mem://drive/")
					? url.slice("mem://drive/".length)
					: "";
				return this.drive.has(artifactId)
					? this.openDownload(artifactId)
					: undefined;
			};
		}
	}

	async put(input: ArtifactPutInput): Promise<ArtifactObject> {
		const { data, ...rest } = input;
		const artifact: ArtifactObject = {
			...rest,
			artifactId: randomUUID(),
			status: "ready",
			size: data.byteLength,
			createdAt: Date.now(),
		};
		this.drive.set(artifact.artifactId, { artifact, data });
		return artifact;
	}

	async get(artifactId: string): Promise<ArtifactObject | undefined> {
		return this.drive.get(artifactId)?.artifact;
	}

	async delete(artifactId: string): Promise<void> {
		this.drive.delete(artifactId);
	}

	async listByThread(threadId: string): Promise<ArtifactObject[]> {
		return [...this.drive.values()]
			.map((entry) => entry.artifact)
			.filter((artifact) => artifact.threadId === threadId);
	}

	async openDownload(artifactId: string): Promise<ArtifactDownloadResult> {
		const entry = this.drive.get(artifactId);
		if (!entry) {
			throw new Error("Artifact not found");
		}
		return {
			body: entry.data,
			mimeType: entry.artifact.mimeType,
			fileName: entry.artifact.name,
			contentLength: entry.artifact.size,
			metadata: entry.artifact.metadata,
		};
	}
}
