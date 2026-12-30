# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is the AI Network Agent Development Kit (AIN-ADK), a TypeScript library for building AI agents with multi-protocol support. The library enables seamless integration with both MCP (Model Context Protocol) and A2A (Agent-to-Agent) communication protocols.

The repository is a pnpm workspace that holds the SDK and its provider packages. All published packages share one version (one Changesets `fixed` group).

## Repository Layout

```
packages/adk/                         @ainetwork/adk (the SDK): src/, tests/, tsup, jest (`@/` alias)
packages/providers/<kind>/<name>/     @ainetwork/adk-provider-<kind>-<name>: index.ts entry, tests/
  models/{azure,gemini}  memory/{mongodb,inmemory}  auth/{m365,google,firebase,next}  authz/mongodb
packages/providers/tsconfig.json      base tsconfig the providers extend
packages/providers/jest.config.cjs    one jest config for every provider's tests/
```

- Providers depend on the SDK with `workspace:^` in `peerDependencies` and `devDependencies`. `pnpm publish` (run by `changeset publish`) replaces them with the released version range.
- Every user-facing change to a published package adds a changeset (`pnpm changeset`) in the same commit or PR. The repository is in Changesets prerelease mode (`.changeset/pre.json`, tag `beta`).
- Providers import the SDK through its package exports, which point at `packages/adk/dist`: build the SDK before building or testing providers (`pnpm build` does).

## Key Commands

Run from the repository root.

```bash
pnpm install
pnpm build        # pnpm -r run build: the SDK first, then the providers (tsup, dual ESM/CJS)
pnpm test         # SDK suites, then provider suites
pnpm --filter @ainetwork/adk test tests/path/to/file.test.ts   # one SDK test file
pnpm test:providers packages/providers/models/azure            # provider tests under a path
pnpm lint         # Biome check of packages/adk/src (providers are not linted yet)
pnpm lint:write   # check and auto-fix
pnpm clean

# Release (see README.md "Releasing")
pnpm changeset            # add a changeset for a user-facing change
pnpm version-packages     # apply changesets: bump all packages, changelogs, lockfile (not `pnpm version`, a pnpm built-in)
pnpm release              # build, then changeset publish (pnpm publish of every version not on npm)
```

The husky pre-commit hook runs `pnpm lint`, `pnpm build` and `pnpm test`.

The rest of this file describes the SDK (`packages/adk`).

## Architecture Overview

### Core Components

1. **AINAgent** (`packages/adk/src/index.ts`)
   - Main Express server class that orchestrates all modules
   - Manages authentication middleware
   - Provides HTTP endpoints for agent interaction
   - Implements A2A discovery endpoints when in server mode
   - Supports streaming responses via SSE (Server-Sent Events)
   - Graceful shutdown handling for all connected modules

2. **Module System**
   - **AuthModule** (`packages/adk/src/modules/auth/`): Authentication handling (required)
     - Abstract class for custom authentication implementations
     - Returns `AuthResponse` with `isAuthenticated` and `userId`
   - **ModelModule** (`packages/adk/src/modules/models/`): AI model integrations (required)
     - Abstract `BaseModel` class for provider-agnostic implementation
     - Support for streaming and non-streaming responses
     - Unified tool/function conversion interface
   - **MemoryModule** (`packages/adk/src/modules/memory/`): Data persistence (required)
     - Thread management for conversation history
     - Intent storage and retrieval
     - Workflow storage and retrieval
     - Agent metadata management
   - **MCPModule** (`packages/adk/src/modules/mcp/`): Model Context Protocol client connections (optional)
     - Tool discovery and execution from MCP servers
     - Protocol implementation via stdio
   - **A2AModule** (`packages/adk/src/modules/a2a/`): Agent-to-Agent communication (optional)
     - RESTful API for inter-agent communication
     - Agent discovery via well-known endpoints
     - Task delegation with context passing
     - `new A2AModule({ auth })` holds the A2A configuration for both directions (`A2AModuleOptions`, validated in its constructor): `{ auth: "wallet", privateKey }` signs every outgoing A2A POST (only a JSON-RPC transport with a wrapped fetch is registered) and sends its address as `metadata.agentId`; `trustedAgents` / `auth: "none"` open `/a2a`, read by `AINAgent` through `getReceiveConfig()`

3. **Configuration Layer** (`packages/adk/src/config/`)
   - `agent.ts`: Global agent instance access
   - `modules.ts`: Module registry (setModules/getModelModule/getMemoryModule/etc.)
   - `options.ts`: Options registry (setOptions/getOnIntentFallback)
   - `manifest.ts`: Agent manifest storage

