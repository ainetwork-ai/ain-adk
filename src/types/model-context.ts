import type { MessageRole } from "@/types/memory";

/** One message as the model sees it: a role and plain text. */
export type ContextMessage = { role: MessageRole; text: string };

/** Per-turn material appended after the stored history. */
export type TurnContext = {
	attachedDocuments?: string;
	priorResults: string[];
};
