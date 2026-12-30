import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { A2AAuthError, verifyA2AToken } from "@/utils/a2a-auth";
import { loggers } from "@/utils/logger";
import { updateRequestContext } from "@/utils/request-context";

/** The raw body bytes, kept by the `express.json` `verify` hook. */
type RawBodyRequest = IncomingMessage & { rawBody?: Buffer };

/**
 * `express.json` `verify` hook: keeps the raw bytes the body was parsed from,
 * only for requests Express routes to the `/a2a` mount (case-insensitive,
 * with or without a trailing slash, subpath or query).
 */
export const keepA2ARawBody = (
	req: IncomingMessage,
	_res: unknown,
	buf: Buffer,
) => {
	const path = (req.url ?? "").split("?")[0].toLowerCase();
	if (path === "/a2a" || path.startsWith("/a2a/")) {
		(req as RawBodyRequest).rawBody = buf;
	}
};

/**
 * Verifies the wallet-signed bearer token of an A2A request. On success the
 * signer's lowercase address is the caller identity, in `res.locals.a2aCaller`.
 *
 * @param audience - This agent's own A2A URL (the agent card's `url`)
 * @param trustedAgents - Accepted signer addresses
 */
export function createA2AAuthMiddleware(
	audience: string,
	trustedAgents: string[],
): RequestHandler {
	const trusted = new Set(trustedAgents.map((a) => a.toLowerCase()));
	return (req: Request, res: Response, next: NextFunction) => {
		const reject = (reason: string) => {
			loggers.a2a.warn("Rejected an A2A request", {
				reason,
				method: req.method,
			});
			res
				.status(StatusCodes.UNAUTHORIZED)
				.json({ error: "Unauthorized", reason });
		};

		const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
		if (!match) return reject("missing_token");
		// Only a body that express.json parsed can be checked against its hash.
		const rawBody = (req as RawBodyRequest).rawBody;
		if (!rawBody) return reject("body_mismatch");

		try {
			const caller = verifyA2AToken(match[1], {
				aud: audience,
				body: rawBody,
				trustedAgents: trusted,
			});
			res.locals.a2aCaller = caller;
			updateRequestContext({ userId: caller });
			next();
		} catch (error) {
			if (error instanceof A2AAuthError) return reject(error.reason);
			throw error;
		}
	};
}
