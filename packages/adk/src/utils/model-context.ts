import {
	type ArtifactContentPart,
	MessageRole,
	type ThreadObject,
} from "@/types/memory";
import type { ContextMessage, TurnContext } from "@/types/model-context";
import { normalizeMessageParts } from "@/utils/message";
import { messageToPromptText } from "@/utils/message-content";

/**
 * The only place a stored thread becomes what the model sees.
 * Skips thinking messages, prefers `metadata.query` over display text,
 * orders by timestamp (on a copy), then appends the turn's material.
 */
export function toModelHistory(
	thread: ThreadObject | undefined,
	turn?: TurnContext,
): ContextMessage[] {
	const out: ContextMessage[] = [...(thread?.messages ?? [])]
		.filter((m) => m.metadata?.isThinking !== true)
		.sort((a, b) => a.timestamp - b.timestamp)
		.map((m) => {
			const query = m.metadata?.query;
			const artifacts = normalizeMessageParts(m).filter(
				(part): part is ArtifactContentPart => part.kind === "artifact",
			);
			return {
				role: m.role,
				text: typeof query === "string" ? query : messageToPromptText(m),
				...(artifacts.length > 0 && { artifacts }),
			};
		});
	if (turn?.attachedDocuments) {
		out.push({ role: MessageRole.USER, text: turn.attachedDocuments });
	}
	for (const r of turn?.priorResults ?? []) {
		out.push({ role: MessageRole.MODEL, text: r });
	}
	return out;
}
