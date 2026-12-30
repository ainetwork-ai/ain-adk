---
"@ainetwork/adk": patch
---

A2A task lifecycle and error-response fixes:

- `tasks/cancel` now stops a running A2A task: the query is aborted, the task ends with one `canceled` status and partial text is saved as interrupted. Closing a `message/stream` response early cancels the task the same way. Before, cancel only rewrote the stored state while the run continued.
- A2A tasks are dropped from memory an hour after their last update instead of being kept forever.
- Error responses no longer echo request content or internal messages: 5xx errors answer `Internal server error`, body-parser failures answer a fixed message per kind, SSE `error` events and failed A2A task statuses show only intentional 4xx messages. Details are still logged.
