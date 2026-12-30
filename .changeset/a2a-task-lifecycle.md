---
"@ainetwork/adk": patch
---

A2A task lifecycle and error-response fixes:

- `tasks/cancel` now stops a running A2A task: the query is aborted, the task ends with one `canceled` status and partial text is saved as interrupted (possibly a moment after the reply). Closing a `message/stream` response early cancels the task the same way. Before, cancel only rewrote the stored state while the run continued.
- `A2AModule` closes its request when its stream is returned early, fails, or the new optional `signal` of `useTool` / `sendTask` fires; the tool loop and workflow tasks pass the query's signal, so the peer's task is cancelled.
- A message for a task that is still running is refused (`Task is already running`) instead of starting a second run; malformed messages answer invalid-params.
- Open A2A streams send a keep-alive comment every 15 seconds.
- Finished A2A tasks are dropped from memory an hour after their last update, unfinished ones after 24 hours, instead of being kept forever.
- One error exposure rule for JSON errors, SSE `error` events and failed A2A task statuses: only an `AinHttpError` shows its own message; other errors answer `Internal server error` (5xx or no status) or the status's reason phrase (4xx); body-parser and URL-decoding failures answer fixed texts. Client-facing workflow and document errors are now `AinHttpError` with 400/404/422/503. Details are still logged.
