import type { Task } from "@a2a-js/sdk";
import {
	A2AError,
	type ServerCallContext,
	type TaskStore,
} from "@a2a-js/sdk/server";
import { Router } from "express";
import { getAgent } from "@/config/agent";
import { container } from "@/container";
import { A2AController } from "../controllers/a2a.controller.js";

const HOUR_MS = 60 * 60 * 1000;
/** A finished task not saved for this long is dropped. */
const FINISHED_TASK_TTL_MS = HOUR_MS;
/** An unfinished task (working, waiting for input, ...) is kept this long. */
const UNFINISHED_TASK_TTL_MS = 24 * HOUR_MS;
const FINISHED_STATES = new Set([
	"completed",
	"failed",
	"canceled",
	"rejected",
]);
/** Expired tasks are swept on save, at most this often. */
const SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * In-memory tasks owned by the caller that created them
 * (`context.user.userName`, the verified address under wallet auth).
 * Another caller's task loads as not found and cannot be overwritten.
 * Without auth every owner is undefined, so all callers share the tasks.
 *
 * Like the SDK's InMemoryTaskStore it stores and returns shallow copies.
 * Unlike it, tasks expire (swept lazily on save): a finished task one hour
 * after its last save, an unfinished one after 24 hours.
 */
export class OwnedTaskStore implements TaskStore {
	private tasks = new Map<
		string,
		{ task: Task; owner: string | undefined; savedAt: number }
	>();
	private lastSweep = 0;

	async load(
		taskId: string,
		context?: ServerCallContext,
	): Promise<Task | undefined> {
		const entry = this.tasks.get(taskId);
		if (!entry || entry.owner !== context?.user?.userName) return undefined;
		return { ...entry.task };
	}

	async save(task: Task, context?: ServerCallContext): Promise<void> {
		const owner = context?.user?.userName;
		const existing = this.tasks.get(task.id);
		if (existing && existing.owner !== owner) {
			throw A2AError.taskNotFound(task.id);
		}
		const now = Date.now();
		this.tasks.set(task.id, { task: { ...task }, owner, savedAt: now });
		if (now - this.lastSweep >= SWEEP_INTERVAL_MS) {
			this.lastSweep = now;
			for (const [id, entry] of this.tasks) {
				const ttl = FINISHED_STATES.has(entry.task.status?.state)
					? FINISHED_TASK_TTL_MS
					: UNFINISHED_TASK_TTL_MS;
				if (now - entry.savedAt > ttl) this.tasks.delete(id);
			}
		}
	}
}

/**
 * Creates and configures the A2A router.
 * This function is a "composition root" for the A2A feature,
 * creating and injecting all necessary dependencies.
 * @returns An Express Router instance.
 */
export const createA2ARouter = (): Router => {
	const router = Router();

	// TaskStore is stateful and needs fresh instance per router
	const taskStore = new OwnedTaskStore();
	const a2aController = new A2AController(
		container.getA2AService(),
		taskStore,
		getAgent().generateAgentCard,
	);

	router.post("/", a2aController.handleA2ARequest);

	return router;
};
