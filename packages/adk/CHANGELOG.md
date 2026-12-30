# @ainetwork/adk

## 0.9.0-beta.0

First 0.9 pre-release. The query pipeline changes since 0.8 and how to upgrade are in the README's migration notes; the entries below are the changes merged after the pipeline work.

### Minor Changes

- Security: `/a2a` is closed by default and can authenticate calling agents by wallet signature.

  **Breaking:** `/a2a` used to accept any request and take the thread owner from the request's `metadata.agentId`, so anyone who could reach it could read and append to any user's thread. It is now mounted only when the agent's `A2AModule` opens it with the new `auth` option (the agent card is still served):

  - `new A2AModule({ auth: "wallet", trustedAgents: ["0x…"] })` requires a bearer token signed per request by one of the listed addresses (HTTP 401 otherwise). The verified address becomes the thread's user id (`metadata.agentId` is ignored), and A2A tasks belong to the caller that created them.
  - `new A2AModule({ auth: "none" })` keeps the previous unauthenticated behaviour for trusted networks and logs a warning at startup.
  - `new A2AModule()`, or no `A2AModule`, leaves `/a2a` closed.

  Calling agents sign their requests with `new A2AModule({ auth: "wallet", privateKey })` (combinable with `trustedAgents`), which also sends the key's address as `metadata.agentId`. `addressFromPrivateKey(privateKey)` prints the address to give to the receiving agents' operators.

### Patch Changes

- A2A task lifecycle and error-response fixes:

  - `tasks/cancel` now stops a running A2A task: the query is aborted, the task ends with one `canceled` status and partial text is saved as interrupted (possibly a moment after the reply). Closing a `message/stream` response early cancels the task the same way. Before, cancel only rewrote the stored state while the run continued.
  - `A2AModule` closes its request when its stream is returned early, fails, or the new optional `signal` of `useTool` / `sendTask` fires; the tool loop and workflow tasks pass the query's signal, so the peer's task is cancelled.
  - A message for a task that is still running is refused (`Task is already running`) instead of starting a second run; malformed messages answer invalid-params.
  - Open A2A streams send a keep-alive comment every 15 seconds.
  - Finished A2A tasks are dropped from memory an hour after their last update, unfinished ones after 24 hours, instead of being kept forever.
  - One error exposure rule for JSON errors, SSE `error` events and failed A2A task statuses: only an `AinHttpError` shows its own message; other errors answer `Internal server error` (5xx or no status) or the status's reason phrase (4xx); body-parser and URL-decoding failures answer fixed texts. Client-facing workflow and document errors are now `AinHttpError` with 400/404/422/503. Details are still logged.
