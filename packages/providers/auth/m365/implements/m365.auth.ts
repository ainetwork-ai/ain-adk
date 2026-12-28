import { AuthModule } from "@ainetwork/adk/modules";
import type { AuthResponse } from "@ainetwork/adk/types/auth";
import type { Request } from "express";
import jwt, { type JwtHeader, type SigningKeyCallback } from "jsonwebtoken";
import jwksClient from "jwks-rsa";

export interface M365AuthConfig {
	clientId: string;
	tenantId: string;
	cloudInstance?: string;
	nextAuthSecret?: string;
	/**
	 * Exact `aud` values accepted for Azure AD tokens.
	 * Defaults to [clientId, `api://${clientId}`]. Providing this replaces the default list.
	 */
	acceptedAudiences?: string[];
}

interface AzureADTokenPayload {
	aud: string;
	iss: string;
	iat: number;
	nbf: number;
	exp: number;
	oid?: string;
	sub?: string;
	tid?: string;
	appid?: string;
	azp?: string;
	userPrincipalName?: string; // explicit UPN claim when present
	upn?: string; // userPrincipalName (Azure AD v1.0 tokens)
	preferred_username?: string; // UPN-equivalent in v2.0 tokens
	email?: string;
	name?: string;
}

interface NextAuthJWTPayload {
	name?: string;
	email?: string;
	userPrincipalName?: string; // set by the frontend's NextAuth jwt callback
	picture?: string;
	sub: string;
	iat: number;
	exp: number;
	jti?: string;
}

export class M365Auth extends AuthModule {
	private readonly jwksClient: jwksClient.JwksClient;
	private readonly cloudInstance: string;
	private readonly expectedIssuers: [string, ...string[]];
	private readonly acceptedAudiences: [string, ...string[]];

	constructor(private readonly config: M365AuthConfig) {
		super();
		this.cloudInstance =
			this.config.cloudInstance || "https://login.microsoftonline.com";
		// Support both v1.0 and v2.0 issuers
		this.expectedIssuers = [
			`${this.cloudInstance}/${this.config.tenantId}/v2.0`,
			`https://sts.windows.net/${this.config.tenantId}/`,
		] as [string, ...string[]];

		// Strict audience allowlist: the app's client id and its api:// URI form.
		// An explicit acceptedAudiences config replaces the default list.
		this.acceptedAudiences = (
			this.config.acceptedAudiences?.length
				? this.config.acceptedAudiences
				: [this.config.clientId, `api://${this.config.clientId}`]
		) as [string, ...string[]];

		this.jwksClient = jwksClient({
			jwksUri: `${this.cloudInstance}/${this.config.tenantId}/discovery/v2.0/keys`,
			cache: true,
			cacheMaxAge: 86400000, // 24 hours
			rateLimit: true,
			jwksRequestsPerMinute: 10,
			timeout: 10_000,
		});
	}

	private getSigningKey = (
		header: JwtHeader,
		callback: SigningKeyCallback,
	): void => {
		this.jwksClient.getSigningKey(header.kid, (err, key) => {
			if (err) {
				callback(err);
				return;
			}
			const signingKey = key?.getPublicKey();
			callback(null, signingKey);
		});
	};

	private verifyAzureADToken(token: string): Promise<AzureADTokenPayload> {
		return new Promise((resolve, reject) => {
			jwt.verify(
				token,
				this.getSigningKey,
				{
					algorithms: ["RS256"],
					issuer: this.expectedIssuers,
					// Strict audience enforcement. Do NOT fall back to appid/azp:
					// those identify the client app that acquired the token, not the
					// resource it was issued for, so accepting them enables cross-API
					// token replay.
					audience: this.acceptedAudiences,
				},
				(err: Error | null, decoded: unknown) => {
					if (err) {
						reject(err);
						return;
					}

					resolve(decoded as AzureADTokenPayload);
				},
			);
		});
	}

	private verifyNextAuthToken(token: string): Promise<NextAuthJWTPayload> {
		return new Promise((resolve, reject) => {
			if (!this.config.nextAuthSecret) {
				reject(
					new Error(
						"NextAuth secret is required for NextAuth token verification",
					),
				);
				return;
			}

			jwt.verify(
				token,
				this.config.nextAuthSecret,
				{
					algorithms: ["HS256"],
				},
				(err: Error | null, decoded: unknown) => {
					if (err) {
						reject(err);
						return;
					}
					resolve(decoded as NextAuthJWTPayload);
				},
			);
		});
	}

	public async authenticate(req: any, res: any): Promise<AuthResponse> {
		const token = this.extractBearerToken(req);
		if (!token) {
			return { isAuthenticated: false };
		}

		try {
			// First, try to verify as NextAuth JWT token (signed with NEXTAUTH_SECRET)
			if (this.config.nextAuthSecret) {
				try {
					const payload = await this.verifyNextAuthToken(token);
					if (payload.sub) {
						return {
							isAuthenticated: true,
							userId: payload.sub,
							email: payload.userPrincipalName || payload.email,
						};
					}
				} catch {
					// If NextAuth verification fails, try Azure AD token verification
				}
			}

			// Try to verify as Azure AD token
			const payload = await this.verifyAzureADToken(token);

			if (!payload.oid && !payload.sub) {
				console.error(
					"M365 auth verification failed: Token does not contain oid or sub claim",
				);
				return { isAuthenticated: false };
			}

			return {
				isAuthenticated: true,
				userId: (payload.oid || payload.sub) as string,
				// userPrincipalName carries the email. Use it directly if present,
				// else the UPN-equivalent claim (preferred_username v2.0 / upn v1.0), else email.
				email:
					payload.userPrincipalName ||
					payload.preferred_username ||
					payload.upn ||
					payload.email,
			};
		} catch (err) {
			console.error("M365 auth verification failed:", (err as Error).message);
			return { isAuthenticated: false };
		}
	}

	private extractBearerToken(req: Request): string | null {
		const authHeader = req.headers.authorization;
		if (!authHeader?.startsWith("Bearer ")) {
			return null;
		}
		return authHeader.substring(7);
	}
}
