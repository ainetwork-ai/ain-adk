import type { NextFunction, Request, Response } from "express";
import { getReasonPhrase } from "http-status-codes";
import { isAinHttpError } from "@/types/agent";
import { logger } from "@/utils/logger";

/**
 * Fixed client messages for body-parser / raw-body failures, by the `type`
 * they set (body-parser 2.x). Their own messages can quote the request body.
 */
const BODY_ERROR_MESSAGES: Record<string, string> = {
	"entity.parse.failed": "Malformed request body",
	"entity.too.large": "Request body too large",
	"entity.verify.failed": "Request body rejected",
	"charset.unsupported": "Unsupported charset",
	"encoding.unsupported": "Unsupported content encoding",
	"parameters.too.many": "Too many parameters",
	"querystring.parse.rangeError": "Request body too deeply nested",
	"request.aborted": "Request aborted",
	"request.size.invalid": "Request size did not match content length",
};

export const INTERNAL_ERROR_MESSAGE = "Internal server error";

/** Status to answer with: a 4xx/5xx the error carries, otherwise 500. */
export const errorStatus = (error: unknown): number => {
	const status = (error as { status?: unknown })?.status;
	return typeof status === "number" && status >= 400 && status <= 599
		? status
		: 500;
};

/**
 * The one rule for what a client may read about an error:
 * - an AinHttpError (thrown on purpose) shows its own message, any status;
 * - a body-parser error and an undecodable URL get fixed texts;
 * - anything else shows a fixed text: "Internal server error" for a 5xx or
 *   no status, the status's reason phrase for a 4xx.
 */
export const publicErrorMessage = (error: unknown): string => {
	if (isAinHttpError(error)) return error.message || "Something went wrong";
	const status = errorStatus(error);
	if (status >= 500) return INTERNAL_ERROR_MESSAGE;
	const e = error as { type?: unknown };
	// http-errors (used by body-parser) set `type` and `expose`.
	if (typeof e?.type === "string" && "expose" in (error as object)) {
		return BODY_ERROR_MESSAGES[e.type] ?? "Invalid request body";
	}
	// The router's "Failed to decode param '…'" (status 400).
	if (error instanceof URIError) return "Malformed URL";
	try {
		return getReasonPhrase(status);
	} catch {
		return "Request failed";
	}
};

export const errorMiddleware = (
	error: { status?: number; message?: string; type?: unknown },
	req: Request,
	res: Response,
	next: NextFunction,
): void => {
	try {
		const status = errorStatus(error);
		const detail: string = error.message || "Something went wrong";

		// The full detail stays in the server log.
		logger.error(
			`[${req.method}] ${req.path} >> StatusCode:: ${status}, Message:: ${detail}`,
		);
		res.status(status).json({ message: publicErrorMessage(error) });
	} catch (error) {
		next(error);
	}
};
