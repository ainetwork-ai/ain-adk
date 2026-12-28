import type {
	ArtifactDownloadResult,
	ArtifactObject,
	ArtifactPutInput,
} from "@/types/artifact";

export interface IArtifactStore {
	put(input: ArtifactPutInput): Promise<ArtifactObject>;
	get(artifactId: string): Promise<ArtifactObject | undefined>;
	delete(artifactId: string): Promise<void>;
	openDownload(artifactId: string): Promise<ArtifactDownloadResult>;
	/**
	 * Optional: issues a short-lived, absolute URL that grants read access to
	 * the artifact without ADK auth. Enables file exchange with peer agents
	 * (A2A `file.uri`). The URL itself is the grant, so keep the expiry short.
	 */
	createShareUrl?(
		artifactId: string,
		options?: { expiresInSeconds?: number },
	): Promise<string>;
	/**
	 * Optional: opens a share URL this store issued (possibly from another
	 * agent using the same backing storage). Returns undefined for any URL the
	 * store does not recognize as its own; must never read outside the store.
	 */
	openShareUrl?(url: string): Promise<ArtifactDownloadResult | undefined>;
	/** Optional: enables thread-deletion artifact cleanup when implemented. */
	listByThread?(threadId: string): Promise<ArtifactObject[]>;
}