4. **DI Container** (`packages/adk/src/container/`)
   - `index.ts`: The `Container` class, which builds the service and controller singletons on demand and exposes `container.getXxxController()` accessors
   - Builds singleton services (ThreadService, IntentTriggerService, IntentFulfillService, ToolCallingService, QueryService, A2AService, ...) and controllers (QueryController, IntentController, and the `api/` controllers: Model, Agent, Thread, Intent, Document, WorkflowTemplate, UserWorkflow)

5. **Service Layer** (`packages/adk/src/services/`)
   - `query.service.ts`: Query processing with intent detection and fulfillment
   - `thread.service.ts`: Thread management operations
   - `a2a.service.ts`: A2A protocol operations
   - `intents/trigger.service.ts`: Intent router: picks the set of relevant intents (structured output, retried once without the schema if the model rejects it; malformed output falls back to no intent)
   - `intents/fulfill.service.ts`: Fulfills the matched intents with one tool loop (executor intents run first)
   - `tool-calling.service.ts`: The tool loop (concurrent tool calls, A2A call limits, final no-tools answer after the iteration cap)

6. **Controller Layer** (`packages/adk/src/controllers/`)
   - `query.controller.ts`: Query endpoint handlers (both streaming and non-streaming)
   - `a2a.controller.ts`: A2A-specific endpoint handlers
   - `api/threads.api.controller.ts`: Thread management API
   - `api/model.api.controller.ts`: Model management API
   - `api/agent.api.controller.ts`: Agent management API
   - `api/intent.api.controller.ts`: Intent management API
   - `api/workflow-template.api.controller.ts`, `api/user-workflow.api.controller.ts`: Workflow template and user workflow APIs

7. **Tool Abstraction**
   - `ConnectorTool` type for protocol-agnostic tool representation
   - `IAgentConnector` interface for connector management (MCP/A2A)
   - `CONNECTOR_PROTOCOL_TYPE` enum for tool source identification

8. **Type System** (`packages/adk/src/types/`)
   - `agent.ts`: Agent manifest and configuration types
   - `memory.ts`: Thread, Intent, Workflow, and message types 
   - `stream.ts`: Streaming event and chunk types
   - `tool.ts`: Tool interfaces and response types
   - `auth.ts`: Authentication scheme interfaces
   - `mcp.ts`: MCP-specific types

### Key Patterns

1. **DI Container Pattern**: Centralized dependency management via `packages/adk/src/container/`
   - Services and controllers are created as singletons
   - Routes use `container.getXxxController()` for clean, simple code
   - `container.reset()` available for testing
2. **Module Registration**: All modules follow a consistent registration pattern with the main agent
3. **Tool Execution**: Tools are executed through a unified interface regardless of source (MCP/A2A)
4. **Streaming Support**: Dual implementation pattern for query processing (streaming and non-streaming)
5. **Logging**: Service-specific loggers with structured logging
   - Available loggers: `agent`, `intent`, `intentStream`, `mcp`, `a2a`, `model`, `server`, `fol`, `http`
6. **Error Handling**:
   - Global error middleware for uncaught errors
   - Custom `AinHttpError` for HTTP-specific errors: the only error whose own message a client sees (`publicErrorMessage` in `packages/adk/src/middlewares/error.middleware.ts`, also used for SSE `error` events and failed A2A task statuses); others get a fixed text by status. Throw it only with text meant for the caller
   - Graceful error propagation in streaming contexts
7. **Type Safety**:
   - Extensive use of TypeScript interfaces and strict mode
   - Generic types for model implementations
   - Discriminated unions for stream events

### Important Conventions

1. **Code Style**
   - Use Biome for formatting (tabs, double quotes)
   - Follow existing patterns in similar files
   - Maintain strict TypeScript types

2. **Dependency Injection**
   - Use `packages/adk/src/container/` for obtaining service/controller instances
   - Services receive dependencies via constructor (testable)
   - Global modules accessed via `packages/adk/src/config/modules.ts` getters

3. **Module Development**
   - Extend base module classes when creating new modules
   - Implement proper initialization and cleanup methods
   - Register modules via `setModules()` in AINAgent initialization

4. **API Endpoints**
   - Standard query endpoints: `/query`
   - API for agent management: `/api`
   - A2A endpoints: `/a2a`, mounted only when `manifest.url` is valid and the `A2AModule`'s receive config (`getReceiveConfig()`) is set: `{ auth: "wallet", trustedAgents }` (non-empty) (bearer token signed per request, verified by `packages/adk/src/middlewares/a2a-auth.middleware.ts`; the verified address owns the thread and, via `OwnedTaskStore` in `packages/adk/src/routes/a2a.routes.ts`, the A2A tasks) or `{ auth: "none" }` (caller-supplied `metadata.agentId`). Otherwise closed (404). Tokens: `packages/adk/src/utils/a2a-auth.ts`

