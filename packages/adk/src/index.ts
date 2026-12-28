import type { AgentCard } from "@a2a-js/sdk";
import cors from "cors";
import express, { type Response } from "express";
import helmet from "helmet";
import { StatusCodes } from "http-status-codes";
import { version } from "../package.json";
import { setAgent } from "./config/agent";
import { setManifest } from "./config/manifest";
import { setModules } from "./config/modules";
import { setOptions } from "./config/options";
import {
	createA2AAuthMiddleware,
	keepA2ARawBody,
} from "./middlewares/a2a-auth.middleware";
import { AuthMiddleware } from "./middlewares/auth.middleware";
import { createAuthzMiddleware } from "./middlewares/authz.middleware";
import { errorMiddleware } from "./middlewares/error.middleware";
import {
	accessLogMiddleware,
	requestContextMiddleware,
} from "./middlewares/request-context.middleware";
import type {
	A2AModule,
	AuthModule,
	MCPModule,
	MemoryModule,
	ModelModule,
} from "./modules";
import { createA2ARouter, createApiRouter, createQueryRouter } from "./routes";
import { createIntentRouter } from "./routes/intent.routes";
import type { QueryService } from "./services/query.service";
import type {
	A2AOptions,
	AinAgentManifest,
	OnIntentFallback,
	OnIntentFulfill,
} from "./types/agent";
import type { AuthzConfig } from "./types/authz";
import type { StreamEvent } from "./types/stream";
import { isAddress } from "./utils/a2a-auth";
import { interceptConsole, loggers } from "./utils/logger";

export type {
	A2AOptions,
	AinAgentManifest,
	IntentFallbackContext,
	OnIntentFallback,
	OnIntentFulfill,
} from "./types/agent";

import { container } from "./container";
import isValidUrl from "./utils/isValidUrl";

export { addressFromPrivateKey } from "./utils/a2a-auth";

/**
 * Main class for AI Network Agent Development Kit (AIN-ADK).
 *
 * AINAgent orchestrates all modules and provides an Express server for handling
 * agent interactions through both standard query endpoints and A2A protocol endpoints.
 *
 * @example
 * ```typescript
 * const manifest = {
 *   name: "MyAgent",
 *   description: "An example AI agent",
 * };
 *
 * const agent = new AINAgent(manifest, {
 *   modelModule: new ModelModule(),
 *   a2aModule: new A2AModule(),
 *   mcpModule: new MCPModule()
 * });
 *
 * agent.start(3000);
 * ```
 */
export class AINAgent {
	/** Express application instance */
	public app: express.Application;

	/** Agent manifest containing metadata and configuration */
	public manifest: AinAgentManifest;

	/** Modules */
	public modelModule: ModelModule;
	public memoryModule: MemoryModule;
	public authModule?: AuthModule;
	public a2aModule?: A2AModule;
	public mcpModule?: MCPModule;
	public authz?: AuthzConfig;

	/** Optional fallback handler when intent matching fails */
	public onIntentFallback?: OnIntentFallback;
	public onIntentFulfill?: OnIntentFulfill;
	private a2a?: A2AOptions;
	private initialization?: Promise<void>;

	/**
	 * Creates a new AINAgent instance.
	 *
	 * @param manifest - Agent manifest containing name, description, version, and optional URL
	 * @param modules - Required and optional modules for the agent
	 * @param modules.modelModule - Required module for AI model integrations
	 * @param modules.a2aModule - Optional module for A2A protocol support
	 * @param modules.mcpModule - Optional module for MCP server connections
	 * @param modules.memoryModule - Optional module for memory management
	 * @param authScheme - Authentication middleware for securing endpoints
	 * @param options - Optional configuration options
	 * @param options.onIntentFallback - Fallback handler when intent matching fails
	 * @param options.a2a - How `/a2a` accepts requests; without it `/a2a` is not mounted
	 * @throws Error if `options.a2a` is malformed
	 */
	constructor(
		manifest: AinAgentManifest,
		modules: {
			authModule: AuthModule;
			modelModule: ModelModule;
			memoryModule: MemoryModule;
			a2aModule?: A2AModule;
			mcpModule?: MCPModule;
			authz?: AuthzConfig;
		},
		options?: {
			onIntentFallback?: OnIntentFallback;
			onIntentFulfill?: OnIntentFulfill;
			intentMode?: "single" | "multi";
			a2a?: A2AOptions;
		},
	) {
		// First, so a malformed option leaves no global state behind.
		this.a2a = validateA2AOptions(options?.a2a);

		// Mirror console.log/warn/error into the log file (no-op without
		// LOG_FILE_PATH) so start/shutdown banners are part of the log record.
		interceptConsole();

		this.app = express();
		// Express 5 defaults the query parser to "simple", which does not parse
		// nested/bracket params (e.g. `?labels[category]=logbook`). Use the
		// "extended" parser so faceted filters like DocumentFilter.labels are
		// decoded into nested objects on req.query.
		this.app.set("query parser", "extended");

		// Set manifest
		this.manifest = manifest;
		setManifest(manifest);

		// Set modules
		this.modelModule = modules.modelModule;
		this.a2aModule = modules.a2aModule;
		this.mcpModule = modules.mcpModule;
		this.memoryModule = modules.memoryModule;
		this.authModule = modules.authModule;
		this.authz = modules.authz;
		this.onIntentFallback = options?.onIntentFallback;
		this.onIntentFulfill = options?.onIntentFulfill;
		// Set global modules for easy access
		setModules({
			modelModule: modules.modelModule,
			a2aModule: modules.a2aModule,
			mcpModule: modules.mcpModule,
			memoryModule: modules.memoryModule,
		});

		// Set global options
		setOptions({
			onIntentFallback: options?.onIntentFallback,
			onIntentFulfill: options?.onIntentFulfill,
			intentMode: options?.intentMode,
		});

		// Set global agent reference
		setAgent(this);

		this.initializeMiddlewares();
		this.initializeRoutes();
		this.app.use(errorMiddleware);
	}

