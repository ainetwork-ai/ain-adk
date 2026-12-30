import type { NextFunction, Request, RequestHandler, Response } from "express";
import { StatusCodes } from "http-status-codes";
import type { AuthModule } from "@/modules";
import { AinHttpError } from "@/types/agent";
import type { AuthResponse } from "@/types/auth";
import { updateRequestContext } from "@/utils/request-context";

export class AuthMiddleware {
	private auth: AuthModule | undefined;
	constructor(auth: AuthModule | undefined) {
		this.auth = auth;
	}

	public middleware(): RequestHandler {
		return async (req: Request, res: Response, next: NextFunction) => {
			if (!this.auth) {
				// If no auth module is provided, skip authentication
				return next();
			}

			// A throw (here or in the auth module) rejects this async handler;
			// Express passes it to the error middleware, which logs it and shows
			// the client only what the shared rule allows.
			const authRes: AuthResponse = await this.auth.authenticate(req, res);
			if (!authRes.isAuthenticated) {
				throw new AinHttpError(StatusCodes.UNAUTHORIZED, "Unauthorized");
			}
			res.locals.userId = authRes.userId;
			res.locals.email = authRes.email;
			updateRequestContext({ userId: authRes.userId });
			next();
		};
	}
}
