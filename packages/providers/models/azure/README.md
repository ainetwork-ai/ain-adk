# @ainetwork/adk-provider-model-azure

Azure OpenAI model provider for `@ainetwork/adk`.

## Structured output

When the ADK passes `ModelFetchOptions.responseSchema` to `fetch()` (the intent router does), the provider requests strict JSON-schema output (`response_format: { type: "json_schema", json_schema: { …, strict: true } }`). This requires an Azure OpenAI API version (`apiVersion`) that supports the `json_schema` response format, and the schema must be strict-mode compatible (every property in `required`, `additionalProperties: false` on every object). `fetchWithContextMessage` and `fetchStreamWithContextMessage` do not use `responseSchema`.

The deployment must also support structured outputs. If the request is rejected, `@ainetwork/adk` 0.9 falls back to prompt-described JSON for intent routing, so an unsupported deployment still works, at the cost of one rejected call on first use.

## ADK 0.9 interface

Implements the ADK 0.9 model interface `generateMessages({ query, history?, systemPrompt? })`, where `history` is the context already projected by the ADK. `ModelFetchOptions.signal` aborts the request (passed as the request option).
