import type { Task } from "@a2a-js/sdk";
import {
	A2AError,
	InMemoryTaskStore,
	type ServerCallContext,
	type TaskStore,
} from "@a2a-js/sdk/server";
import { Router } from "express";
import { getAgent } from "@/config/agent";
import { container } from "@/container";
import { A2AController } from "../controllers/a2a.controller.js";

/**
 * Tasks owned by the caller that created them (`context.user.userName`, the
 * verified address under wallet auth). Another caller's task loads as not
 * found and cannot be overwritten. Without auth every owner is undefined,
 * so all callers share the tasks as before.
 */
class OwnedTaskStore implements TaskStore {
	private inner = new InMemoryTaskStore();
	private owners = new Map<string, string | undefined>();

	private isForeign(taskId: string, context?: ServerCallContext): boolean {
		return (
			this.owners.has(taskId) &&
			this.owners.get(taskId) !== context?.user?.userName
		);
	}

	async load(
		taskId: string,
		context?: ServerCallContext,
	): Promise<Task | undefined> {
		if (this.isForeign(taskId, context)) return undefined;
		return this.inner.load(taskId);
	}

	async save(task: Task, context?: ServerCallContext): Promise<void> {
		if (this.isForeign(task.id, context)) throw A2AError.taskNotFound(task.id);
		this.owners.set(task.id, context?.user?.userName);
		await this.inner.save(task);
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
