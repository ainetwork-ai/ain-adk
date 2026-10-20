import type { ArtifactContentResolver } from "./artifact";
import type { Document } from "./document";

export type QueryTextInputPart = {
	kind: "text";
	text: string;
};

export type QueryDataInputPart = {
	kind: "data";
	mimeType: string;
	data: unknown;
};

export type QueryArtifactInputPart = {
	kind: "artifact";
	artifactId: string;
	name?: string;
	mimeType?: string;
	size?: number;
	downloadUrl?: string;
	previewText?: string;
};

export type QueryInputPart =
	| QueryTextInputPart
	| QueryDataInputPart
	| QueryArtifactInputPart;

export type QueryMessageInput = {
	parts: QueryInputPart[];
};

export type QueryExecutionInput = {
	query: string;
	displayQuery?: string;
	input?: QueryMessageInput;
	documentIds?: string[];
	/** Read check for attached documents; mirrors GET /api/document/:id.
	 * Omitted → only the thread owner's documents resolve. */
	canReadDocument?: (document: Document) => Promise<boolean>;
	/** Loads attached artifact bytes for native model input, bound to the
	 * requesting user. Omitted → models only see the text fallback. */
	resolveArtifactContent?: ArtifactContentResolver;
};

/**
 * Workflow execution remains text-first in the initial milestone.
 *
 * The optional `input` field is reserved so workflow execution boundaries can
 * evolve toward structured query input later without another signature rewrite.
 */
export type WorkflowExecutionInput = {
	query: string;
	displayQuery: string;
	input?: QueryMessageInput;
};

export type QueryRequestInput = {
	message?: string;
	displayMessage?: string;
	input?: QueryMessageInput;
};

export type NormalizedQueryRequest = {
	input: QueryMessageInput;
	query: string;
	displayQuery?: string;
};
