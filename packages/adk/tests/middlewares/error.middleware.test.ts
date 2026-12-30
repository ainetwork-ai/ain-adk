import express from "express";
import { StatusCodes } from "http-status-codes";
import request from "supertest";
import { errorMiddleware } from "@/middlewares/error.middleware";
import { AinHttpError } from "@/types/agent";
import { logger } from "@/utils/logger";

/** The same parser setup as AINAgent, with a tiny limit to test 413. */
const app = () => {
	const a = express();
	a.use(express.json({ limit: "64b" }));
	a.post("/echo", (req, res) => {
		res.json(req.body);
	});
	a.get("/boom", () => {
		throw new Error("connect ECONNREFUSED db.internal:27017 password=hunter2");
	});
	a.get("/missing", () => {
		throw new AinHttpError(StatusCodes.NOT_FOUND, "Thread not found");
	});
	a.get("/unready", () => {
		throw new AinHttpError(StatusCodes.SERVICE_UNAVAILABLE, "Memory module is not initialized");
	});
	a.get("/foreign403", () => {
		throw Object.assign(new Error("token for db.internal rejected"), { status: 403 });
	});
	a.get("/foreign5xx", () => {
		throw Object.assign(new Error("pool db.internal down"), { status: 502 });
	});
	a.get("/param/:id", (_req, res) => {
		res.json({});
	});
	a.use(errorMiddleware);
	return a;
};

describe("errorMiddleware", () => {
	let errorSpy: jest.SpyInstance;

	beforeEach(() => {
		errorSpy = jest.spyOn(logger, "error").mockReturnValue(logger);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	const logged = () => JSON.stringify(errorSpy.mock.calls);

	it("answers malformed JSON with a fixed 400 message and no fragment of the body", async () => {
		const r = await request(app())
			.post("/echo")
			.set("Content-Type", "application/json")
			.send('{"secret": "s3cr3t-value", oops}');
		expect(r.status).toBe(400);
		expect(r.body).toEqual({ message: "Malformed request body" });
		expect(r.text).not.toContain("s3cr3t");
		expect(r.text).not.toContain("oops");
	});

	it("answers an oversized body with a fixed 413 message", async () => {
		const r = await request(app())
			.post("/echo")
			.set("Content-Type", "application/json")
			.send(JSON.stringify({ text: "x".repeat(200) }));
		expect(r.status).toBe(413);
		expect(r.body).toEqual({ message: "Request body too large" });
	});

	it("answers an unsupported charset with a fixed 415 message", async () => {
		const r = await request(app())
			.post("/echo")
			.set("Content-Type", "application/json; charset=latin1")
			.send("{}");
		expect(r.status).toBe(415);
		expect(r.body).toEqual({ message: "Unsupported charset" });
	});

	it("hides an unexpected error behind 500 and logs the original", async () => {
		const r = await request(app()).get("/boom");
		expect(r.status).toBe(500);
		expect(r.body).toEqual({ message: "Internal server error" });
		expect(r.text).not.toContain("hunter2");
		expect(logged()).toContain("password=hunter2");
	});

	it("keeps the message of an AinHttpError of any status", async () => {
		const r = await request(app()).get("/unready");
		expect(r.status).toBe(503);
		expect(r.body).toEqual({ message: "Memory module is not initialized" });
	});

	it("hides a foreign 5xx error's message", async () => {
		const r = await request(app()).get("/foreign5xx");
		expect(r.status).toBe(502);
		expect(r.body).toEqual({ message: "Internal server error" });
		expect(logged()).toContain("pool db.internal down");
	});

	it("answers a foreign 4xx error with the status's generic text", async () => {
		const r = await request(app()).get("/foreign403");
		expect(r.status).toBe(403);
		expect(r.body).toEqual({ message: "Forbidden" });
		expect(r.text).not.toContain("db.internal");
	});

	it("answers an undecodable URL parameter with a fixed 400 text", async () => {
		const r = await request(app()).get("/param/%E0%A4%A");
		expect(r.status).toBe(400);
		expect(r.body).toEqual({ message: "Malformed URL" });
		expect(r.text).not.toContain("%E0");
	});

	it("keeps the message of an intentional 4xx", async () => {
		const r = await request(app()).get("/missing");
		expect(r.status).toBe(404);
		expect(r.body).toEqual({ message: "Thread not found" });
	});
});
