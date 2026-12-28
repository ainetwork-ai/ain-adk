import type { ArtifactContentResolver } from "@/types/artifact";
import type {
	ArtifactContentPart,
	CanonicalMessageObject,
	MessageRole,
} from "@/types/memory";

/**
 * One message as the model sees it: a role and plain text. `artifacts` lists
 * the files attached to that message (already described in `text`), for
 * providers that can replay them as native input.
 */
export type ContextMessage = {
	role: MessageRole;
	text: string;
	artifacts?: ArtifactContentPart[];
};

/** Per-turn material appended after the stored history. */
export type TurnContext = {
	attachedDocuments?: string;
	priorResults: string[];
	/** This turn's multipart input (text + artifact references). */
	input?: CanonicalMessageObject;
	/** Present when native artifact input is allowed for this turn. */
	resolveArtifactContent?: ArtifactContentResolver;
};
