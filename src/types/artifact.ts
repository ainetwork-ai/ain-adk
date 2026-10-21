export type ArtifactStatus = "uploaded" | "processing" | "ready" | "failed";

export type ArtifactPreviewStatus = "pending" | "ready" | "failed";

export type ArtifactRef = {
	artifactId: string;
	name: string;
	mimeType: string;
	size: number;
	downloadUrl?: string;
	previewText?: string;
};

export type ArtifactObject = {
	artifactId: string;
	userId?: string;
	threadId?: string;
	messageId?: string;
	status: ArtifactStatus;
	name: string;
	mimeType: string;
	size: number;
	checksum?: string;
	storageKey: string;
	previewText?: string;
	previewStatus?: ArtifactPreviewStatus;
	metadata?: Record<string, unknown>;
	createdAt: number;
};

export type ArtifactPutInput = {
	name: string;
	mimeType: string;
	data: Uint8Array;
	userId?: string;
	threadId?: string;
	messageId?: string;
	metadata?: Record<string, unknown>;
	previewText?: string;
	previewStatus?: ArtifactPreviewStatus;
};

export type ArtifactDownloadResult = {
	body: Uint8Array;
	mimeType: string;
	fileName?: string;
	contentLength?: number;
	metadata?: Record<string, unknown>;
};

/**
 * Loads an artifact's bytes for native model input. Bound to the requesting
 * user, so ownership and ready-state checks apply to every load. Loaded bytes
 * must never be logged or attached to persisted messages.
 */
export type ArtifactContentResolver = (
	artifactId: string,
) => Promise<ArtifactDownloadResult>;
