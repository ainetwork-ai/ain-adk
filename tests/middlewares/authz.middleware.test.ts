import type { Request, Response } from "express";
import { createAuthzMiddleware } from "@/middlewares/authz.middleware";
import type { PermissionResolver, RouteRequirement } from "@/types/authz";

function mockRes(): Response & { _json?: unknown; _status?: number } {
	const res: any = { locals: {} };
	res.status = (c: number) => {
		res._status = c;
		return res;
	};
	res.json = (b: unknown) => {
		res._json = b;
		return res;
	};
	return res;
}

function mockReq(method: string, baseUrl: string, path: string, body?: unknown): Request {
	return { method, baseUrl, path, body: body ?? {}, params: {}, query: {} } as unknown as Request;
}

const routes: RouteRequirement[] = [
	{ method: "GET", path: "/api/document", resource: "document", action: "read", mode: "list" },
	{
		method: "POST",
		path: "/api/document",
		resource: "document",
		action: "write",
		mode: "fromBody",
		bodyAttrs: (req) => ({ venue: (req.body as any)?.labels?.workplace }),
	},
	{
		method: "POST",
		path: "/api/document/update/:id",
		resource: "document",
		action: "write",
		mode: "byId",
		loadAttrs: async (req) => ((req.params as any).id === "missing" ? null : { venue: "seoul" }),
	},
	{ method: "GET", path: "/api/admin/roles", resource: "authz", action: "write", mode: "gate" },
];

function makeResolver(over: Partial<PermissionResolver>): PermissionResolver {
	return {
		can: async () => false,
		listFilter: async () => [],
		...over,
	};
}

