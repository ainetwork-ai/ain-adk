import express from "express";
import request from "supertest";
import { AuthMiddleware } from "@/middlewares/auth.middleware";
import { errorMiddleware } from "@/middlewares/error.middleware";
import { requestContextMiddleware } from "@/middlewares/request-context.middleware";
import type { AuthModule } from "@/modules";
import { logger } from "@/utils/logger";
import { getRequestContext } from "@/utils/request-context";

const buildApp = (auth: AuthModule | undefined) => {
	const app = express();
	app.use(requestContextMiddleware());
	app.use(new AuthMiddleware(auth).middleware());
	app.get("/whoami", (_req, res) => {
		res.json({ context: getRequestContext() ?? null });
	});
	app.use(errorMiddleware);
	return app;
};

describe("AuthMiddleware request context", () => {
	it("adds the authenticated userId to the request context", async () => {
		const auth = {
			authenticate: async () => ({ isAuthenticated: true, userId: "u-42" }),
		} as unknown as AuthModule;

		const res = await request(buildApp(auth)).get("/whoami");
		expect(res.status).toBe(200);
		expect(res.body.context.userId).toBe("u-42");
	});

	it("leaves the context without userId when auth is skipped", async () => {
		const res = await request(buildApp(undefined)).get("/whoami");
		expect(res.status).toBe(200);
		expect(res.body.context.userId).toBeUndefined();
		expect(res.body.context.requestId).toBeDefined();
	});

	it("answers a failing auth provider with a fixed 500 text", async () => {
		jest.spyOn(logger, "error").mockReturnValue(logger);
		const auth = {
			authenticate: async () => {
				throw Object.assign(new Error("idp.internal unreachable"), {
					config: { token: "secret-token" },
				});
			},
		} as unknown as AuthModule;
		const res = await request(buildApp(auth)).get("/whoami");
		expect(res.status).toBe(500);
		expect(res.body).toEqual({ message: "Internal server error" });
		jest.restoreAllMocks();
	});
});
