import { DocumentApiController } from "@/controllers/api/document.api.controller";
import { UserWorkflowApiController } from "@/controllers/api/user-workflow.api.controller";
import { WorkflowTemplateApiController } from "@/controllers/api/workflow-template.api.controller";
import { QueryController } from "@/controllers/query.controller";
import { streamEventsToSSE } from "@/utils/sse-stream";

jest.mock("@/config/modules", () => ({
	...jest.requireActual("@/config/modules"),
	getArtifactModule: () => undefined,
}));
jest.mock("@/utils/sse-stream", () => ({
	streamEventsToSSE: jest.fn(async () => {}),
}));

const req = { params: { id: "x1", slotId: "s1" }, body: {} } as never;
const res = () => ({ locals: { userId: "u1" } }) as never;
const lastOptions = () =>
	(streamEventsToSSE as jest.Mock).mock.calls.at(-1)?.[2];

// Only the chat stream stops on client disconnect; persisted runs (workflow
// execution, slot fill, advice) must finish and store results. A template run
// stores nothing, so it stops too.
describe("streamEventsToSSE stopOnDisconnect per controller", () => {
	beforeEach(() => jest.clearAllMocks());

	it("chat stream opts in", async () => {
		await new QueryController({} as never).handleQueryStreamRequest(
			{ body: { message: "hi" } } as never,
			res(),
			jest.fn(),
		);
		expect(lastOptions().stopOnDisconnect).toBe(true);
	});

	it("document slot fill and advice streams do not", async () => {
		const controller = new DocumentApiController(
			{} as never,
			{} as never,
			{} as never,
			{} as never,
		);
		await controller.handleFillSlotStream(req, res());
		expect(lastOptions().stopOnDisconnect).toBeUndefined();
		await controller.handleGenerateAdviceStream(req, res());
		expect(lastOptions().stopOnDisconnect).toBeUndefined();
	});

	it("user workflow execution stream does not", async () => {
		await new UserWorkflowApiController(
			{} as never,
			{} as never,
			{} as never,
			{} as never,
		).handleExecuteWorkflowStream(req, res());
		expect(lastOptions().stopOnDisconnect).toBeUndefined();
	});

	it("workflow template run stream stops too (it stores nothing)", async () => {
		const memoryModule = {
			getWorkflowTemplateMemory: () => ({
				getTemplate: async () => ({ templateId: "x1" }),
			}),
		};
		await new WorkflowTemplateApiController(
			memoryModule as never,
			{} as never,
		).handleRunTemplateStream(req, res(), jest.fn());
		expect(streamEventsToSSE).toHaveBeenCalledTimes(1);
		expect(lastOptions().stopOnDisconnect).toBe(true);
	});
});