	/**
	 * Initializes Express middlewares for security, CORS, and body parsing.
	 * Also applies authentication middleware if configured.
	 */
	private initializeMiddlewares(): void {
		// First so the whole request chain (auth included) shares one
		// AsyncLocalStorage context and every completion gets an access log.
		this.app.use(requestContextMiddleware());
		this.app.use(accessLogMiddleware());
		this.app.use(helmet());
		this.app.use(cors());
		// The A2A wallet check hashes the exact bytes received; keep them only
		// for /a2a, and only when that check is on.
		this.app.use(
			express.json({
				limit: "25mb",
				verify: this.a2a?.auth === "wallet" ? keepA2ARawBody : undefined,
			}),
		);
		this.app.use(express.urlencoded({ limit: "25mb", extended: true }));
	}

	/**
	 * Generates an A2A protocol agent card for discovery.
	 *
	 * The agent card contains metadata about the agent's capabilities,
	 * supported input/output modes, and connection information.
	 *
	 * @returns AgentCard object with agent metadata and capabilities
	 * @throws Error if manifest URL is invalid or missing
	 */
	public generateAgentCard = (): AgentCard => {
		const _url = new URL(this.manifest.url || "");
		_url.pathname = "a2a";

		return {
			name: this.manifest.name,
			description: this.manifest.description,
			version: version,
			protocolVersion: "0.3.0",
			url: _url.toString(),
			capabilities: {
				streaming: true, // The new framework supports streaming
				pushNotifications: false, // Assuming not implemented for this agent yet
				stateTransitionHistory: true, // Agent uses history
			},
			defaultInputModes: ["text"],
			defaultOutputModes: ["text", "task-status"], // task-status is a common output mode
			skills: [],
			supportsAuthenticatedExtendedCard: false,
		};
	};

	/**
	 * Initializes all HTTP routes including health check, agent discovery,
	 * query endpoints, and optional A2A endpoints.
	 *
	 * Routes initialized:
	 * - GET / - Health check endpoint
	 * - GET /.well-known/agent.json - Agent card discovery endpoint
	 * - /query/* - Query processing endpoints
	 * - /api/* - API endpoints for agent management
	 * - /a2a/* - A2A protocol endpoints (only if valid URL is configured)
	 */
	private initializeRoutes = (): void => {
		const auth = new AuthMiddleware(this.authModule);
		const authorize = this.authz
			? createAuthzMiddleware(this.authz.resolver, this.authz.routes)
			: undefined;

		this.app.get("/", async (_, res: Response) => {
			const { name, description } = this.manifest;
			res.status(200).send(
				`
        ⚡ AIN Agent: ${name} with ain-adk v${version}<br/>
        ${description}<br/><br/>
        Agent status: Online and ready.
      `.trim(),
			);
		});

		this.app.get(
			[
				"/.well-known/agent.json", // ~v0.2.0
				"/.well-known/agent-card.json", // v0.3.0~
			],
			async (_, res: Response) => {
				try {
					const card = this.generateAgentCard();
					res.json(card);
				} catch (_error) {
					res.status(StatusCodes.NOT_FOUND).send("No agent card");
				}
			},
		);

		const guards = authorize
			? [auth.middleware(), authorize]
			: [auth.middleware()];

		this.app.use("/query", ...guards, createQueryRouter());
		this.app.use("/intent", ...guards, createIntentRouter());
		this.app.use("/api", ...guards, createApiRouter());

		this.initializeA2ARoute();
	};