5. **Testing**
   - Use Jest for unit tests
   - Test files should use `.test.ts` extension
   - Mock external dependencies appropriately
   - Use `container.reset()` to clear singleton instances between tests

### Environment Configuration

The project uses environment variables for configuration. Key variables include:
- Model API keys (OpenAI, Google, Anthropic, etc.)
- Server configuration (port, host)
- A2A settings (agent URL, discovery endpoints)
- Database connections (for memory modules)
- Authentication credentials
- **Intent System Configuration**:
  - `DISABLE_MULTI_INTENTS=true` or `=1`: Enable single-intent mode (default: multi-intent mode)

### Intent System Architecture

A router picks the set of relevant intents and one tool loop handles them all. There is no subquery decomposition and no aggregation step.

- `IntentTriggerService` asks the model (structured output) which intents are relevant and returns `{ intents }`. If the call with `responseSchema` fails it retries once without it, and a model that answered 400 is routed without the schema from then on; a markdown fence around the JSON is tolerated. Malformed output falls back to no intent with a warning.
- Mode: `DISABLE_MULTI_INTENTS=true|1` or `intentMode: "single"` keeps at most one intent; the default (`"multi"`) keeps all relevant intents.
- `IntentFulfillService` runs ONE tool loop for all matched prompt intents. When executor results are passed to the loop, the answer prompt gets an `<earlier_results>` section telling the model the user has not seen them. "Executor" intents (a stream from `onIntentFulfill`, or a mapped workflow) are either the response (exactly one matched intent) or run first, one after another, with their text fed to the loop as prior results. A mapped workflow that fails before its first event is answered by the tool loop.
- `ToolCallingService.run`: tool calls of one model turn run concurrently (A2A calls to the same agent are queued); A2A tools take a model-written `request` argument; the same agent can be asked up to `MAX_A2A_CALLS_PER_AGENT` (3) times and an identical repeated request is rejected; a failed A2A call is returned as an error result and may be retried (it counts toward neither the duplicate guard nor the call limit), and after `MAX_A2A_FAILURES_PER_AGENT` (2) failures of one agent further calls to it are rejected; after `MAX_TOOL_ITERATIONS` (15) one final no-tools model call produces the answer.
- `toModelHistory(thread, turn?)` (`packages/adk/src/utils/model-context.ts`) is the only projection from a stored thread to model context (`{ role, text }`); thinking messages are excluded and turn-scoped context (attached documents, prior executor results) never touches `thread.messages`.
- Cancellation: `handleQuery(..., isA2A?, signal?)` / `AINAgent.query(..., signal?)`; interrupted answers with text are saved with `metadata.interrupted: true`. An abort during routing stores nothing; `/query/stream` and the workflow template run (which stores nothing) abort when the response closes before it ended (`streamEventsToSSE` `stopOnDisconnect: true` in `packages/adk/src/utils/sse-stream.ts`), while the SSE endpoints that store results (default `false`) run to completion; hooks receive an optional `signal`.

### Workflow System

The library provides built-in workflow management:

- **Workflow Memory Interface**: Abstract methods in `BaseMemoryModule`
  - `createWorkflow(workflow)`: Create new workflow
  - `updateWorkflow(id, workflow)`: Update existing workflow
  - `getWorkflow(id)`: Retrieve workflow by ID
  - `listWorkflows(userId?)`: List workflows (optionally filtered by userId)
  - `deleteWorkflow(id)`: Delete workflow
- **Workflow API**: RESTful endpoints via `WorkflowTemplateApiController` and `UserWorkflowApiController`
  - Workflow templates: `GET /api/workflow-template`, `GET /api/workflow-template/:id`, `POST /api/workflow-template`, `POST /api/workflow-template/update/:id`, `POST /api/workflow-template/delete/:id`
  - User workflows: `GET /api/user-workflow`, `GET /api/user-workflow/:id`, `POST /api/user-workflow`, `POST /api/user-workflow/:id/execute`, `POST /api/user-workflow/update/:id`, `POST /api/user-workflow/delete/:id`
- **Display Query Support**: Queries can include optional `displayQuery` parameter for workflow visualization

### Build Considerations

- **Dual Module System**: Outputs both ESM and CJS formats
  - ESM: `dist/esm/` with native ES modules
  - CJS: `dist/cjs/` with CommonJS modules
- **TypeScript Configuration**:
  - Path alias `@/` maps to `packages/adk/src/`
  - Strict mode enabled for type safety
  - Target: ES2022 or later
- **Build Tool**: Uses tsup for efficient bundling
- **Export Paths**: 
  - Main entry: `@ainetwork/adk`
  - Modules: `@ainetwork/adk/modules`
  - Types: `@ainetwork/adk/types/*`
  - Utils: `@ainetwork/adk/utils/*`