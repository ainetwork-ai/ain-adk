# ADK Multi-Modal / Artifact Support Plan

## Overview

This document captures the recommended direction for evolving AIN-ADK from a text-only chat model into a multi-modal, artifact-aware architecture.

Primary goals:

- Support chat inputs beyond plain text
- Allow uploaded files to participate in thread/message context
- Allow agent responses to include downloadable artifacts
- Clean up core types so future modalities can be added without more structural rewrites
- Keep storage responsibilities separated between conversation memory and artifact binaries

## Progress Snapshot

Last updated: `2026-10-19`

Completed groundwork so far:

- added `ArtifactObject`, `ArtifactRef`, and related artifact type scaffolding
- added `IArtifactStore` abstraction and `ArtifactModule`
- wired optional `artifactModule` into the SDK module registry and `AINAgent`
- exported artifact module types from the public module surface
- added structured query input types for multipart request normalization
- added initial query input validation and normalization utilities
- added legacy `message: string` to structured-input adapter logic at the query controller boundary
- added structured error code support for request validation failures
- updated README to mention the optional artifact layer
- added initial tests for artifact module wiring
- added tests for query input normalization and controller-level query input adaptation
- moved repository tests into the top-level `tests/` directory so they are not emitted in build artifacts
- updated Jest and TypeScript config so test files and Jest globals are recognized correctly
- introduced canonical multipart message part types alongside legacy message compatibility
- added shared message normalization and intent-serialization utilities
- updated new thread message writes to use canonical multipart messages
- updated intent-trigger history serialization to use shared canonical helpers
- added tests for legacy-to-canonical message normalization and multipart serialization
- updated non-stream `/query` responses to include a canonical `message` payload alongside compatibility `content`
- updated query/fulfillment service boundaries to return the final canonical model message
- added text-content extraction helpers so compatibility response text can be derived from canonical message parts
- updated controller tests and README examples for the structured `/query` response shape
- added canonical streaming message events: `message_start`, `part_delta`, and `message_complete`
- kept `text_chunk` during the transition as a compatibility stream event for existing consumers
- updated A2A consumption to fall back to canonical `message_complete` when compatibility text chunks are absent
- added tests covering canonical stream event emission and A2A compatibility fallback
- extended fulfillment results with canonical `responseMessage` payloads while preserving compatibility text
- updated aggregation prompt construction to use shared canonical message serialization
- updated multi-intent intermediate fulfillment context to reuse canonical model messages
- added tests covering canonical fulfillment results, aggregation serialization, and stream compatibility
- added canonical tool/thought message part creation helpers
- updated fulfillment tool execution to emit `tool_start` and `tool_output` stream events
- kept provider-facing tool result fallback through existing `appendMessages(..., toolResult)` behavior
- added MCP and A2A tool execution tests covering canonical tool events and compatibility behavior
- added an optional structured `input` bridge to `BaseModel.generateMessages`
- added model input message helpers for text and structured query input
- updated internal model calls to pass both compatibility `query` text and canonical `input` messages
- added tests covering structured model input propagation without changing provider-facing fallback behavior
- added an optional structured append bridge to `BaseModel.appendMessages`
- added a canonical `TOOL` message helper for tool-call/tool-result append payloads
- updated fulfillment tool result append calls to pass both compatibility text and canonical `TOOL` messages
- added MCP and A2A tests covering structured append payloads while preserving string fallback behavior
- added provider-facing model fallback serializers for multipart messages and threads
- updated structured query normalization to reuse shared model fallback serialization rules
- added tests covering artifact, data, tool, and thread fallback serialization
- added artifact metadata and download API skeletons
- added ownership checks for artifact metadata and download access
- added tests covering artifact service access control and download controller behavior
- added JSON/base64 artifact upload endpoint scaffolding
- added upload request validation for required fields and invalid base64 payloads
- added tests covering artifact upload service wiring and controller validation behavior
- added structured query artifact reference validation against the artifact store
- added ready-state and ownership checks for artifact-backed query input
- added tests covering query artifact metadata enrichment and not-ready validation failures
- added shared A2A multipart/artifact conversion utilities
- updated A2A inbound handling to convert multipart/file parts into structured query input
- updated A2A outbound handling to publish artifact references through A2A `artifact-update` events
- added `artifact_ready` stream events for A2A-delivered artifact references
- updated A2A tool consumption to handle direct `message` events as content, not only task bookkeeping
- aligned outbound A2A sender identity and role metadata with agent-facing protocol usage
- updated generated A2A agent cards to advertise streaming, structured modes, and a default query skill
- added focused tests covering A2A artifact reference flow, direct message-event handling, and agent card generation
- introduced explicit `QueryExecutionInput` and `WorkflowExecutionInput` boundary types
- kept workflow execution text-first while reserving optional structured `input` for future expansion
- updated workflow execution and query service boundaries to pass execution input objects instead of ad-hoc string pairs
- added focused tests covering workflow execution input resolution and future-friendly workflow query boundary shape
- added thread-level legacy message read adapters that expose canonical `schemaVersion: 2` message views
- normalized thread read and write boundaries in thread, query, and thread API services
- added focused tests covering legacy thread message reads, canonicalized writes, and query intent processing compatibility
- added `DocumentContentPart` so main's rich document messages map into the canonical part union
- added `LocalArtifactStore`, the first concrete `IArtifactStore` implementation (filesystem binary + JSON metadata sidecar, sha256 checksum, synchronous preview text for text-like mime types)
- exported `LocalArtifactStore` from the public module surface and added focused store tests
- added `DELETE /api/artifacts/:id` with ownership checks, completing the optional artifact CRUD surface
- re-synced this plan with the post-main-merge codebase: implemented part/event names, document modality, unified intent trigger service, current workflow structure, and settled Phase 0 decisions
- added upload limit validation via `ArtifactModuleOptions` (`maxSizeBytes` → `ARTIFACT_TOO_LARGE` 413, `allowedMimeTypes` with `type/*` wildcards → `ARTIFACT_TYPE_NOT_ALLOWED` 415); unlimited when unconfigured
- added thread-deletion artifact cleanup: optional `IArtifactStore.listByThread` (implemented by `LocalArtifactStore`), best-effort `ArtifactService.deleteThreadArtifacts` (never fails the thread deletion), wired into the thread delete API
- converted MCP tool binary outputs (image/audio/resource-blob blocks) into stored artifacts with `artifact_ready` events; `MCPModule.useTool` is now an AsyncGenerator symmetric with A2A, and base64 payloads never reach model context (omission notes when no store is configured)
- switched internal `text_chunk` consumers to canonical events: a2a fallback accumulation and workflow non-stream accumulators read `part_delta`, and workflow streams now emit `message_start`/`part_delta`/`message_complete` with the persisted message identity (see the text_chunk removal note in Stream Event Redesign)
- end-to-end verification (2026-08-24) found and fixed the last output-path break: tool-generated `artifact_ready` parts are now accumulated into `FinalStreamState` and persisted on the final response message (deduped by artifactId, intermediate-intent artifacts included), so thread reloads, non-stream `/query`, `message_complete`, and A2A `artifact-update` all carry tool-generated artifacts
- converted the remaining legacy-format write helpers (`utils/thread-messages`) to canonical `schemaVersion: 2` writes — workflow final messages, document reference messages, and `QueryService.addTextMessage` now write canonical parts, completing "new writes converge on canonical"
- added the artifact byte delivery loader (`resolveArtifactContent`) and provider adoption in azure (images) and gemini (images + PDF) for the current turn's input; withheld under PII filtering

Not completed yet:

