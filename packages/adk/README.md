<img width="948" height="851" alt="violet" src="https://github.com/user-attachments/assets/21cdd435-6532-4ce5-b0cd-751e76d3bd7b" />

# AI Network Agent Development Kit (AIN-ADK)

A TypeScript library for building AI agents with multi-protocol support including MCP (Model Context Protocol) and A2A (Agent-to-Agent) communication.

## NOTE
**IMPORTANT: This project is currently under active development. Features may be incomplete, and there might be significant changes in future updates. Please be aware that some functionalities may not work as expected or might change without prior notice.**

## Features

- **Multi-Protocol Support**: Integrate with MCP servers and A2A agents
- **Modular Architecture**: Flexible module system for models, memory, MCP, and A2A
- **Multiple AI Models**: Support for Azure OpenAI and Gemini (`@ainetwork/adk-provider-model-*`) with easy extensibility
- **Thread Management**: Built-in memory module for conversation history
- **Intent System**: Intent routing (one intent or all relevant intents) fulfilled by a single tool loop
- **Workflow Management**: Built-in workflow storage and execution with display query support
- **Document System**: First-class, mutable documents with slot-filling, faceted labels, and AI-generated advice
- **Dual Build System**: Supports both ESM and CJS formats for maximum compatibility
- **Structured Logging**: Winston-based logging system with service-specific loggers
- **TypeScript First**: Built with strict TypeScript configuration

## Installation

#### **npm**
```bash
npm install @ainetwork/adk
```
#### **pnpm**
```bash
pnpm add @ainetwork/adk
```

> **Beta:** the 0.9 API described in this README is in beta. Install it with `pnpm add @ainetwork/adk@beta` (or pin `0.9.0-beta.0`); plain `@ainetwork/adk` still resolves to the last stable 0.8.x.

### Requirements

- Node.js >= 20
- TypeScript >= 5.8

## Providers

