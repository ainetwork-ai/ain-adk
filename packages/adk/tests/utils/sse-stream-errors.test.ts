import express from "express";
import { StatusCodes } from "http-status-codes";
import request from "supertest";
import { AinHttpError } from "@/types/agent";
import { loggers } from "@/utils/logger";
import { streamEventsToSSE } from "@/utils/sse-stream";

const appThrowing = (error: Error) => {
	const app = express();
	app.get("/s", (req, res) =>
		streamEventsToSSE(req, res, {
			logLabel: "test",
			userId: "u1",
			setup: async () =>
				(async function* () {
					yield* [];
					throw error;
				})(),
		}),
	);
	return app;
};

const errorEvent = (text: string) => {
	const block = text.split("\n\n").find((b) => b.startsWith("event: error"));
	return JSON.parse(String(block?.split("data: ")[1]));
};

describe("streamEventsToSSE error events", () => {
	let errorSpy: jest.SpyInstance;

	beforeEach(() => {
		errorSpy = jest
			.spyOn(loggers.intentStream, "error")
			.mockReturnValue(loggers.intentStream);
		jest.spyOn(loggers.intentStream, "info").mockReturnValue(loggers.intentStream);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("hides an unexpected error's message and logs it", async () => {
		const r = await request(
			appThrowing(new Error("upstream said: api key sk-123 invalid")),
		).get("/s");
		expect(errorEvent(r.text)).toEqual({ message: "Internal server error" });
		expect(r.text).not.toContain("sk-123");
		expect(JSON.stringify(errorSpy.mock.calls)).toContain("sk-123");
	});

	it("keeps an intentional 4xx message and status", async () => {
		const r = await request(
			appThrowing(new AinHttpError(StatusCodes.FORBIDDEN, "No permission")),
		).get("/s");
		expect(errorEvent(r.text)).toEqual({ message: "No permission", status: 403 });
	});

	it("keeps an AinHttpError 5xx message", async () => {
		const r = await request(
			appThrowing(new AinHttpError(StatusCodes.SERVICE_UNAVAILABLE, "Document memory is not initialized")),
		).get("/s");
		expect(errorEvent(r.text)).toEqual({
			message: "Document memory is not initialized",
			status: 503,
		});
	});

	it("hides a foreign 4xx error's message behind the status's generic text", async () => {
		const r = await request(
			appThrowing(Object.assign(new Error("quota for key sk-9 exceeded"), { status: 429 })),
		).get("/s");
		expect(errorEvent(r.text)).toEqual({ message: "Too Many Requests", status: 429 });
	});
});