- full multipart `MessageObject` migration across all runtime paths (inference is still normalized to text-first)
- removal of the compatibility `text_chunk` stream event (breaking; see the two-precondition note in the Stream Event Redesign section)
- multipart form-data upload middleware (deferred until base64 JSON upload becomes a real limit)
- preview extraction pipeline beyond `LocalArtifactStore`'s synchronous text preview (async PDF/document extraction)
- `S3ArtifactStore` / `AzureBlobArtifactStore` implementations
- native artifact input for history turns and tool results (current-turn input is done, see P1 step 2)
- deferred/background artifact cleanup jobs (synchronous thread-deletion cleanup is implemented; stores without `listByThread` and orphaned-artifact grace periods remain policy gaps — see Lifecycle and Cleanup)
- RAG / retrieval layer (future milestone — direction recorded in the RAG / Retrieval Layer section; depends on the async extraction pipeline and provider embedding support)

---

## Next Work Plan (post main 0.8.10 sync, 2026-10-19)

Sync note: `aa76298` integrated main up to `78a8552` (PR #152) as a
single-parent commit, so git still saw `730816a` as the merge base. An
ours-merge of `78a8552` now records that ancestry, and `0.8.10` was merged on
top (`fb62061`). Future main syncs are plain `git merge origin/main`.

What 0.8.7–0.8.10 added: template ad-hoc run (`POST
/api/workflow-template/:id/run/stream`, no thread/document), date-variable day
offsets, format-key token resolution, auto-refresh document advice
(`autoRefresh.advice`, `scheduledJobs`). None of it writes legacy-format
thread messages.

### P0 — correctness gaps (fix before any v1 release)

1. ✅ **Provider history is empty with canonical threads.** (done `9e82b6a`)
   `utils/message-content.ts` `messageToPromptText` reads only legacy
   `content.parts`; services pass `normalizeThreadObject(...)` threads
   (schemaVersion 2, top-level `parts`) to `generateMessages`, and
   ain-adk-providers (azure etc.) flattens history through
   `messageToPromptText` → every history turn becomes `""`.
   Fix in ADK: delegate canonical messages to
   `serializeMessageForModelFallback` (one serializer; pick one document
   label format — `[문서: …]` vs `[Document: …]`). Add a canonical-thread
   case to `tests/utils/message-content.test.ts`.
2. ✅ **Duplicate canonical stream on intent → workflow dispatch.** (done —
   `emitFinalResponseEvent` drops inner canonical events; un-mocked test in
   `tests/services/intent-workflow-dispatch.test.ts`)
   `renderStructuredDefinition` already emits `message_start`/`part_delta`
   (own messageId) plus `text_chunk`; `fulfill.service`
   `emitFinalResponseEvent` re-wraps every `text_chunk` under
   `finalMessageId` and also re-yields the inner canonical events → two
   messages with the same text on the wire. Rule: the outermost boundary owns
   message identity; drop inner `message_start`/`part_delta`/
   `message_complete` when re-wrapping. Dispatch tests mock the stream, so
   add one un-mocked test.
3. ✅ **Canonical streams that never complete.** (done — shared
   `completeCanonicalMessages` wrapper in `streamEventsToSSE`; workflow
   renderer now emits canonical events before `text_chunk`) Slot fill stream, template
   run stream, and workflow-backed advice emit `message_start`/`part_delta`
   but no `message_complete`; single-inference advice
   (`document-advice.service`) emits only `text_chunk` straight to SSE. This
   also falsifies the "text_chunk never reaches the wire from
   message-agnostic producers" note in Stream Event Redesign — advice does.
   Fix: one shared canonical wrapper for every SSE endpoint, then
   `text_chunk` removal really is just "stop forwarding".
4. ✅ **Workflow-generated tool artifacts are orphaned.** (done —
   user-workflow runs attach task artifacts to the persisted response
   message; intent-mapped workflows reuse the chat threadId so chat-thread
   deletion cleans them; slot fill / template run / advice pass
   `storeArtifacts: false` down to `MCPModule.useTool`, which emits the
   omission note instead of storing. Revisit with G3 if documents need
   binaries.) MCP binaries produced
   inside workflow tasks are stored with an ephemeral `threadId` and are
   never attached to the workflow message, document, or fragment; thread
   deletion can never clean them. Minimum fix: collect `artifact_ready` in
   `executeWorkflowStream` (persisted thread — attach to the final message
   like `fulfill` does). For document fill / template run / advice, either
   attach refs to the document (see G3) or skip storing and emit the
   omission note.

### Document feature vs multi-modal: can it generalize?

Facts: a `Document` is mutable, versioned, server-rendered markdown
(`content` + `{{slot:id}}` fragments + read-only `blocks`), shared by
role-label authz, with advice and scheduled auto-refresh. An artifact is an
immutable owner-only binary with preview text. The model only ever sees a
document as text (`renderDocument` → injected USER message, or
`{{document}}` variable, or advice `query`).

Verdict: **keep two stores, unify the reference/attach layer.** Merging
documents into the artifact store would lose versioning, slot fill, label
authz and advice; treating documents as text inside the model path is
already correct for markdown. What diverges today, and the proposed
generalization:

- **G1. `document` as a query input part.** Today documents come via the
  sibling `documentIds` field (persisted in `metadata.documentIds`) and a
  `kind:"document"` input part is rejected. Accept
  `{kind:"document", documentId}` in `input.parts`, persist it as a part on
  the USER message (like artifacts), keep `documentIds` as a legacy adapter
  that converts into parts, and have `collectAttachedDocumentIds` read parts
  as well as legacy metadata.
- **G2. One attachment-resolution step.** `resolveQueryInputArtifacts`
  (owner + ready checks) and `injectAttachedDocuments` (read-open, render,
  PII mask, advice, in-memory USER message) run separately. Fold them into
  one resolver keyed by part kind; access policy stays per kind
  (artifacts owner-only, documents via `PermissionResolver`). Note the
  document path currently has **no access check at all** — G2 is where to
  add the authz hook.
- **G3. Non-text inside documents — only when a real case appears.**
  Fragments are strings; blocks are tables/mermaid. If a workflow task
  yields an image (P0-4), add `artifacts?: ArtifactRef[]` on
  `DocumentFragment` and reference them from markdown; document deletion
  then cleans them like thread deletion. No other change until needed.
- **G4. Document → artifact export (deferred).** PDF/DOCX download of a
  document is "generate an artifact from a document", not storage
  unification.
- **G5. A2A.** Peers only get `[Document: …]` labels. Inline the rendered
  body as a text part when the caller is authorized — deferred until a peer
  needs it.
- **G6. Lifecycle (decision, no code).** Documents intentionally outlive
  their source thread; thread deletion does not delete them. Dangling
  document parts already render as "문서를 찾을 수 없음".
- RAG: unchanged — document bodies and artifact extracts feed one index.

Not touched (main's concern): `DocumentSlotBindingType.QUERY` /
`DocumentSource.QUERY` exist but are never produced or consumed.

### Multi-modal gap analysis (2026-10-19, after P0)

With P0 done, artifacts are stored, referenced, streamed, persisted and
exchanged — but the model still cannot *understand* them. Gaps by layer:

1. **Input understanding (biggest gap).** The model sees an artifact only as
   a label or `previewText`, and `LocalArtifactStore` builds previews for
   text-like MIME types only, so images/PDF/DOCX/XLSX are effectively
   opaque. Two complementary fixes:
   - (a) extraction pipeline: async PDF/Office text extraction into
     `previewText` (`processing → ready`); works for every provider and
     feeds RAG
   - (b) native input: `resolveArtifactContent` loader (design settled in
     Artifact Byte Delivery to Providers) + azure/gemini mapping `input`
     artifact parts to image/file blocks; the only way to read images/charts
2. **History replay.** Native input covers the current turn only; providers
   flatten history to text, so "the image from before" is lost. Needs a
   replay policy (e.g. last N artifacts) under a byte budget.
3. **Tool-result vision.** MCP images (screenshots, charts) are stored but
   the model only gets the reference; the tool-result append path needs the
   same loader.
4. **Generated outputs.** Only MCP tools create artifacts today. Image
   generation, code-execution files and document export (G4) should share
   one server-side "create artifact" path.
5. **Binaries inside documents (G3).** P0-4 drops binaries for slot fill /
   template run / advice; add `DocumentFragment.artifacts` (+ cleanup on
   document deletion) once a dashboard needs chart images.
6. **A2A file exchange is effectively broken.** Outbound `file.uri` is the
   relative, auth-gated `/api/artifacts/:id/download` (`utils/a2a.ts`
   `createA2AFilePart`), which peers cannot fetch. Needs absolute
   short-lived signed URLs or inline bytes for small files; inbound peer
   files are never imported into our store either.
7. **PII / authz.** PII filtering covers the query text only; artifact
   previews and future extracted text must pass through it. The document
   attach path has no access check (G2).
8. **Storage & governance.** S3/AzureBlob stores, per-user quotas, orphan
   cleanup jobs, malware-scan hook (extractors parse untrusted files).
9. **Cost & limits.** Per-request byte/token budgets with preview
   fallback; per-provider supported MIME types and size limits.
10. **Client.** Enterprise app: upload UI, `artifact_ready` rendering,
    artifacts on messages, migration to canonical events (unblocks
    `text_chunk` removal).
    Partial: comcom chat attachment UI (upload chips, attached artifacts on
    user messages) is done; `artifact_ready` rendering and the canonical
    event migration remain.
11. **Real E2E.** All tests are mocked; at least one real-model check of
    "upload image → ask → reference again next turn".

### P1 — make the model understand artifacts (in order)

1. ✅ security first: document-attach authz (G2) + PII filtering of
   artifact previews (gap 7). Done:
   - attachments follow the `GET /api/document/:id` rule (owner, or the authz
     grant for that route via `res.locals.authzCanAccess`); default owner-only;
     denied renders as not found. Deployments whose resolver opens reads
     (authz-mongodb) behave as before.
   - MASK mode now masks the structured input per part (text, artifact
     `previewText`, data → masked text) before it is persisted or sent to the
     model — v1 had regressed to persisting the raw input, which later turns
     replayed as history. REJECT already covered previews (the checked query
     includes the store-resolved `previewText`).
   - decided (2026-10-21): native image/file bytes cannot be text-masked, so
     any PII mode other than DISABLED withholds the loader and the model sees
     only the filtered text fallback. A vision PII check can lift this later.
     Extracted text (step 3) must go through `previewText` so the same
     masking applies.
2. ✅ native input (gap 1b). Done:
   - ADK: `ArtifactContentResolver` / `resolveArtifactContent` on
     `ModelGenerateMessagesParams`, built per request by
     `ArtifactService.createArtifactContentResolver(userId)` (owner + ready
     checks per load) in `QueryController`; `generateMessages` may return a
     Promise and every caller awaits it
   - single- and multi-intent fulfillment pass it on; multi-intent subqueries
     carry the attached artifact parts. Workflow, A2A, and history turns do
     not (A2A → step 5, history/tool results → step 4)
   - providers: azure maps png/jpeg/webp/gif to `image_url`; gemini also
     maps `application/pdf` to `inlineData`; raw-byte budget per request
     15MB (azure) / 14MB (gemini), artifacts without `size` skipped, load
     failures fall back to text; `nativeInput: false` opts a provider out
     (needed for deployments without vision input — an API rejection of
     native content still fails the query, no text-only retry yet)
3. PDF/Office text extraction, async, PII-filtered (gap 1a). Partial:
   xlsx/docx synchronous extraction at upload is done (feeds `previewText`,
   so PII filtering applies); PDF and async extraction remain
4. history replay + tool-result vision policy with byte budgets (gaps 2, 3, 9)
5. A2A signed URLs / inline small files, inbound import (gap 6)
6. un-mocked end-to-end tests: intent→workflow, slot fill stream, template
   run, plus one real-model multimodal check (gap 11)
- `text_chunk` removal once the enterprise app migrates (gap 10)

### P2 — later

- `S3ArtifactStore` / `AzureBlobArtifactStore`, quotas, background/orphan
  cleanup, malware-scan hook (gap 8)
- generated outputs: image generation, document export G4 (gap 4)
- G3 binaries inside documents (gap 5), when a real case appears
- RAG / retrieval layer (builds on 1a)
- G5

---

## Current State Summary

The current implementation is still text-first in important inference paths, but it is no longer purely text-only.

### Text-only assumptions in the current code

- `/query` and `/query/stream` now accept legacy `message` and structured `input.parts`, but inference still normalizes both into a text-first runtime path
- non-stream `/query` now returns a canonical `message` object plus compatibility `content`
- `/query/stream` now emits canonical message lifecycle events, but still duplicates text through compatibility `text_chunk`
- `QueryService` still processes `query: string` for inference, even though it can now receive structured input for persistence
- some runtime paths still assume `query: string`, but new message writes now converge on canonical `parts[]` messages
- thread history is still flattened into strings for intent triggering, but now through a shared multipart-aware serializer
- legacy thread records can still be read from memory providers, but SDK/API read boundaries now normalize messages to canonical `schemaVersion: 2`
- stream output still keeps `text_chunk` as a compatibility-first event, even though canonical message events and `artifact_ready` now exist
- A2A paths now accept multipart inputs and exchange artifact references, but still avoid raw binary forwarding
- workflow authoring and APIs remain text-only, but execution boundaries now use explicit input types that can absorb future structured input
- server middleware only handles JSON and URL-encoded input, not multipart uploads

### Important impacted files

- [src/controllers/query.controller.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/controllers/query.controller.ts)
- [src/controllers/api/threads.api.controller.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/controllers/api/threads.api.controller.ts)
- [src/services/thread.service.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/services/thread.service.ts)
- [src/services/query.service.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/services/query.service.ts)
- [src/types/memory.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/types/memory.ts)
- [src/types/stream.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/types/stream.ts)
- [src/modules/models/base.model.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/modules/models/base.model.ts)
- [src/services/intents/trigger.service.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/services/intents/trigger.service.ts)
- [src/services/intents/fulfill.service.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/services/intents/fulfill.service.ts)
- [src/services/a2a.service.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/services/a2a.service.ts)
- [src/modules/a2a/a2a.module.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/modules/a2a/a2a.module.ts)
- [src/services/workflow-variable-resolver.service.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/services/workflow-variable-resolver.service.ts)
- [src/services/workflow-execution.service.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/services/workflow-execution.service.ts)
- [src/types/message-input.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/types/message-input.ts)
- [src/index.ts](/Users/shyun/comcom/ain-agent/ain-adk/src/index.ts)

---

## Design Principles

- Treat text as one modality among many, not as the core special case
- Represent every message as multipart content
- Store artifact metadata in thread/message history, not raw binaries
- Keep artifact binary storage separate from memory storage
- Make storage pluggable because this is an SDK, not a fixed application
- Use adapters during migration, but move internal core types to the new model early
- Keep authorization and lifecycle rules explicit, because files introduce new security and retention concerns
- Prefer explicit request/response validation over unchecked type assertions
- Keep public SDK composition and documentation aligned with actual runtime behavior

---

## Target Architecture

## 1. Message and Thread Model

Move from:

```ts
content: {
  type: string
  parts: any[]
}
```

To a multipart-first model. The implemented union in `src/types/memory.ts`
(`MessageContentPart`) is:

```ts
type MessageContentPart =
  | { kind: "text"; text: string }
  | {
      kind: "artifact"; // implemented name for the planned "file" kind
      artifactId: string;
      name?: string;
      mimeType?: string;
      size?: number;
      downloadUrl?: string;
      previewText?: string;
    }
  | { kind: "data"; mimeType: string; data: unknown }
  | { kind: "tool-call"; toolCallId: string; toolName: string; args: unknown }
  | { kind: "tool-result"; toolCallId: string; toolName: string; result: unknown }
  | { kind: "thought"; title: string; description?: string }
  | { kind: "document"; documentId: string; title?: string };

type MessageObject = {
  messageId: string;
  role: "USER" | "SYSTEM" | "MODEL" | "TOOL";
  parts: MessageContentPart[];
  timestamp: number;
  metadata?: Record<string, unknown>;
};
```

Document modality note (merged from main's document system):

- documents are a separate modality from artifacts: a `document` part references
  the document store (`IDocumentMemory`, `/api/document`), while an `artifact`
  part references the binary artifact store (`ArtifactModule`)
- document parts store only `documentId` + a label hint; clients resolve the
  latest document content on render, so message history never embeds bodies
- query input can carry `documentIds`, which are injected into fulfillment
  context in-memory (never persisted into the thread) via `injectAttachedDocuments`

Recommended changes:

- Replace `content` wrapper with `parts[]` directly on `MessageObject`
- Add `TOOL` role if tool-originated messages should be explicit
- Preserve `ThreadObject` shape, but modernize its message structure
- Allow thread-level metadata for multimodal and indexing hints
- Introduce a message schema versioning strategy so old and new records can coexist during migration

Suggested versioning direction:

```ts
type MessageObject = {
  messageId: string;
  schemaVersion: 2;
  role: "USER" | "SYSTEM" | "MODEL" | "TOOL";
  parts: ContentPart[];
  timestamp: number;
  metadata?: Record<string, unknown>;
};
```

Migration note:

- old records may be read through an adapter
- new writes should converge on a single canonical schema as early as possible

Completed groundwork in this phase:

- added canonical multipart `MessageContentPart` types
- preserved backward-compatible legacy message reads via a union `MessageObject`
- added shared helpers for:
  - canonical message creation
  - legacy-to-canonical normalization
  - thread/message serialization for intent prompts
- updated current `QueryService`, `QueryController`, and fulfillment flows to write new text messages in canonical form
- replaced direct `content.parts.join(" ")` logic in trigger services with shared serialization utilities

## 2. Artifact Model

Artifacts should be first-class objects, but separate from thread memory.

Suggested types:

```ts
type ArtifactObject = {
  artifactId: string;
  userId?: string;
  threadId?: string;
  messageId?: string;
  status: "uploaded" | "processing" | "ready" | "failed";
  name: string;
  mimeType: string;
  size: number;
  checksum?: string;
  storageKey: string;
  previewText?: string;
  previewStatus?: "pending" | "ready" | "failed";
  metadata?: Record<string, unknown>;
  createdAt: number;
};
```

Message parts should reference artifacts through `artifactId` plus metadata useful to the client and model.

Recommended modeling note:

- keep `ArtifactObject` as the canonical artifact record
- store only a compact `ArtifactRef` in message parts
- avoid embedding full artifact records directly in every message to reduce duplication and drift

## 3. Storage Split

Do not store artifact binaries inside the memory layer.

Recommended split:

- `MemoryModule`
  - threads
  - messages
  - intents
  - workflows
  - artifact references and metadata linkage
- `ArtifactStore` or `ArtifactModule`
  - binary file storage
  - download/open access
  - generated preview text
  - content hashing
  - store-specific lifecycle concerns

Minimal artifact store interface:

```ts
interface IArtifactStore {
  put(input: ArtifactPutInput): Promise<ArtifactObject>;
  get(artifactId: string): Promise<ArtifactObject | undefined>;
  delete(artifactId: string): Promise<void>;
  openDownload(artifactId: string): Promise<ArtifactDownloadResult>;
}
```

MVP note:

- Start with one pluggable store implementation at a time
- Do not build multi-store routing in the first pass

### Storage Optionality

Artifact storage should be optional at the SDK level.

Recommended behavior:

- If artifact storage is configured:
  - enable uploaded file handling
  - enable downloadable artifact outputs
  - enable persistent artifact references in threads
- If artifact storage is not configured:
  - allow only inline-safe content such as text and small structured `data` parts
  - disable file upload and downloadable artifact generation
  - return a clear error when a file-based artifact flow is requested

This gives the SDK a graceful degraded mode instead of forcing every deployment to provision object storage from day one.

### Storage Provider Mapping

The storage abstraction should support multiple backend implementations.

Likely implementations:

- `LocalArtifactStore`
  - useful for local development and simple deployments
- `S3ArtifactStore`
  - for AWS and S3-compatible object storage
- `AzureBlobArtifactStore`
  - Azure equivalent for object storage use cases

Azure mapping notes:

- the S3-like service on Azure is typically `Azure Blob Storage`
- `bucket`-style concepts map to `storage account + blob container`
- presigned URL behavior maps to `SAS URL`

This means the artifact-store abstraction should avoid S3-specific assumptions in naming or URL generation behavior.

### Module Integration in AIN-ADK

The current SDK is module-driven, so the plan should explicitly include artifact wiring at the same layer as existing modules.

Recommended direction:

- introduce an optional `ArtifactModule`
- expose it from `src/modules/index.ts`
- add it to `AgentModules` in `src/config/modules.ts`
- register it through `setModules(...)`
- inject it into services through the container
- add artifact routes/controllers/services alongside existing API modules

This matters because the work is not only a type redesign. It also changes the public SDK composition surface used when creating `AINAgent`.

### Public Export Surface

This change will also affect package exports and developer ergonomics.

Recommended additions:

- export artifact-related modules and types from the public SDK surface
- document the new constructor/module composition pattern
- include migration examples for text-only users upgrading to multimodal-ready agent setup

---

## API Direction

## 1. Query Input

Move from string-only input:

```json
{
  "message": "hello"
}
```

Toward multipart input:

```json
{
  "input": {
    "parts": [
      { "kind": "text", "text": "Summarize this file" },
      {
        "kind": "file",
        "artifactId": "art_123",
        "name": "report.pdf",
        "mimeType": "application/pdf",
        "size": 102400
      }
    ]
  }
}
```

Migration recommendation:

- Temporarily keep legacy `message: string`
- Convert legacy input into `parts: [{ kind: "text", text: message }]`

### Request Validation

The current codebase relies heavily on unchecked request casting. This plan should include a validation layer.

Recommended direction:

- validate query input shape before controller-to-service handoff
- validate message parts by kind
- validate artifact references before inference
- validate upload metadata such as mime type and size

This becomes especially important once multipart and artifact-bearing requests are accepted.

## 2. Query Output

Move away from returning only:

```json
{
  "content": "...",
  "threadId": "..."
}
```

Toward returning structured output:

```json
{
  "threadId": "...",
  "message": {
    "messageId": "...",
    "role": "MODEL",
    "parts": [
      { "kind": "text", "text": "Done" },
      {
        "kind": "file",
        "artifactId": "art_456",
        "name": "summary.csv",
        "mimeType": "text/csv",
        "size": 2048,
        "downloadUrl": "/api/artifacts/art_456/download"
      }
    ]
  }
}
```

## 3. Artifact APIs

Recommended new endpoints (all implemented):

- `POST /api/artifacts` (JSON/base64 upload)
- `GET /api/artifacts/:id`
- `GET /api/artifacts/:id/download`
- `DELETE /api/artifacts/:id`

Upload handling note:

- Introduce multipart parsing only where needed
- Prefer separating file upload from `/query` itself
- Let `/query` reference uploaded artifacts by ID

### Authentication and Download Strategy

Artifact download behavior should be explicit in the plan.

Recommended options:

- authenticated proxy download through ADK routes
- signed URL generation by the artifact store

Decided and implemented: authenticated proxy downloads through
`GET /api/artifacts/:id/download` with ownership checks. Stores such as S3 or
Azure Blob may still return signed URLs where appropriate in the future.

The selected strategy should be consistent with the existing auth middleware and user ownership checks.

### Error Contract

Because artifact flows introduce more failure modes, error responses should become more structured.

Implemented:

- a simple `message` field is preserved for compatibility
- stable error codes are in place:
  - `ARTIFACT_STORE_NOT_CONFIGURED`
  - `ARTIFACT_NOT_FOUND`
  - `ARTIFACT_ACCESS_DENIED`
  - `ARTIFACT_NOT_READY`
  - `ARTIFACT_TOO_LARGE`
  - `ARTIFACT_TYPE_NOT_ALLOWED`
  - `INVALID_ARTIFACT_UPLOAD`
- upload, download, and query validation errors are distinguishable

---

## Stream Event Redesign

The canonical event vocabulary is now implemented in `src/types/stream.ts`.

Implemented event set:

- `thread_id`
- `message_start`
- `part_delta`
- `artifact_ready`
- `tool_start` / `tool_output` (implemented names for the planned `tool_call` / `tool_result`)
- `thinking_process`
- `message_complete`
- `error`
- `text_chunk` (compatibility-only; to be removed once consumers migrate)

`text_chunk` removal note (found 2026-08-20, internal switch done 2026-08-21):
internal `text_chunk` usage splits into two roles.

Converted — consumers of canonical-bearing streams now read `part_delta` /
`message_complete` instead of `text_chunk`:

- `a2a.service` fallback text accumulation
- `workflow-execution.service` non-stream accumulators (`executeWorkflow`,
  `fillDocumentSlot`)
- workflow streams now emit canonical `message_start` / `part_delta` /
  `message_complete` (shared renderer wrapper mirroring the fulfill adapter),
  so external workflow-stream consumers finally have a canonical migration path

Remaining by design — `text_chunk` as the *internal delta primitive* between
message-agnostic producers (tool-calling, workflow-response-composer,
document-advice, aggregate) and their canonical wrappers/conversion boundaries
(`fulfill.service` final-stream adapter, `workflow-task-runner` → `task_output`,
`workflow-execution` response wrapper). These links never need to reach the
wire, so they do not block external removal.

Every SSE endpoint goes through `streamEventsToSSE`, which wraps the stream
in `completeCanonicalMessages` (`utils/sse-stream.ts`): a bare `text_chunk`
opens a canonical message, and a message left open at stream end gets its
`message_complete`. Producers that already own a complete lifecycle
(`/query/stream`, user-workflow execute) pass through untouched. Producers
emit canonical events before the compatibility `text_chunk`.

Removal precondition left: external consumers (enterprise app, A2A peers)
migrate to canonical events. After that, removal = drop `text_chunk` inside
`completeCanonicalMessages` (SSE) and stop forwarding it at the A2A
boundary — no internal consumer depends on it anymore.

Additional events that exist outside this plan's original scope (workflow and
document features merged from main):

- `document_id`
- `task_output` / `task_result` (workflow task progress)
- `intent_process`
- `collection_name`

This keeps streaming extensible for both text and downloadable outputs.

Additional recommendation:

- include artifact status transitions in either stream events or artifact metadata polling
- support delayed readiness for files that require preview extraction or post-processing

---

## Model Layer Redesign

The model abstraction is currently string-first.

Current pressure points:

- `generateMessages({ query: string, thread })`
- `appendMessages(messages, message: string)`

Recommended direction:

```ts
abstract generateMessages(params: {
  input: MessageObject;
  thread?: ThreadObject;
  systemPrompt?: string;
}): MessageType[];

abstract appendMessages(messages: MessageType[], message: MessageObject): void;
```

Provider behavior guidance:

- If a provider supports file/image/data natively, map parts directly
- If not, degrade unsupported parts into text summaries or `previewText`
- Keep provider-specific conversion logic inside model implementations, not in services

### Artifact Byte Delivery to Providers

Status: implemented (2026-10-21) for the current turn's input — see P1 step 2.
History replay and tool-result loading remain (P1 step 4).

Problem: `ArtifactContentPart` is reference-only (id, name, mimeType, size,
downloadUrl, previewText). A provider that supports native vision/file input
has no way to obtain the actual bytes, so even canonical-input adopters can
only reason over preview text and metadata labels.

Decision: **lazy loader callback on the model-call params.**

- add an optional `resolveArtifactContent?: (artifactId: string) =>
  Promise<ArtifactDownloadResult>` to `ModelGenerateMessagesParams` (and the
  structured append bridge if tool results need it)
- services construct the loader from `ArtifactService`, bound to the
  requesting user, so the existing ownership and ready-state checks apply to
  every load
- providers that support native modalities iterate the input's artifact parts
  and decide per part — by mimeType and size — whether to load bytes and map
  them to provider-native content blocks; anything they skip falls back to the
  existing previewText/metadata serialization
- `ArtifactContentPart` stays reference-only: bytes never enter canonical
  messages, thread persistence, or logs

Rejected alternatives:

- inlining bytes into message parts — risks persisting binaries into thread
  memory and bloats every message copy
- provider self-fetch via `downloadUrl` — the URL is an authenticated proxy
  route relative to this server; in-process HTTP loopback plus auth headers is
  the wrong shape
- injecting `IArtifactStore` into provider implementations — couples providers
  to storage and bypasses ownership checks

Operational guardrails:

- providers should enforce their own per-part and per-request byte budgets;
  the SDK may later add a global `maxInlineBytes` option if needed
- loaded bytes must never be logged or attached to persisted messages
- loader failures degrade to the fallback serialization, never fail the query

This is one of the highest-impact breaking changes in the plan.

Migration note:

- the provider interface change should be coordinated with upgrade notes and examples
- existing provider implementations will need a clear fallback path for unsupported parts

---

## Intent / Aggregation / Context Serialization

Current trigger and aggregation logic stringifies message history too aggressively.

Recommended change:

- Introduce a shared serializer for model context generation
- Text parts are included as-is
- File parts use `previewText` when available
- If no preview exists, serialize metadata such as filename, mime type, and size
- Data parts can be summarized or truncated depending on size

Suggested shared utility responsibilities:

- `serializeMessageForIntent`
- `serializeThreadForIntent`
- `serializePartForModelFallback`

This utility should be used by:

- single intent triggering
- multi intent triggering
- fulfill flow
- aggregate flow
- optional PII filtering layers

Additional recommendation:

- preview extraction should be a distinct step from serialization
- serializers should consume normalized artifact metadata and preview text, not raw binary content

### Workflow Compatibility Stance

Workflow support should remain text-first for now, but the design should not block a future multimodal workflow model.

Note: the workflow system has since evolved (merged from main) into
`WorkflowTemplate` / `UserWorkflow` with structured `definition` blocks
(tasks → heading/text/graph/table), cron scheduling, and dedicated
`/api/workflow-template` / `/api/user-workflow` / `/api/schedule-runs` routes.
The text-first stance below still applies to workflow *content* (prompts and
variable substitution), independent of that structural evolution.

Short-term recommendation:

- keep workflow execution input as text-only
- keep workflow content and variable resolution centered on string substitution
- avoid expanding workflow APIs to multipart in the first milestone

Long-term design guidance:

- keep workflow execution service boundaries flexible enough to accept a future `MessageInput`
- avoid hardcoding string-only assumptions deeper than necessary
- document that workflow content may eventually evolve from `content: string` toward a structured input model

This keeps current scope under control while avoiding a dead-end design.

---

## Fulfillment and Tooling Changes

Tool and fulfillment flows should stop collapsing everything into plain text.

Required changes:

- Save model outputs as structured `parts[]`
- Let tool execution produce `tool-call` and `tool-result` parts where appropriate
- If a tool generates a file, save it as an artifact and emit a file part
- Preserve `thinking_process` separately from user-visible content

This affects:

- intent fulfillment
- aggregation of multi-step responses
- thread persistence of intermediate tool-generated content

Recommended follow-up:

- define whether generated artifacts are always attached to a model message or may also be attached to tool-originated messages
- define whether tool results should be normalized before persistence to avoid provider-specific payload leakage

---

## A2A Changes

The A2A path is now multipart-aware for file references, but it still intentionally avoids raw binary forwarding.

Current direction:

- agent card now advertises streaming and structured modes, with file mode enabled when artifact storage is configured
- inbound A2A messages now parse multipart content into structured query input
- outbound A2A responses now allow artifact references through `artifact-update` and multipart completion payloads
- prefer artifact reference or downloadable URL exchange over raw binary transport

Important note:

- A2A binary transport can be more complex and less portable
- artifact reference exchange is the safer default for interoperability

Additional recommendation:

- define a canonical A2A-safe artifact reference payload shape early
- avoid depending on provider-local download URLs when cross-agent access control would break portability

Completed groundwork in this area:

- added shared A2A-safe multipart/artifact conversion helpers
- updated `A2AService` to accept multipart/file input and publish artifact reference updates
- updated `A2AModule` to consume direct `message` events and `artifact-update` events as streamed content
- aligned outbound sender role/metadata and generated agent-card capability declarations with the current A2A surface

---

## Artifact Processing Pipeline

The plan should explicitly include what happens between upload and usable model context.

Recommended pipeline:

1. upload artifact binary
2. create canonical `ArtifactObject`
3. persist message part with `ArtifactRef`
4. optionally extract preview text or metadata
5. mark artifact as `ready` or `failed`
6. make preview data available to serializers and model adapters

Notes:

- preview extraction may be synchronous for small text files and asynchronous for PDFs or large documents
- the artifact status model should support eventual readiness
- the SDK should avoid blocking the entire thread if preview extraction is delayed

---

## RAG / Retrieval Layer

Status: direction agreed (2026-08-21), future milestone — not part of the
current multimodal milestone. Recorded here so the ingestion pipeline and
module design stay compatible with it.

Why: preview text and byte delivery cover files that fit in context. Files
beyond context size (large PDFs, datasets, accumulated documents) need
chunk + embed + retrieve so the model sees only the relevant slices.

### Architecture direction

Follow the same optional-module pattern as `ArtifactModule`:

- optional `RetrievalModule` wrapping a pluggable `IVectorIndex`
  (`upsert(chunks)`, `search(query, filter, topK)`, `deleteBySource(...)`)
- backend implementations are deployment choices (local/naive first;
  MongoDB Atlas vector search, pgvector, etc. live outside this repo like
  future artifact stores)
- embeddings come through the model layer: providers gain an embedding
  contract (e.g. `BaseEmbeddingModel` or an `embed()` capability on
  `ModelModule`) in ain-adk-providers — the ADK never bundles its own
  embedding model
- absent module = today's behavior, exactly like a missing artifact module

### Ingestion

Extends the artifact processing pipeline above at step 4 (extraction):

- sources: artifact preview/extracted text and document bodies
  (both modalities feed one index)
- chunk → embed → upsert with metadata
  `{ userId, source: artifactId | documentId, threadId?, mimeType }`
- ingestion is asynchronous and best-effort, mirroring preview extraction;
  index staleness must never block uploads or queries
- deleting an artifact/document (including thread-deletion cleanup) also
  calls `deleteBySource` — same best-effort semantics as artifact cleanup

### Query path

MVP is tool-mediated, not auto-injected. The registration path exists:
`ToolModule.addTool` registers an in-process function as a model tool, and
its handler receives the requesting `userId`, so a retriever plugs in as a
`search_knowledge` function tool without further core changes.

- expose a built-in `search_knowledge` tool through the existing
  `ToolCallingService` so the model decides when to retrieve; results flow
  through the already-canonical tool-result events
- retrieval is always filtered by the requesting `userId` (same ownership
  stance as artifact access)
- automatic context injection (retrieve-before-trigger) is explicitly
  deferred — it changes intent-triggering behavior and deserves its own
  evaluation

### Deferred with the rest of the layer

- reranking, hybrid (keyword + vector) search
- cross-agent retrieval over A2A
- retrieval-aware aggregation prompts

### Dependencies

- async preview/extraction pipeline (ingestion's front door — extraction
  quality bounds retrieval quality)
- embedding support in ain-adk-providers

---

## Security, Limits, and Governance

This area should be part of the plan from the start because artifacts introduce different operational risks than plain text.

Recommended considerations:

- allowed mime-type policy (implemented: `ArtifactModuleOptions.allowedMimeTypes`, `type/*` wildcards supported)
- max file size per upload (implemented: `ArtifactModuleOptions.maxSizeBytes`)
- total artifact quota per user or thread
- optional malware scanning hook
- ownership checks on artifact metadata and download access
- safe handling of signed URL expiry
- log redaction for artifact metadata if file names are sensitive
- validation of cross-user artifact references before query execution (implemented: `ArtifactService.resolveQueryInputArtifacts` enforces ownership and ready-state)

These do not all need to be implemented in the MVP, but the extension points should be designed up front.

---

## Lifecycle and Cleanup

The current plan should also define retention and deletion rules.

Recommended decisions to make before implementation:

- what happens to artifacts when a thread is deleted
- whether orphaned artifacts are immediately deleted or retained for a grace period
- whether generated artifacts and uploaded artifacts share the same retention policy
- whether cleanup is synchronous or delegated to background jobs

Implemented baseline (2026-08-21):

- deleting a thread synchronously deletes its linked artifacts (owned by or
  unowned for the requesting user) via best-effort `deleteThreadArtifacts`;
  cleanup failures never fail the thread deletion
- stores that do not implement the optional `listByThread` skip cleanup

Still open:

- deferred/background cleanup jobs for large stores or failed deletions
- orphaned-artifact grace periods and retention policy for uploaded vs generated artifacts
- artifacts referenced across threads/workflows are deleted with their linked thread today (single-thread linkage model); reference counting would be needed to change that

---

## Breaking Change Assessment

This is not a tiny extension. If core types are cleaned up properly, the impact is medium to high and should likely be treated as a major-version-level transition.

### Highest-risk breaking areas

- `BaseModel` interface
- message and thread schema
- query request and response contracts
- stream event schema
- memory provider implementations
- A2A text-only assumptions

### Lower-risk additive areas

- artifact upload/download endpoints
- new optional artifact metadata on messages
- introducing an artifact storage abstraction

### Recommended migration strategy

- Add new core types first
- introduce legacy adapters for text-only input
- allow dual-read of old and new message format if needed
- write new format internally as early as possible
- document provider and memory migration steps clearly
- publish an explicit SDK upgrade guide for module wiring changes

Versioning recommendation:

- because the package is currently `0.x`, a breaking release may still be semantically acceptable without a `1.x` major jump
- even so, this change should be treated internally as a major-scope migration and documented as such

Documentation recommendation:

- update README request and response examples alongside implementation
- ensure API names and route paths in docs match real routes
- publish a focused upgrade guide for SDK users implementing custom model or memory modules

---

## Execution Plan

### Sequencing Principles

The highest-risk parts of this migration are:

- changing core message and stream contracts
- changing the public SDK module surface
- changing model-provider interfaces

To reduce churn, implementation order should follow this rule:

1. freeze canonical data contracts first
2. add infrastructure and wiring second
3. migrate service internals next
4. update provider-facing and protocol-facing integrations after service internals stabilize

Additional recommendation:

- tests and docs should not wait until the very end
- each phase that changes a public contract should update examples and add focused coverage immediately

## Phase 0. Contract Freeze and ADR-Level Decisions

All of these are now settled in code:

- canonical `MessageObject`, `MessageContentPart`, `ArtifactObject`, and `ArtifactRef` shapes → `src/types/memory.ts`, `src/types/artifact.ts`
- stream event vocabulary → `src/types/stream.ts` (see Stream Event Redesign above)
- artifact lifecycle states (`uploaded`/`processing`/`ready`/`failed`) and preview lifecycle states (`pending`/`ready`/`failed`)
- error code vocabulary (`ARTIFACT_STORE_NOT_CONFIGURED`, `ARTIFACT_NOT_FOUND`, `ARTIFACT_ACCESS_DENIED`, `ARTIFACT_NOT_READY`, `ARTIFACT_TOO_LARGE`, `ARTIFACT_TYPE_NOT_ALLOWED`, `INVALID_ARTIFACT_UPLOAD`, ...)
- first-milestone workflow stance: text-only
- query output returns both canonical `message` and compatibility `content`

This phase is intentionally small but important. It reduces rework in every later phase.

## Phase 1. Core Type Redesign and Compatibility Adapters

- redesign `MessageObject`
- redesign `ThreadObject` message storage contract
- add `ContentPart` union
- add artifact domain types
- redesign `FulfillmentResult`
- redesign `StreamEvent`
- introduce schema versioning and legacy-read adapters
- add normalization helpers for old text-only message records

Completed groundwork in this phase:

- `ArtifactObject` / `ArtifactRef` / related artifact types scaffolded

## Phase 2. Artifact Storage Abstraction

- define `IArtifactStore`
- define artifact module or equivalent integration point
- separate artifact metadata from binary storage
- decide whether linkage metadata lives in thread memory, artifact store, or both
- define artifact status lifecycle
- decide download strategy: proxy route vs signed URL

Completed groundwork in this phase:

- `IArtifactStore` scaffolded
- `ArtifactModule` scaffolded

## Phase 3. SDK Module Wiring

- add optional `ArtifactModule` to the public constructor surface
- update module registry and getters
- update DI container services and controllers
- define failure behavior when artifact functionality is requested but no artifact module is configured

Completed groundwork in this phase:

- optional `artifactModule` added to `AINAgent`
- module registry/getter wiring added
- public module exports updated

## Phase 4. Shared Serialization and Normalization Utilities

- add message and thread serializers for intent/model use
- add file fallback summary behavior
- normalize how old and new message records are transformed for inference
- define workflow-safe serializer boundaries so workflows can stay text-only for now
- keep serializers independent from provider-specific model logic

This phase should happen before broad service refactors so all later logic shares one canonical conversion path.

## Phase 5. Request Validation and Error Contract

- add request validation for multipart and artifact-bearing inputs
- add upload validation for size and mime type
- implement structured error code responses while preserving a compatibility `message`

Completed groundwork in this phase:

- query input validation added for legacy and structured request shapes
- structured error code support added to `AinHttpError` and error responses

## Phase 6. Query Contract Refactor and Internal Message Flow Migration

- add multipart input contract
- add structured output contract
- keep temporary legacy `message: string` adapter
- refactor controller and service boundaries to use structured messages
- update `QueryService` to accept structured input
- persist user messages as multipart messages
- persist model messages as multipart messages
- stop assuming final output is only a string

Completed groundwork in this phase:

- structured query input types added
- legacy `message` requests are normalized into structured input at the controller boundary
- structured `input.parts` requests are accepted and converted into the current text-based query flow
- non-stream `/query` responses now include a canonical `message` payload plus compatibility `content`
- `QueryService` and `IntentFulfillService` now return the final canonical model message for non-stream callers
- final text responses saved by the current fulfillment flow are now persisted and returned through a shared canonical text-message shape

## Phase 7. Stream Event Redesign

- introduce the new stream event shapes
- maintain compatibility where needed for text streaming clients
- add support for artifact readiness signaling

This phase should land before downstream consumers such as A2A are updated.

Completed groundwork in this phase:

- added `message_start`, `part_delta`, and `message_complete` stream events for canonical text-message progression
- updated current fulfillment flows to emit canonical stream events alongside compatibility `text_chunk`
- updated `QueryService` PII-rejection streaming path to emit canonical stream events
- updated A2A consumption to support canonical `message_complete` as a fallback completion signal
- added targeted tests for canonical stream event emission and A2A compatibility

## Phase 8. Intent and Fulfillment Refactor

- update trigger services to use serializer
- update fulfill flow to produce message parts
- update aggregate flow to aggregate structured outputs or summarized representations

Completed groundwork in this phase:

- extended `FulfillmentResult` with an optional canonical `responseMessage`
- kept `FulfillmentResult.response` as deprecated compatibility text during the migration
- added fulfillment result construction helpers that derive compatibility text from canonical messages
- updated multi-intent no-aggregation intermediate context to push canonical model messages with thinking metadata
- updated aggregation to serialize fulfillment `responseMessage` values through shared message serializers
- preserved legacy aggregation fallback behavior for callers that still provide only `response`
- added focused tests for canonical fulfillment stream completion, intermediate context, and aggregation serialization
- added shared helpers for canonical `tool-call`, `tool-result`, and `thought` parts
- updated MCP and A2A tool execution flows to emit canonical `tool_start` and `tool_output` stream events
- preserved existing `thinking_process` events as compatibility/UX progress signals
- preserved provider-facing string fallback by continuing to append tool results through `BaseModel.appendMessages`
- added focused tests for MCP and A2A tool event emission plus tool part helper construction

## Phase 9. Model Abstraction Migration

- change `BaseModel` interfaces
- update provider implementations
- define degradation strategy for unsupported modalities

Completed groundwork in this phase:

- introduced `ModelGenerateMessagesParams` as the named `BaseModel.generateMessages` parameter contract
- added optional `input?: CanonicalMessageObject` alongside the existing required `query: string`
- exported the new generate-message params type from the public module surface
- added shared helpers for creating canonical model input messages from text and structured query input
- updated title generation, PII, intent trigger, fulfillment, and aggregation model calls to include canonical `input`
- preserved the existing `query` fallback field so current provider implementations can keep using string-only input
- added focused tests for structured query propagation, fulfillment model input, aggregate model input, and model input helper construction
- introduced optional structured append input on `BaseModel.appendMessages` while preserving the required string fallback
- exported the structured append input type from the public module surface
- added a shared helper for constructing canonical `TOOL` messages from thought, tool-call, and tool-result parts
- updated MCP and A2A fulfillment tool append calls to pass canonical `TOOL` messages as opt-in provider input
- added focused tests for MCP and A2A structured append payloads plus canonical tool message helper construction
- added `serializePartForModelFallback`, `serializeMessageForModelFallback`, and `serializeThreadForModelFallback`
- kept intent serializers aligned by routing them through the same multipart fallback behavior
- updated structured query normalization to derive compatibility text through shared model fallback serializers
- added focused tests for artifact-without-preview, data, tool, and thread fallback serialization behavior

Why this comes after service refactors:

- by this point the canonical message model and serialization rules are already stable
- provider implementers can target a settled shape instead of a moving intermediate design

## Phase 10. Artifact API and Upload/Download Flow

- add artifact upload endpoint
- add artifact metadata endpoint
- add artifact download endpoint
- wire uploaded artifact references into query flow
- add auth and ownership checks for artifact access

Completed groundwork in this phase:

- added `ArtifactService` for artifact metadata lookup and download access
- added artifact ownership checks based on `artifact.userId`
- added `ArtifactApiController` handlers for metadata lookup and binary download
- added `/api/artifacts/:id` and `/api/artifacts/:id/download` route skeletons
- mounted artifact API routes only when an `ArtifactModule` is configured
- added focused tests for artifact service access control and artifact download response behavior
- added `POST /api/artifacts` for JSON/base64 uploads
- added controller-level validation for upload name, mime type, optional linkage metadata, and base64 payloads
- added focused tests for artifact upload service wiring and invalid upload request handling
- added query-time artifact reference validation and metadata enrichment before inference
- added `ARTIFACT_NOT_READY` handling for artifact references that are not yet usable
- added focused tests covering resolved query artifact metadata and stream-path validation failures
- added `LocalArtifactStore` as the first concrete store implementation
- added `DELETE /api/artifacts/:id` with ownership checks
- added upload size/mime-type limit validation via `ArtifactModuleOptions`

## Phase 11. A2A Expansion

- update A2A message parsing and sending
- update agent card capabilities and modes
- standardize artifact reference handling for A2A interoperability
- address existing A2A TODO and FIXME items while touching the protocol surface

Completed groundwork in this phase:

- updated A2A inbound message handling to normalize multipart/file parts into structured query input
- updated A2A outbound task completion to emit multipart content plus artifact references through `artifact-update`
- added internal `artifact_ready` stream events so A2A-delivered artifact references can flow through the existing fulfillment pipeline
- updated A2A tool consumption to process direct `message` events as real streamed content
- aligned outbound A2A sender role and identity metadata with agent-facing protocol expectations
- updated generated agent cards to advertise streaming, structured modes, JSON-RPC transport, and a default query skill
- added focused tests covering A2A artifact references, direct message-event handling, outbound identity metadata, and agent card generation

File exchange between agents (share links):

- `IArtifactStore` gained optional `createShareUrl` / `openShareUrl`; a store that can issue links lets agents exchange files by link instead of bytes
- store implementations moved out of core into `ain-adk-providers`, like memory providers: `LocalArtifactStore` is now `LocalDiskArtifactStore` in `@ainetwork/adk-provider-artifact-localdisk`; with `shared: true` it issues `file://` links over a shared directory (the artifact counterpart of memory-inmemory)
- outbound A2A (tool calls and task replies) sends the link alone, never the file's text; links the peer cannot reach are dropped
- the receiving agent opens a link only through its own store or an origin listed in `ArtifactModuleOptions.trustedShareOrigins` (no redirects, size caps), and reads the text itself
- files a peer returns are copied into the caller's store under the requesting user and thread, so they download through the normal authenticated route and are cleaned up with the thread
- MCP tool text results over `inlineResultMaxChars` (default 20,000) are saved as a file by shape (record arrays as CSV, other JSON as `.json`, otherwise `.txt`) and attached to the answer, so large tables are not relayed through model output
- a file's text reaches the model whole up to `modelTextMaxChars` (default 100,000); text formats (csv, json, txt) are read directly, xlsx/docx are extracted

Not done yet: a storage provider for agents on different machines (e.g. S3-compatible), working on files larger than the model budget (needs a query/code-execution tool), cleanup of the peer-side original after import, PII filtering of file contents.

## Phase 12. Workflow Boundary Review

- keep workflow APIs text-only in the first milestone
- review workflow service signatures for future structured input support
- document the future path from string workflows to multipart workflows without implementing it yet

Completed groundwork in this phase:

- introduced explicit `QueryExecutionInput` and `WorkflowExecutionInput` types to make workflow/query execution boundaries more legible
- updated `WorkflowVariableResolver.resolveForExecution(...)` to return a typed workflow execution input object instead of an ad-hoc string pair
- updated `WorkflowExecutionService` to pass workflow execution through an explicit execution-input boundary while preserving current text-first behavior
- updated `QueryService.handleQuery(...)` to accept a shared execution input type so workflow callers no longer need custom inline parameter shapes
- kept workflow runtime behavior text-only for this milestone while reserving optional structured `input` support for later expansion
- added focused tests covering text-first workflow execution input resolution and future-friendly workflow query boundary compatibility

## Phase 13. Migration and Compatibility Layer

- provide adapters for old text-only API usage
- support old message reading where necessary
- publish upgrade notes for provider and memory implementers

Completed groundwork in this phase:

- added `CanonicalThreadObject`, `normalizeThreadMessages(...)`, and `normalizeThreadObject(...)` as explicit thread-level migration adapters
- updated `ThreadService.getThread(...)` to return canonical message views when memory providers return legacy message records
- updated `ThreadService.addMessagesToThread(...)` to normalize incoming messages before writing to memory providers
- updated `QueryService` thread loading so intent triggering and fulfillment receive canonicalized stored thread history
- updated the thread API controller to return canonicalized thread messages without requiring a storage migration
- added focused tests covering legacy thread message normalization at utility, service, query, and API-controller boundaries

## Phase 14. Tests and Documentation Sweep

- text-only compatibility tests
- multipart message tests
- artifact upload/download tests
- thread retrieval with artifact references
- streaming artifact event tests
- A2A artifact reference tests
- authorization and ownership tests for artifact access
- delayed preview readiness tests
- cleanup and deletion behavior tests
- request validation tests
- README and route contract synchronization checks
- update README and examples

Completed groundwork in this phase:

- README updated with optional artifact layer/module references
- initial tests added for artifact module and SDK wiring
- query input normalization and controller adaptation tests added
- tests moved out of `src/` into `tests/` so package builds no longer include test files
- Jest and TypeScript test configuration updated for this repository

Important note:

- despite this dedicated final sweep, tests and documentation updates should also happen incrementally in earlier phases whenever a public contract changes

---

## MVP Recommendation

To reduce scope while still establishing the new foundation, the initial milestone should support:

- multipart `MessageObject` — done
- text plus uploaded file reference input — done
- artifact store abstraction — done
- optional artifact-store configuration — done (`LocalArtifactStore` as first implementation)
- optional preview extraction pipeline — partial (synchronous text-preview only; async extraction pending)
- artifact metadata in thread/message history — done
- download-capable artifact responses — done
- stream support for `artifact_ready` — done
- A2A artifact references, not full raw binary transport — done
- authenticated artifact access baseline — done (plus upload size/mime limits)
- workflow remains text-only, with future structured-input compatibility considered in service boundaries — done

Status: the MVP milestone is effectively reached except async preview
extraction. Remaining work is post-MVP (see "Not completed yet" in the
Progress Snapshot).

Defer for later:

- advanced multi-store routing
- native image reasoning across all providers
- large structured data ingestion beyond summarized fallback
- full binary-forwarding across A2A peers
- advanced malware scanning and enterprise governance policies
- true multipart workflow authoring and execution

---

## Recommendation Summary

This should be treated as a core architecture update, not a small feature patch.

Recommended implementation order:

1. contract freeze
2. core types and compatibility adapters
3. artifact storage abstraction
4. SDK module wiring
5. shared serialization utilities
6. request validation and error contract
7. structured query and internal message flow
8. stream event redesign
9. intent and fulfillment refactor
10. model abstraction changes
11. artifact APIs
12. A2A support
13. workflow boundary cleanup
14. migration cleanup
15. final test and documentation sweep

If followed in this order, the codebase will end up with a much cleaner multimodal foundation and future artifact-related features will no longer require cross-cutting rewrites.

### Final Storage Recommendation

- make artifact storage pluggable
- make artifact storage optional
- support degraded inline-only behavior when storage is absent
- target `Local`, `S3`, and `Azure Blob Storage` as the first practical backend shapes
