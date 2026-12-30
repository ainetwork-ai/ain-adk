import type { NextFunction, Request, Response } from "express";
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

/**
 * The message a client may see for an error with this status: a 5xx never
 * shows its own message; a 4xx (thrown on purpose) does.
 */
export const clientErrorMessage = (
	status: number,
	message: string | undefined,
): string =>
	status >= 500 ? INTERNAL_ERROR_MESSAGE : message || "Something went wrong";

export const errorMiddleware = (
	error: { status?: number; message?: string; type?: unknown },
	req: Request,
	res: Response,
	next: NextFunction,
): void => {
	try {
		const status: number = error.status || 500;
		const detail: string = error.message || "Something went wrong";

		// The full detail stays in the server log.
		logger.error(
			`[${req.method}] ${req.path} >> StatusCode:: ${status}, Message:: ${detail}`,
		);
		// http-errors (used by body-parser) set `type` and `expose`.
		const bodyMessage =
			typeof error.type === "string" && "expose" in error && status < 500
				? (BODY_ERROR_MESSAGES[error.type] ?? "Invalid request body")
				: undefined;
		res
			.status(status)
			.json({ message: bodyMessage ?? clientErrorMessage(status, detail) });
	} catch (error) {
		next(error);
	}
};