Model, memory, auth and authz implementations are published as separate `@ainetwork/adk-provider-*` packages from the same [repository](https://github.com/ainetwork-ai/ain-adk).

## Architecture

### Core Components

- **AINAgent** (`src/index.ts`): Main Express.js server class that orchestrates all modules
- **DI Container** (`src/container/`): Dependency injection container for services and controllers
- **ModelModule** (`src/modules/models/`): Manages AI model integrations with streaming support
- **MCPModule** (`src/modules/mcp/`): Handles Model Context Protocol connections
- **A2AModule** (`src/modules/a2a/`): Manages agent-to-agent communication
- **MemoryModule** (`src/modules/memory/`): Provides threads, intents, and conversation history

### Runtime Scope

AIN-ADK currently assumes a single agent runtime per Node.js process. Create one `AINAgent` instance per process; running multiple `AINAgent` instances concurrently in the same process is not currently supported.

### Module System

The library uses a flexible module architecture:

```typescript
interface AINAgentModules {
  authModule: AuthModule;      // Required - authentication handling
  modelModule: ModelModule;    // Required - AI model integrations
  memoryModule: MemoryModule;  // Required - thread/intent/workflow storage
  a2aModule?: A2AModule;       // Optional - agent-to-agent communication
  mcpModule?: MCPModule;       // Optional - MCP server connections
  authz?: AuthzConfig;         // Optional - route authorization (resolver + routes)
}
```

Each module can be independently configured and passed to the agent constructor.

The `MemoryModule` exposes an optional `IDocumentMemory` (`getDocumentMemory()`). When the underlying memory implementation provides it, document storage and the `/api/document` endpoints are enabled; older implementations that omit it remain fully backward compatible.

### Intent System

An existing authenticated host can run the **full `AINAgent` query lifecycle**
without starting another HTTP server:

```typescript
for await (const event of agent.query(
  { type: ThreadType.CHAT, userId: verifiedUser.id, threadId },
  { query: userMessage },
)) {
  // Forward ADK intent/fulfillment events to the host's existing transport.
}
```

`query()` initializes the agent once and uses the same intent triggering,
fulfillment, and memory services as `/query/stream`. The host is
responsible for authenticating the principal and authorizing the thread before
calling this API. `onIntentFulfill` optionally binds matched intents to a host's
controlled execution stream; returning `undefined` preserves built-in
fulfillment. `onIntentFallback` continues to handle unmatched queries. These
hooks do not replace the ADK query or memory lifecycle.

A router picks the set of relevant intents and one tool loop fulfills them all:

- **Multi-Intent Mode (Default)**: all relevant intents are kept and handled together
- **Single-Intent Mode**: at most one intent (`DISABLE_MULTI_INTENTS=true|1`, or the `AINAgent` constructor option `intentMode: "single"` — third argument, `new AINAgent(manifest, modules, { intentMode })`; the option takes precedence over the environment variable)
- **Executor intents**: an intent answered by an `onIntentFulfill` stream or a mapped workflow is the whole response when it is the only match. With several matches, executors run first, one after another in matched order, and their text is passed to the tool loop: it is not streamed to the client (their other events are), and the model is told to carry it into the final answer in full. A mapped workflow that fails before its first event falls back to the tool loop
- **One tool loop**: tool calls of a model turn run concurrently; A2A agents are asked with a model-written request; no separate aggregation step. Limits: up to `MAX_A2A_CALLS_PER_AGENT` (3) calls per agent per request, identical repeated requests are rejected, failed calls can be retried up to `MAX_A2A_FAILURES_PER_AGENT` (2), and after `MAX_TOOL_ITERATIONS` (15) one final call without tools produces the answer
- **Cancellation**: pass an `AbortSignal` to `agent.query(..., signal)`; interrupted answers with text are saved with `metadata.interrupted: true`
- **Streaming Support**: Real-time response streaming with `thinking_process` events for progress visibility

### Workflow System

Built-in workflow management capabilities:

- **Workflow Storage**: Save, retrieve, list, and delete workflows via MemoryModule
- **Display Query Support**: Separate display query for workflow execution visualization
- **Structured Execution**: Define workflows with tasks and response blocks
- **RESTful API**: Complete workflow management through `/api/workflow-template` and `/api/user-workflow` endpoints

### Document System

Documents are first-class, **mutable** entities that hold the canonical result of a workflow or query as markdown. They are *referenced* from threads (via a `document` message part) rather than embedded, so manual edits are always reflected wherever the document is rendered. The system is enabled whenever the memory implementation provides an `IDocumentMemory` (`getDocumentMemory()`); it is optional and fully backward compatible.

- **Document Storage**: CRUD via `IDocumentMemory` — `getDocument`, `createDocument`, `updateDocument`, `deleteDocument`, `listDocuments(userId?, filter?)`. Documents are versioned (`version` increments on every update) and track `editedManually`.
- **Slots**: A document body may contain `{{slot:slotId}}` tokens backed by `DocumentSlot` entries. Each slot has a lifecycle status (`empty` → `running` → `resolved`/`failed`) and an optional `binding` to a workflow (with `executionVariables`) or a query. Slots are filled on demand and the resolved `DocumentFragment` (markdown + structured render blocks) is substituted at render time.
- **Rendering**: `renderDocument(document)` (`src/utils/document-render.ts`) produces final markdown by substituting each slot token with its resolved fragment, falling back to a status placeholder for unresolved slots. Tokens with no matching slot are left untouched.
- **Faceted Labels**: `labels` (e.g. `{ category: "logbook", workplaceId: "123", month: "2026-06" }`) provide schema-free grouping. The nesting/hierarchy order is chosen at query or render time, so any number of grouping levels is supported without schema changes. Listing supports subset-match filtering by `labels`, plus `workflowId`/`threadId`/`source`.
- **Workflow Promotion**: When document memory is available, a user-workflow execution promotes its result into a first-class document and references it from the thread (instead of embedding the markdown inline).
- **Rich Messages**: Thread message content supports `type: "rich"` with `MessagePart[]` mixing `TextPart` and `DocumentPart` (a `documentId` reference resolved client-side), alongside the legacy `text` form.

### AI Document Advice

The library can generate a short, operational AI **advice** from a document's rendered content:

- **Streaming generation**: `DocumentAdviceService.generateAdviceStream` runs a single-turn streaming completion over the rendered document and emits `text_chunk` events over SSE.
- **Caching**: On completion the advice is cached on `document.advice` (`{ content, generatedAt }`). The cache write persists only the advice metadata and does not bump the document version, avoiding lost updates against concurrent edits. Nothing is persisted on error or empty output.
- **Prompt resolution**: A per-call `advicePrompt` (request body) takes precedence, then the agent-memory hook `getDocumentAdvicePrompt()`, then a built-in Korean default prompt.

### Dependency Injection

The library uses a DI Container pattern for managing services and controllers:

```
src/
├── config/              # Global configuration
│   ├── agent.ts         # Agent instance access
│   ├── modules.ts       # Module registry (ModelModule, MemoryModule, etc.)
│   ├── options.ts       # Options registry (onIntentFallback, etc.)
│   └── manifest.ts      # Agent manifest
├── container/           # DI Container
│   └── index.ts         # DI container: builds service and controller singletons
```

Benefits:
- Centralized dependency management
- Singleton instances for memory efficiency
- Easy testing with mock injection
- Clean separation between configuration and runtime objects

### Protocol Support

#### MCP (Model Context Protocol)
- Connects to external MCP servers via stdio
- Automatic tool discovery and execution
- Supports multiple concurrent MCP servers
- Protocol-specific tool wrapping as `IMCPTool`
- Per-connector `requestTimeoutMs` override (in `MCPConfig`) for long-running tools; overrides the SDK's default 60s per-request timeout and uses `resetTimeoutOnProgress` so tools that stream progress notifications stay alive past the base timeout

#### A2A (Agent-to-Agent)  
- RESTful API for inter-agent communication
- Streaming response support via SSE
- Agent discovery via well-known endpoints (`.well-known/agent-card.json`)
- Task delegation with thread context passing
- Protocol version 0.3.0 support
- Task lifecycle (A2A server):
  - `tasks/cancel` stops a running task: the query is aborted (no further model or tool calls start; tool and sub-agent calls already running finish), the task ends with one final `canceled` status, and nothing follows it. Text already generated is saved to the thread with `metadata.interrupted: true`. `tasks/cancel` answers as soon as the abort is signalled, before the run has fully stopped, so the partial answer may be saved a moment after the reply.
  - A caller that closes a `message/stream` response before it ended cancels the task the same way. An `A2AModule` caller closes it when its stream is returned early or fails, and when the `signal` given to `useTool(tool, query, threadId, signal)` / `sendTask({ …, signal })` fires; the tool loop and delegated workflow tasks pass the query's signal, so a caller whose own query is aborted stops the peer's task. Closing a `tasks/resubscribe` stream only stops watching.
  - A message naming a task that is still running is refused with JSON-RPC invalid-request `Task is already running`; the running task is not touched. A message without `parts` or `metadata` is refused with invalid-params.
  - An open stream carries a `: keepalive` SSE comment every 15 seconds.
  - Tasks are kept in memory after their last update for one hour when finished (completed, failed, canceled, rejected) and for 24 hours otherwise, then dropped (`tasks/get` answers "task not found"). Threads are stored by the memory module and are not affected.
- Failures: a failed task's status text and the SSE `error` event follow the error exposure rule below; other detail stays in this agent's log.
- Closed by default: the `/a2a` endpoint is mounted only when the `A2AModule`'s `auth` option opens it (see below)

##### Configuring A2A: `new A2AModule({ auth })`

One `auth` option on the `A2AModule` sets both how this agent calls peers and how `/a2a` accepts requests:

| `A2AModule` options | Calling peers | Receiving on `/a2a` |
| --- | --- | --- |
| none (`new A2AModule()`) | unsigned | closed (404) |
| `{ auth: "none" }` | unsigned | open to anyone (warning at startup) |
| `{ auth: "wallet", privateKey }` | signed | closed (404) |
| `{ auth: "wallet", trustedAgents }` | unsigned | signed requests from `trustedAgents` only |
| `{ auth: "wallet", privateKey, trustedAgents }` | signed | signed requests from `trustedAgents` only |

```typescript
import { A2AModule } from "@ainetwork/adk/modules";

const a2aModule = new A2AModule({
  auth: "wallet",
  privateKey: process.env.A2A_PRIVATE_KEY, // sign outgoing requests
  trustedAgents: ["0x…", "0x…"],           // accept requests signed by these addresses (0x + 40 hex, any casing)
});
const agent = new AINAgent(manifest, { ...modules, a2aModule });
```

The constructor throws for options that configure nothing or contradict each other: `auth: "wallet"` with neither a `privateKey` nor a non-empty `trustedAgents`, `auth: "none"` with a `privateKey` or `trustedAgents`, an unknown `auth`, a malformed key or address, and options without `auth` that set `privateKey` or `trustedAgents`.

`/a2a` serves only when `manifest.url` is a valid http(s) URL **and** the agent's `A2AModule` opens it:

- **Closed (default):** without an `A2AModule`, without `auth`, or with `auth: "wallet"` and no (or an empty) `trustedAgents`, `/a2a` is not mounted (requests get 404); the agent card is still served. A startup log line says how to open it.
- **`{ auth: "wallet", trustedAgents }`:** every request that reaches `/a2a` needs `Authorization: Bearer <token>` signed by one of `trustedAgents`. A request without a valid token gets HTTP 401 with `{ "error": "Unauthorized", "reason": "<code>" }` (the reason is also logged). Some requests are answered before the token is checked: a CORS preflight (`OPTIONS`) gets 204 from the CORS middleware, a body that is not valid JSON gets 400, a non-UTF charset 415 and a body over the 25 MB limit 413 from the body parser (each with a fixed message); none of them reaches the A2A handler. The body must be `application/json`.
  - The verified address (lowercase) becomes the thread's user id; the request's `metadata.agentId` is ignored.
  - A2A tasks belong to the verified caller that created them: another caller's task id answers "task not found" to `tasks/get`, `tasks/cancel`, `tasks/resubscribe` and to `message/send` / `message/stream` with that `taskId`.
  - A malformed address throws when the `A2AModule` is constructed. The list is not secret: the 401 reason tells a caller whether the address it claims is listed.
- **`{ auth: "none" }`:** no verification (the pre-0.9 behaviour), logged as a warning at startup. The caller-supplied `metadata.agentId` is used as the user id, so any caller that reaches `/a2a` can act as any user.

The token is `adk1.<base64url(JSON)>.<signature hex>`. The JSON is `{ iss, aud, iat, exp, bodyHash }`:

- `iss`: the signer's address.
- `aud`: the URL the request is sent to. The receiver compares it, as an exact string, with its own agent card `url`, which is `manifest.url` with the path replaced by `/a2a`.
- `iat`, `exp`: issue and expiry time in seconds, `exp = iat + 60`. The receiver accepts a token only while `iat - 60 <= now <= exp` on its own clock: 60 seconds of tolerance for a signer clock running ahead, none after `exp`.
- `bodyHash`: the SHA-256 hex of the request body bytes, after any `Content-Encoding` is decoded (the SDK client sends uncompressed bodies).

The signature is an EIP-191 `personal_sign` (secp256k1, keccak256) over `adk1.<base64url>`: 65 bytes r‖s‖v as hex (with or without `0x`), with v = 27 or 28 and a low s, as Ethereum signers produce.

What `"wallet"` does and does not give you:

- It authenticates the **calling agent**, not an end user. Every request a trusted agent sends lands in threads and tasks owned by that agent's address.
- It is one-way: the receiver authenticates the caller. The caller does not authenticate the receiver beyond the URL it connects to and that connection's TLS.
- There is no nonce: a captured request can be replayed unchanged while its token is accepted. A replayed request is processed again: it is added to the same thread, and the replayer receives the new answer, which is generated with that thread's history in context. A replayed `tasks/get` returns that task again. The worst case, from the moment the token was signed:
  - clocks in sync: 60 seconds;
  - signer clock up to 60 seconds ahead of the receiver: up to 120 seconds;
  - signer clock behind the receiver: shorter, and 60 seconds or more behind rejects every token as `expired`. Keep the clocks synchronised (NTP).

  Use HTTPS so requests cannot be captured.
- A token is valid at every agent whose card `url` equals its `aud`. Give each agent a distinct `manifest.url` origin (the path is replaced by `/a2a`, so `https://host/a` and `https://host/b` share `https://host/a2a`), and do not share a key between environments that reuse the same URL (for example `http://localhost:…` in development and production).
- Behind a reverse proxy, `manifest.url` must be the public URL callers use. Otherwise every caller is rejected with `wrong_audience`.
- secp256k1 signatures are not post-quantum. The `adk1` prefix versions the token format so the scheme can change later.

##### Sending A2A requests: `privateKey`

```typescript
import { addressFromPrivateKey } from "@ainetwork/adk";
import { A2AModule } from "@ainetwork/adk/modules";

const privateKey = process.env.A2A_PRIVATE_KEY!; // 32-byte hex, with or without 0x
console.log(addressFromPrivateKey(privateKey)); // give this address to the receiving agents' operators
const a2aModule = new A2AModule({ auth: "wallet", privateKey });
```

With a key, every A2A request (streaming included, one token per HTTP request) carries a token for the URL it is sent to and its exact body, and `metadata.agentId` is the key's address. The agent card is fetched without a token. Only the JSON-RPC transport is used: a peer whose card offers no JSON-RPC interface fails with "No compatible transport found" rather than receiving an unsigned request. Without a key (`new A2AModule()`, `{ auth: "none" }` or `{ auth: "wallet", trustedAgents }`), requests are sent unsigned with a random `metadata.agentId`, as before. A malformed key throws. The SDK does not read environment variables itself; the application passes the key.

### Key Features

- **Unified Tool Interface**: Protocol-agnostic `ConnectorTool` and `IAgentConnector` interfaces
- **Streaming Support**: Dual implementation for streaming and non-streaming queries
- **Intent System**: Intent routing (one intent or all relevant intents) fulfilled by a single tool loop
- **Workflow Management**: Built-in workflow storage and execution with display query support
- **Document System**: Mutable documents with on-demand slot-filling, faceted labels, and cached AI advice
- **Service Layer**: Clean separation with controllers and services
- **Type Safety**: Comprehensive TypeScript types with strict mode
- **Error Handling**: Global error middleware with structured logging
- **Authentication**: Required auth middleware via `AuthModule` interface
- **Graceful Shutdown**: Proper cleanup of modules and connections

## Development

The SDK is `packages/adk` in the [ain-adk monorepo](https://github.com/ainetwork-ai/ain-adk), a pnpm workspace that also holds the provider packages. Run the commands from the repository root.

### Scripts

```bash
pnpm install
pnpm build          # Build every package; the SDK first (tsup, ESM and CJS)
pnpm lint           # Check packages/adk/src with Biome
pnpm lint:write     # Check and auto-fix with Biome
pnpm test           # Run the SDK's and the providers' Jest tests
pnpm --filter @ainetwork/adk test tests/path/to/file.test.ts   # One SDK test file
pnpm clean          # Remove build artifacts
```

### Releases and betas

The SDK and the provider packages are released together with Changesets and always share one version; see "Releasing" in the [repository README](https://github.com/ainetwork-ai/ain-adk#releasing). Prerelease versions are published under the npm dist-tag `beta`; the `latest` tag is not touched, so `npm install @ainetwork/adk` keeps resolving to the last stable version.

Consumers install a beta with `pnpm add @ainetwork/adk@beta` (whatever `beta` points to now) or pin an exact version, e.g. `"@ainetwork/adk": "0.9.0-beta.0"`. A range like `^0.9.0` does not match prereleases; `^0.9.0-beta.0` matches the betas and the later 0.9.x releases.

## Migrating to 0.9.0 (beta)

The query pipeline was restructured. Breaking changes:

- `/a2a` is closed unless the `A2AModule` opens it: `new A2AModule()` (and an agent without an `A2AModule`) no longer mounts `/a2a`, so peer agents get 404, even with `manifest.url` set. Open it in one of two ways: `new A2AModule({ auth: "wallet", trustedAgents: [addresses] })` (callers sign each request with `new A2AModule({ auth: "wallet", privateKey })`; the verified address becomes the thread's user id), or `new A2AModule({ auth: "none" })` to keep the old unauthenticated behaviour on a trusted network. See "Configuring A2A".
- `BaseModel.generateMessages({ query, thread, systemPrompt })` is now `generateMessages({ query, history?, systemPrompt? })`: it takes `history` instead of `thread`. `history` is the projected model context (`ContextMessage[]` = `{ role, text }`, from `toModelHistory(thread, turn?)`; import them from `@ainetwork/adk/types/model-context` and `@ainetwork/adk/utils/model-context`). Code in `onIntentFulfill` / `onIntentFallback` hooks that called `generateMessages({ query, thread })` must pass the `history` from the hook context instead.
- `IntentTriggerResult.needsAggregation` is removed; the result is `{ intents }`.
- `FulfillmentResult` is removed.
- `IAgentMemory.getAggregatePrompt` is removed (there is no aggregation step).
- `A2AModule.getMessagePayload` takes the connector name as a required third parameter.
- Hooks receive `history` and an optional `signal` (the request's `AbortSignal`) in their context; a hook executor may stop early when it fires. Existing hooks need no change. In multi mode, matched executors run one after another and each `onIntentFulfill` call happens right before its executor runs, so its `history` ends with the text of the executors that ran before it. Those results are available only through `history`, not `thread.messages`.
- A cancelled A2A-server task now saves its partial text with `interrupted: true`. `tasks/cancel` (and closing a `message/stream` response early) now actually stops the task; before, it only rewrote the stored state while the run continued. A finished A2A task is dropped an hour after its last update, an unfinished one after 24 hours. `A2AModule.useTool` takes an optional fourth `signal` and `sendTask` an optional `signal` field; aborting it, or returning the stream early, now closes the request and cancels the peer's task.
- Error exposure rule: a client reads an error's own message only when it is an `AinHttpError` (any status; check with `isAinHttpError` from `@ainetwork/adk/types/agent`, which also recognises one from the package's other ESM/CommonJS build). Every other error gets a fixed text and keeps its status: `Internal server error` for a 5xx or no status, the status's reason phrase for a 4xx (`Forbidden`, `Too Many Requests`, …). Body parser failures answer a fixed message per kind (`Malformed request body` 400, `Request body too large` 413, `Unsupported charset` 415, …) and an undecodable URL parameter `Malformed URL` 400. The rule applies to JSON error responses, SSE `error` events (whose `status` is set when the error has one) and a failed A2A task's status text (`Agent error: <message>`). Only throw `AinHttpError` with text meant for the caller. A failing `AuthModule` now answers `Internal server error` instead of a 500 that embedded its exception. Missing workflows/documents/slots answer 404, a workflow without a structured definition 422, a slot without a bound workflow 400, missing document memory 503; a failed workflow task reads `Workflow task failed: <taskId>` without the task's error text. Clients that matched on the old texts must change; details are logged on the server.
- `DISABLE_MULTI_INTENTS` / `intentMode` still exist; they now mean "at most one intent" versus "all relevant intents". `intentMode` is an `AINAgent` constructor option (`new AINAgent(manifest, modules, { intentMode })`) and takes precedence over `DISABLE_MULTI_INTENTS`.
- `TriggeredIntent.subquery` is kept (and still stored in the user message's `metadata.intents`) but is now always the full user query; there is no decomposition.
- Custom router instructions (`IAgentMemory.getSingleTriggerPrompt` / `getMultiTriggerPrompt`) replace only the instruction block; the ADK always appends the output format and requests the output schema. Rewrite custom instructions that ask for subqueries, `needsAggregation`, or decomposition. The router reads only `{ "intents": [{ "intentName": string, "actionPlan": string }], "actionPlan": string }` — `intents` must be an array; each item needs an `intentName` that names a registered intent; the top-level `actionPlan` is used only when no intent matched (the structured-output schema requires it, the parser does not). Output in the old shape (subqueries, `needsAggregation`, a flat single-intent object) is treated as "no intent matched".
- Routing requests structured output (`responseSchema`). When that call fails for any reason other than an abort, routing retries once without it and parses the prompt-described JSON (a surrounding markdown code fence is tolerated). A model whose first error was HTTP 400 and whose retry succeeded is routed without `responseSchema` from then on, until the process restarts.
- `@ainetwork/adk/utils/attached-documents`: `injectAttachedDocuments` is replaced by `renderAttachedDocuments(memoryModule, thread, documentIds?, filterText?)`, which returns the rendered documents as one string (or `undefined` when there is nothing to attach) and no longer pushes a message onto `thread.messages`. The caller adds the text itself: the pipeline puts it in the turn context (`{ attachedDocuments, priorResults: [] }`), and `toModelHistory(thread, turn)` appends it as a trailing `USER` entry after the stored history. Code that called `injectAttachedDocuments(...)` and then read `thread.messages` should call `renderAttachedDocuments(...)` and append the returned text to its own model input (for example `toModelHistory(thread, { attachedDocuments: text, priorResults: [] })`). Never store it on the thread.
- A routing error on a new thread no longer leaves an empty thread behind: every new thread (including a workflow thread created with its own `title`) is created after routing succeeds.
- An abort during routing (the client disconnects from `/query/stream`, or the `signal` passed to `AINAgent.query` fires) leaves nothing stored: no thread is created, no user message is saved, no further events are sent, and no error is thrown. The router and title model calls receive the signal. Fulfillment also checks the signal before each executor and before the tool loop.
- A2A sub-agents receive a `request` written by the model instead of the user's query verbatim (the user's query is the fallback when the model writes none), and may be asked up to 3 times per agent per turn. A failed call is reported to the model as an error result and may be asked again; it counts toward neither the duplicate guard nor the limit. After `MAX_A2A_FAILURES_PER_AGENT` (2) failures of one agent in a request, further calls to that agent are not executed and the model gets an error result telling it to stop calling it.
- `A2AModule.useTool` now throws once its retry is exhausted (like `sendTask`) instead of returning the error as text. `useTool` and `sendTask` also throw for an unknown connector. They also throw (without the retry) when the sub-agent ends its task as `failed`, `rejected` or `canceled`; the message carries the state and the agent's status text. Before, such a task returned an empty result. For a workflow this means an A2A task whose sub-agent fails is now a failed task: later tasks are skipped, the run ends with an error, and a document slot being filled becomes `failed`.
- Tool calls issued in the same model turn run concurrently (calls to the same A2A agent still run one after another). MCP servers and tools with side effects must tolerate concurrent calls.
- A thread created by an A2A call (a peer agent asking this agent) no longer gets a model-generated title; its title is the first 50 characters of the request. This saves one model call per delegated conversation.
- The default router prompts (single and multi) now say that an intent is selected only when answering requires doing that intent's work; greetings, small talk and questions about what the agent can do match no intent. A stored router prompt replaces these instructions as before.
- An intent with `toolChoice: "required"` still forces a tool call on the first model call of the turn, whatever the default prompt says.
- On a new thread the `thread_id` event is now sent after routing has finished (routing and title generation run together first, so that an abort during routing leaves nothing stored); the first event arrives later than before.
- The model and the router no longer see thinking messages of earlier turns, and both read a stored user message's `metadata.query` (the text that was routed) when it is present, not the display text.
- Custom `BaseModel` implementations: `ModelFetchOptions` gained `responseSchema` (structured output for `fetch`) and `signal` (abort). A model that ignores `responseSchema` still works, because the prompt describes the format; a model that ignores `signal` keeps its request running after a cancellation.
- The default answer prompt no longer tells the model to call a tool before every answer. A tool call is still mandatory for anything that involves data, analysis, forecasting or a fact not in the conversation, and the model must not state figures that did not come from a tool; greetings, capability questions and unrelated requests are answered directly. A stored agent prompt is appended unchanged.
- An answer cut off by cancellation (client disconnect from `/query/stream`, abort, error mid-stream) is saved with the new stored key `metadata.interrupted: true`.
- In single mode the matched intent's prompt is now wrapped in an `<intent name="…">…</intent>` section at the end of the system prompt (after the agent prompt), the same format multi mode uses for each intent.
- `/query/stream` now actually stops work when the client disconnects: the abort signal reaches the in-flight model request of the router, the title call and the tool loop, and no further model or tool calls start. Tool and sub-agent calls already running finish. A mapped workflow checks the signal only between its tasks and blocks; a model call inside a workflow task is not interrupted. The workflow template run stream stops the same way, because it stores nothing. The SSE endpoints that store results (user workflow execution, document slot fill, document advice) do not stop: when the client disconnects they keep running to completion and store their results; nothing more is sent to the closed connection. This is the `streamEventsToSSE` option `stopOnDisconnect` (default `false`), which only `/query/stream` and the template run set to `true`.
- Behaviour fix: thinking messages are now stored for every turn of `/query/stream`, not only the first turn of a new thread. `streamEventsToSSE` takes an optional `threadId` for a stream whose thread is already known; a `thread_id` event still replaces it.

## Logging System

The library uses Winston for structured logging with service-specific loggers:

```typescript
import { loggers } from '@ainetwork/adk/utils/logger';

// Predefined service-specific loggers
loggers.agent.info('AINAgent started');
loggers.mcp.debug('Connected to MCP server');
loggers.a2a.warn('A2A connection timeout');
loggers.model.error('Model API error');

// Or create your own (the argument is the service name shown in each log line)
// import { getLogger } from '@ainetwork/adk/utils/logger';
// const myLogger = getLogger('MyService');
```

### Available Loggers
- `agent`: Main agent operations (AINAgent)
- `intent`: Non-streaming query processing and intent analysis (Intent)
- `intentStream`: Streaming query processing (IntentStream)
- `mcp`: MCP server connections and tool execution (MCPModule)
- `a2a`: Agent-to-agent communication (A2AModule)
- `model`: AI model interactions (Model)
- `server`: A2A server operations (A2AServer)
- `fol`: First-order-logic operations (FOL)
- `http`: HTTP request handling (HTTP)

### Log Levels
- `error`: Error conditions
- `warn`: Warning conditions  
- `info`: Informational messages (default)
- `debug`: Debug-level messages

## API Endpoints

### Standard Endpoints
- `GET /` - Welcome message and health check
- `POST /query` - Process queries (non-streaming)
  - Request: `{ message: string, threadId?: string, type?: string, workflowId?: string, title?: string, displayMessage?: string }`
  - Response: `{ content: string, threadId: string }`
- `POST /intent/trigger` - Run the intent router only (no thread or message is stored)
  - Request: `{ query: string, threadId: string }`
  - Response: `{ intents: [...] }`
- `POST /query/stream` - Process queries with streaming (SSE)
  - Request: `{ message: string, threadId?: string, type?: string, workflowId?: string, title?: string, displayMessage?: string }`
  - Response: Server-Sent Events stream with event types:
    - `text_chunk`: Incremental text response
    - `task_output`: Workflow task output chunk
    - `task_result`: Workflow task completion status
    - `thread_id`: Thread metadata
    - `document_id`: Document/slot reference (`{ documentId, slotId }`) for slot-fill streams
    - `thinking_process`: Thinking/reasoning steps
    - `collection_name`: Collection metadata emitted by integrations
    - `error`: Error message

### Agent Management
- `GET /api/threads` - List user threads (userId from auth)
- `GET /api/threads/:id` - Get thread details
- `POST /api/threads/pin/:id` - Update thread pin state
- `POST /api/threads/delete/:id` - Delete thread
- `GET /api/model` - Get model list
- `GET /api/agent/a2a` - Get A2A connectors
- `GET /api/intent` - List all intents
- `POST /api/intent/save` - Save intent
- `POST /api/intent/delete/:id` - Delete intent
- `GET /api/workflow-template` - List all workflow templates
- `GET /api/workflow-template/:id` - Get workflow template details
- `POST /api/workflow-template` - Create workflow template
- `POST /api/workflow-template/update/:id` - Update workflow template
- `POST /api/workflow-template/delete/:id` - Delete workflow template
- `POST /api/workflow-template/:id/run/stream` - Run a workflow template with streaming (SSE); persists nothing — no thread, no document
  - Body: `{ executionVariables?: Record<string, string> }`
- `GET /api/user-workflow` - List user workflows
- `GET /api/user-workflow/:id` - Get user workflow details
- `POST /api/user-workflow` - Create user workflow
- `POST /api/user-workflow/:id/execute` - Execute user workflow (non-streaming)
- `POST /api/user-workflow/:id/execute/stream` - Execute user workflow with streaming (SSE)
- `POST /api/user-workflow/update/:id` - Update user workflow
- `POST /api/user-workflow/delete/:id` - Delete user workflow

### Document Endpoints (when the memory module provides `IDocumentMemory`)
- `GET /api/document` - List documents (filterable by `workflowId`, `threadId`, `source`, and subset-match `labels[...]`)
- `GET /api/document/:id` - Get document details
- `POST /api/document` - Create a document (`source: MANUAL`)
- `POST /api/document/:id/slots/:slotId/fill` - Fill a slot via its bound workflow/query (non-streaming)
- `POST /api/document/:id/slots/:slotId/fill/stream` - Fill a slot with streaming (SSE)
  - Body: `{ workflowId?: string, executionVariables?: Record<string, string> }`
- `POST /api/document/:id/advice/stream` - Generate AI advice with streaming (SSE)
  - Body: `{ advicePrompt?: string }` (optional per-call prompt override)
- `POST /api/document/update/:id` - Update document (`title`/`content`/`slots`/`labels`; marks `editedManually`)
- `POST /api/document/delete/:id` - Delete document

### A2A Server Endpoints (when `manifest.url` is configured; `/a2a` also needs an `A2AModule` that opens it)
- `GET /.well-known/agent.json` - Agent discovery endpoint (A2A ~v0.2.0)
- `GET /.well-known/agent-card.json` - Agent discovery endpoint (A2A v0.3.0~)
  - Returns `AgentCard` with capabilities and supported modes
- `POST /a2a` - A2A communication endpoint
  - Uses the `@a2a-js/sdk` JSON-RPC transport
  - Supports JSON-RPC responses and SDK-managed SSE streaming responses
  - A2A `contextId` is treated as the AIN-ADK thread ID
  - **Security:** `/a2a` is never behind the auth (or authz) middleware. It is mounted only when the `A2AModule`'s `auth` option opens it (see "Configuring A2A"). With `{ auth: "wallet" }` the calling agent is authenticated by a signed token and owns the threads and tasks it uses (the thread id is still the request's `contextId`, scoped to that owner). With `{ auth: "none" }` the user id is taken from the message's `metadata.agentId` as sent, so a caller can continue any thread of any user id it names: expose it only to trusted peer agents on a private network, behind an authenticating gateway, or equivalent.

## Build System

The project supports dual build output:

- **ESM** (`dist/esm/`): ES Module format with `{"type": "module"}`
- **CJS** (`dist/cjs/`): CommonJS format with `{"type": "commonjs"}`

## Error Handling

The library includes comprehensive error handling:
- Global error middleware for uncaught errors
- Custom `AinHttpError` class for HTTP-specific errors
- Service-specific error logging with structured context
- Graceful handling of:
  - MCP server connection failures
  - A2A agent communication errors  
  - Model API failures (rate limits, timeouts)
  - Tool execution errors
  - Invalid requests
  - Streaming errors with proper cleanup

All errors are logged with appropriate context for debugging.

## Authentication

The library requires an authentication module:

```typescript
import { AuthModule } from '@ainetwork/adk/modules';
import type { AuthResponse } from '@ainetwork/adk/types/auth';

class MyAuth extends AuthModule {
  async authenticate(req: Request, res: Response): Promise<AuthResponse> {
    // Implement your auth logic
    return { isAuthenticated: true, userId: 'user-123' };
  }
}

const agent = new AINAgent(manifest, {
  authModule: new MyAuth(),
  modelModule,
  memoryModule,
});
```

## Contributing

1. Follow the established code conventions (tabs, double quotes)
2. Use TypeScript strict mode
3. Add appropriate service-specific logging
4. Run `pnpm lint:write` and `pnpm test` before submitting
5. Maintain the modular architecture
6. Update JSDoc comments when changing function signatures
7. Add streaming support when implementing new query handlers

## License

MIT
