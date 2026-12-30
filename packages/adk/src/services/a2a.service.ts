import { randomUUID } from "node:crypto";
import type { Task, TaskStatusUpdateEvent } from "@a2a-js/sdk";
import type {
	AgentExecutor,
	ExecutionEventBus,
	RequestContext,
} from "@a2a-js/sdk/server";
import { publicErrorMessage } from "@/middlewares/error.middleware.js";
import type { ThreadType } from "@/types/memory.js";
import { loggers } from "@/utils/logger.js";
import type { QueryService } from "./query.service.js";

/**
 * Implements the AgentExecutor interface from the a2a-js-sdk.
 * This service is responsible for the core business logic of executing an A2A task.
 */
export class A2AService implements AgentExecutor {
	private queryService: QueryService;
	/** Running tasks by the SDK's task id; removed when the task ends. */
	private running = new Map<
		string,
		{
			controller: AbortController;
			eventBus: ExecutionEventBus;
			threadId: string;
		}
	>();

	constructor(queryService: QueryService) {
		this.queryService = queryService;
	}

	public isRunning(taskId: string): boolean {
		return this.running.has(taskId);
	}

	/** Called by the SDK for tasks/cancel (after its own owner check). */
	public cancelTask = async (
		taskId: string,
		_eventBus: ExecutionEventBus,
	): Promise<void> => {
		this.abortTask(taskId);
	};

	/**
	 * Aborts a running task: its query stops (see QueryService.handleQuery)
	 * and its final `canceled` status is published here, once. Returns false
	 * when the task is not running or was already aborted.
	 */
	public abortTask(taskId: string): boolean {
		const run = this.running.get(taskId);
		if (!run || run.controller.signal.aborted) return false;
		run.controller.abort();
		loggers.server.info(`Task ${taskId} was canceled.`);
		run.eventBus.publish(
			this.createTaskStatusUpdateEvent(taskId, run.threadId, "canceled"),
		);
		return true;
	}

	private createTaskStatusUpdateEvent = (
		taskId: string,
		contextId: string,
		state: "working" | "failed" | "canceled" | "completed",
		message?: string,
	): TaskStatusUpdateEvent => {
		return {
			kind: "status-update",
			taskId: taskId,
			contextId: contextId,
			status: {
				state: state,
				message: message
					? {
							kind: "message",
							role: "agent",
							messageId: randomUUID(),
							parts: [{ kind: "text", text: message }],
							taskId: taskId,
							contextId: contextId,
						}
					: undefined,
				timestamp: new Date().toISOString(),
			},
			final: state !== "working",
		};
	};

	async execute(
		requestContext: RequestContext,
		eventBus: ExecutionEventBus,
	): Promise<void> {
		const taskId = requestContext.taskId;
		if (this.running.has(taskId)) {
			// The request handler refuses this before the SDK calls us; never
			// replace the running entry (and publish nothing on its bus).
			loggers.server.warn(`Task ${taskId} is already running.`);
			return;
		}
		const userMessage = requestContext.userMessage;
		// A2A context ID === AIN ADK thread ID (the SDK fills in a missing one).
		const threadId = userMessage.contextId as string;

		// The request handler has checked that metadata and parts exist.
		const { agentId: claimedAgentId, type } = userMessage.metadata as {
			agentId: string;
			type: ThreadType;
		};
		// A verified caller (wallet auth) owns the thread; the request's own
		// metadata.agentId is trusted only when /a2a runs without auth.
		const caller = requestContext.context?.user;
		const agentId = caller?.isAuthenticated ? caller.userName : claimedAgentId;
		const existingTask = requestContext.task;

		// The SDK's id: its event bus and tasks/cancel are keyed by it.

		if (!existingTask) {
			const initialTask: Task = {
				kind: "task",
				id: taskId,
				contextId: threadId,
				status: {
					state: "submitted",
					timestamp: new Date().toISOString(),
				},
				history: [userMessage],
				// The thread owner, so the stored task never carries a claimed id.
				metadata: { ...userMessage.metadata, agentId },
				artifacts: [],
			};
			eventBus.publish(initialTask);
		}

		// Logged before any await: thread loading and the LLM calls inside
		// handleQuery emit nothing, so without this line a task that hangs
		// there leaves zero server-side trace of the request ever arriving.
		loggers.server.info(`Task ${taskId} started`, {
			threadId,
			agentId,
			isNewTask: !existingTask,
		});

		const message: string = userMessage.parts
			.filter((part) => part.kind === "text")
			.map((part) => part.text)
			.join("\n");
		if (message.length === 0) {
			loggers.server.warn(`Empty message received for task ${taskId}.`);
			const failureUpdate = this.createTaskStatusUpdateEvent(
				taskId,
				threadId,
				"failed",
				"No message found to process.",
			);
			eventBus.publish(failureUpdate);
			return;
		}

		const controller = new AbortController();
		const { signal } = controller;
		this.running.set(taskId, { controller, eventBus, threadId });

		try {
			const stream = this.queryService.handleQuery(
				{ userId: agentId, type, threadId },
				{ query: message },
				true,
				signal,
			);
			let finalResponseText = "";
			for await (const event of stream) {
				// abortTask already published `canceled`; leaving the loop closes
				// the query stream, which saves any partial answer as interrupted.
				if (signal.aborted) break;

				if (event.event === "text_chunk") {
					finalResponseText += event.data.delta;
				} else if (event.event === "thinking_process") {
					const thinkingProcessUpdate = this.createTaskStatusUpdateEvent(
						taskId,
						threadId,
						"working",
						JSON.stringify(event.data),
					);
					eventBus.publish(thinkingProcessUpdate);
				}
			}

			if (signal.aborted) return;
			const finalUpdate = this.createTaskStatusUpdateEvent(
				taskId,
				threadId,
				"completed",
				finalResponseText,
			);
			eventBus.publish(finalUpdate);
			loggers.server.info(`Task ${taskId} completed successfully.`);
		} catch (error: any) {
			if (signal.aborted) return;
			loggers.server.error(`Error processing task ${taskId}:`, error);
			const errorUpdate = this.createTaskStatusUpdateEvent(
				taskId,
				threadId,
				"failed",
				// The detail is logged above; the caller sees only what the
				// shared rule allows (an AinHttpError's message, else a fixed text).
				`Agent error: ${publicErrorMessage(error)}`,
			);
			eventBus.publish(errorUpdate);
		} finally {
			if (this.running.get(taskId)?.controller === controller) {
				this.running.delete(taskId);
			}
		}
	}
}