describe("createAuthzMiddleware", () => {
	it("passes through when no route matches", async () => {
		const mw = createAuthzMiddleware(makeResolver({}), routes);
		const next = jest.fn();
		await mw(mockReq("GET", "/api", "/model"), mockRes(), next);
		expect(next).toHaveBeenCalledWith();
	});

	it("list: sets res.locals.authzFilters from a non-empty listFilter", async () => {
		const filters = [{ labels: { category: "logbook", workplace: ["walkerhill"] } }];
		const mw = createAuthzMiddleware(makeResolver({ listFilter: async () => filters }), routes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("GET", "/api", "/document"), res, next);
		expect(res.locals.authzFilters).toEqual(filters);
		expect(res.locals.authzChecked).toBe(true);
		expect(next).toHaveBeenCalledWith();
	});

	it("list: empty array → no filters/listAll set (own only), authzChecked true", async () => {
		const mw = createAuthzMiddleware(makeResolver({ listFilter: async () => [] }), routes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("GET", "/api", "/document"), res, next);
		expect(next).toHaveBeenCalledWith();
		expect(res._json).toBeUndefined();
		expect(res.locals.authzFilters).toBeUndefined();
		expect(res.locals.authzListAll).toBeUndefined();
		expect(res.locals.authzChecked).toBe(true);
	});

	it("list: null → authzListAll true, authzChecked true, next() called", async () => {
		const mw = createAuthzMiddleware(makeResolver({ listFilter: async () => null }), routes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("GET", "/api", "/document"), res, next);
		expect(next).toHaveBeenCalledWith();
		expect(res.locals.authzListAll).toBe(true);
		expect(res.locals.authzChecked).toBe(true);
		expect(res.locals.authzFilters).toBeUndefined();
	});

	it("byId: can() true → authzChecked set, forwards loaded attrs", async () => {
		const can = jest.fn(async () => true);
		const mw = createAuthzMiddleware(makeResolver({ can }), routes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("POST", "/api", "/document/update/d1"), res, next);
		expect(can).toHaveBeenCalledWith("", "document", "write", { venue: "seoul" });
		expect(res.locals.authzChecked).toBe(true);
		expect(next).toHaveBeenCalledWith();
	});

	it("byId: can() false → defers (next, no authzChecked, no 403)", async () => {
		const mw = createAuthzMiddleware(makeResolver({ can: async () => false }), routes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("POST", "/api", "/document/update/d1"), res, next);
		expect(next).toHaveBeenCalledWith();
		expect(res.locals.authzChecked).toBeUndefined();
	});

	it("byId: 404 when loadAttrs returns null", async () => {
		const mw = createAuthzMiddleware(makeResolver({ can: async () => true }), routes);
		const res = mockRes();
		const next = jest.fn();
		const req = mockReq("POST", "/api", "/document/update/missing");
		(req.params as any).id = "missing";
		await mw(req, res, next);
		expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
	});

	it("byId: skip → next() without authzChecked, can() not called", async () => {
		const can = jest.fn();
		const skipRoutes: RouteRequirement[] = [
			{
				method: "GET",
				path: "/api/document/:id",
				resource: "document",
				action: "read",
				mode: "byId",
				loadAttrs: async () => "skip",
			},
		];
		const mw = createAuthzMiddleware(makeResolver({ can }), skipRoutes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("GET", "/api", "/document/abc"), res, next);
		expect(next).toHaveBeenCalledWith();
		expect(res.locals.authzChecked).toBeUndefined();
		expect(can).not.toHaveBeenCalled();
	});

	it("fromBody: skip → next() without authzChecked", async () => {
		const can = jest.fn();
		const skipRoutes: RouteRequirement[] = [
			{
				method: "POST",
				path: "/api/document",
				resource: "document",
				action: "write",
				mode: "fromBody",
				bodyAttrs: () => "skip",
			},
		];
		const mw = createAuthzMiddleware(makeResolver({ can }), skipRoutes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("POST", "/api", "/document", {}), res, next);
		expect(next).toHaveBeenCalledWith();
		expect(res.locals.authzChecked).toBeUndefined();
		expect(can).not.toHaveBeenCalled();
	});

	it("fromBody: 403 when can() is false", async () => {
		const mw = createAuthzMiddleware(makeResolver({ can: async () => false }), routes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("POST", "/api", "/document", { labels: { workplace: "seoul" } }), res, next);
		expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
	});

	it("fromBody: passes when can() is true and forwards venue attr", async () => {
		const can = jest.fn(async () => true);
		const mw = createAuthzMiddleware(makeResolver({ can }), routes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("POST", "/api", "/document", { labels: { workplace: "walkerhill" } }), res, next);
		expect(can).toHaveBeenCalledWith("", "document", "write", { venue: "walkerhill" });
		expect(res.locals.authzChecked).toBe(true);
		expect(next).toHaveBeenCalledWith();
	});

	// byId write with a target extractor (bodyAttrs) must also gate the *target*
	// labels, so a caller can't create a personal doc then relabel it into a
	// governed category/scope they lack a write role for (create-then-relabel).
	const relabelRoutes: RouteRequirement[] = [
		{
			method: "POST",
			path: "/api/document/update/:id",
			resource: "document",
			action: "write",
			mode: "byId",
			loadAttrs: async () => ({}), // stored: personal, no category
			bodyAttrs: (req) => {
				const category = (req.body as any)?.labels?.category;
				return category ? { category } : ("skip" as const);
			},
		},
	];

	it("byId write: hard-denies relabel into a governed target the caller can't write", async () => {
		const can = jest.fn(async () => false); // denies both source and target
		const mw = createAuthzMiddleware(makeResolver({ can }), relabelRoutes);
		const res = mockRes();
		const next = jest.fn();
		await mw(
			mockReq("POST", "/api", "/document/update/d1", { labels: { category: "logbook" } }),
			res,
			next,
		);
		expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
	});

	it("byId write: allows relabel when the caller can write the target", async () => {
		const can = jest.fn(async () => true);
		const mw = createAuthzMiddleware(makeResolver({ can }), relabelRoutes);
		const res = mockRes();
		const next = jest.fn();
		await mw(
			mockReq("POST", "/api", "/document/update/d1", { labels: { category: "logbook" } }),
			res,
			next,
		);
		expect(next).toHaveBeenCalledWith();
		expect(res.locals.authzChecked).toBe(true);
	});

	it("byId write: no target gate when body has no governed labels (skip) → defers", async () => {
		const can = jest.fn(async () => false);
		const mw = createAuthzMiddleware(makeResolver({ can }), relabelRoutes);
		const res = mockRes();
		const next = jest.fn();
		await mw(mockReq("POST", "/api", "/document/update/d1", { title: "x" }), res, next);
		expect(next).toHaveBeenCalledWith();
		expect(res.locals.authzChecked).toBeUndefined();
	});

	it("gate: 403 when can() false, pass when true", async () => {
		const deny = createAuthzMiddleware(makeResolver({ can: async () => false }), routes);
		const res1 = mockRes();
		const next1 = jest.fn();
		await deny(mockReq("GET", "/api/admin", "/roles"), res1, next1);
		expect(next1).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));

		const allow = createAuthzMiddleware(makeResolver({ can: async () => true }), routes);
		const res2 = mockRes();
		const next2 = jest.fn();
		await allow(mockReq("GET", "/api/admin", "/roles"), res2, next2);
		expect(next2).toHaveBeenCalledWith();
	});

	// Lets non-REST paths (e.g. /query document attachments) apply the exact
	// decision the REST byId route would, instead of a second policy.
	describe("res.locals.authzCanAccess", () => {
		const readRoutes: RouteRequirement[] = [
			...routes,
			{
				method: "GET",
				path: "/api/document/:id",
				resource: "document",
				action: "read",
				mode: "byId",
				loadAttrs: async (req) =>
					(req.params as any).id === "missing" ? null : { venue: "seoul" },
			},
		];

		async function checker(can: PermissionResolver["can"]) {
			const mw = createAuthzMiddleware(makeResolver({ can }), readRoutes);
			const res = mockRes();
			res.locals.email = "a@x.com";
			await mw(mockReq("POST", "/query", "/stream"), res, jest.fn());
			return res.locals.authzCanAccess as (
				method: string,
				path: string,
			) => Promise<boolean>;
		}

		it("runs the byId route's loadAttrs + can() with the request principal", async () => {
			const can = jest.fn(async () => true);
			const canAccess = await checker(can);

			await expect(canAccess("GET", "/api/document/doc-1")).resolves.toBe(true);
			expect(can).toHaveBeenCalledWith("a@x.com", "document", "read", {
				venue: "seoul",
			});
		});

		it("denies when can() denies, the target is missing, or no route governs it", async () => {
			const denied = await checker(async () => false);
			await expect(denied("GET", "/api/document/doc-1")).resolves.toBe(false);

			const allowed = await checker(async () => true);
			await expect(allowed("GET", "/api/document/missing")).resolves.toBe(false);
			await expect(allowed("GET", "/api/other/1")).resolves.toBe(false);
		});
	});
});
