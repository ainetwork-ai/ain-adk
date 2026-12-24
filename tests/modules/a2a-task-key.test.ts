import type { MessageSendParams } from "@a2a-js/sdk";
import { A2AModule } from "@/modules/a2a/a2a.module";
import { A2AConnector } from "@/modules/a2a/a2a.connector";

const THREAD_ID = "thread-1";

describe("A2AModule task tracking", () => {
	it("task ids of two connectors on one thread do not overwrite each other", async () => {
		const module = new A2AModule();
		const sent: Array<{ connector: string; params: MessageSendParams }> = [];
		for (const name of ["A", "B"]) {
			const connector = new A2AConnector(name, `http://${name}`);
			connector.client = {
				sendMessageStream: async function* (params: MessageSendParams) {
					sent.push({ connector: name, params });
					yield { kind: "task", id: `task-${name}` };
				},
			} as unknown as A2AConnector["client"];
			// biome-ignore lint/suspicious/noExplicitAny: seed private connector map
			(module as any).a2aConnectors.set(name, connector);
		}

		const send = async (connectorName: string) => {
			for await (const _ of module.sendTask({
				connectorName,
				message: "q",
				threadId: THREAD_ID,
			})) {
			}
		};
		await send("A");
		await send("B");
		await send("A");

		const last = sent.at(-1);
		expect(last?.connector).toBe("A");
		expect(last?.params.message.taskId).toBe("task-A");
		expect(last?.params.message.contextId).toBe(THREAD_ID);
	});
});