	/** Mounts `/a2a` as `options.a2a` says; closed when it is absent. */
	private initializeA2ARoute(): void {
		if (!this.a2a) {
			loggers.a2a.info(
				'A2A endpoint /a2a is closed. To open it, pass options.a2a: { auth: "wallet", trustedAgents: [...] } or { auth: "none" }.',
			);
			return;
		}
		if (!isValidUrl(this.manifest.url)) {
			loggers.a2a.warn(
				"A2A endpoint /a2a is not mounted: manifest.url is missing or not an http(s) URL.",
			);
			return;
		}
		if (this.a2a.auth === "none") {
			loggers.a2a.warn(
				'A2A endpoint /a2a is open without authentication (a2a.auth "none"): any caller that reaches it can act as any user.',
			);
			this.app.use("/a2a", createA2ARouter());
			return;
		}
		this.app.use(
			"/a2a",
			createA2AAuthMiddleware(
				this.generateAgentCard().url,
				this.a2a.trustedAgents,
			),
			createA2ARouter(),
		);
	}

	/**
	 * Starts the Express server on the specified port.
	 *
	 * @param port - The port number to listen on
	 */
	/** Initialize the agent once without binding another HTTP listener. */
	public initialize(): Promise<void> {
		this.initialization ??= (async () => {
			try {
				await this.memoryModule.initialize();
				await this.mcpModule?.connectToServers();
			} catch (error) {
				this.initialization = undefined;
				throw error;
			}
		})();
		return this.initialization;
	}

	/**
	 * Run the complete ADK query lifecycle inside an authenticated host application.
	 * The host must bind userId/thread access to its verified principal, never request-body identity.
	 * Uses the same intent, fulfillment and memory services as /query/stream.
	 */
	public async *query(
		threadMetadata: Parameters<QueryService["handleQuery"]>[0],
		queryData: Parameters<QueryService["handleQuery"]>[1],
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent> {
		await this.initialize();
		yield* container
			.getQueryService()
			.handleQuery(threadMetadata, queryData, undefined, signal);
	}

	public async start(port: number): Promise<void> {
		const server = this.app.listen(port, async () => {
			await this.initialize();

			// Start the scheduler if user workflow memory is available
			try {
				const userWorkflowMemory = this.memoryModule.getUserWorkflowMemory();
				if (userWorkflowMemory) {
					const schedulerService = container.getSchedulerService();
					await schedulerService.start();
				}
			} catch (_error) {
				// User workflow memory not implemented — skip scheduler
			}

			console.log(`AINAgent is running on port ${port}`);
		});

		// Graceful shutdown handling
		const gracefulShutdown = async (signal: string) => {
			console.log(`Received ${signal}, starting graceful shutdown...`);

			// Stop accepting new connections
			server.close(() => {
				console.log("HTTP server closed");
			});

			try {
				// Stop the scheduler
				try {
					const schedulerService = container.getSchedulerService();
					console.log("Stopping scheduler...");
					await schedulerService.stop();
				} catch (_error) {
					// Scheduler not initialized — skip
				}

				// Cleanup modules
				if (this.mcpModule) {
					console.log("Disconnecting from MCP servers...");
					await this.mcpModule.cleanup();
				}

				if (this.memoryModule) {
					console.log("Closing memory module...");
					await this.memoryModule.shutdown();
				}

				console.log("Graceful shutdown completed");
				process.exit(0);
			} catch (error) {
				console.error("Error during graceful shutdown:", error);
				process.exit(1);
			}
		};

		// Register signal handlers
		process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
		process.on("SIGINT", () => gracefulShutdown("SIGINT"));
		process.on("SIGHUP", () => gracefulShutdown("SIGHUP"));
	}
}

function validateA2AOptions(
	a2a: A2AOptions | undefined,
): A2AOptions | undefined {
	if (a2a === undefined) return undefined;
	if (typeof a2a !== "object" || a2a === null || Array.isArray(a2a)) {
		throw new Error(
			`Invalid options.a2a: ${JSON.stringify(a2a)} (expected { auth: "wallet", trustedAgents: [...] } or { auth: "none" })`,
		);
	}
	if (a2a.auth === "none") return a2a;
	if (a2a.auth !== "wallet") {
		throw new Error(
			`Invalid a2a.auth "${(a2a as { auth: unknown }).auth}": expected "wallet" or "none"`,
		);
	}
	if (!Array.isArray(a2a.trustedAgents)) {
		throw new Error("a2a.trustedAgents must be an array of agent addresses");
	}
	const bad = a2a.trustedAgents.find((address) => !isAddress(address));
	if (bad !== undefined) {
		throw new Error(
			`Invalid address in a2a.trustedAgents: ${JSON.stringify(bad)} (expected 0x followed by 40 hex characters)`,
		);
	}
	return a2a;
}
