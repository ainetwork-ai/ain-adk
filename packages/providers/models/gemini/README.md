# @ainetwork/adk-provider-model-gemini

Google Gemini model provider for `@ainetwork/adk`.

## Structured output

When the ADK passes `ModelFetchOptions.responseSchema` to `fetch()` (the intent router does), the provider sends it as `responseJsonSchema` with `responseMimeType: "application/json"`. This path has not yet been verified against the live Gemini API in this release. `fetchWithContextMessage` and `fetchStreamWithContextMessage` do not use `responseSchema`.

## ADK 0.9 interface

Implements the ADK 0.9 model interface `generateMessages({ query, history?, systemPrompt? })`, where `history` is the context already projected by the ADK. `ModelFetchOptions.signal` aborts the request (passed as `abortSignal`).

## Known limitations

These come from reading the code and were not verified against the live Gemini API.

- Each tool result is appended as its own `user` turn (`appendToolResult`). When the model issues several tool calls in one turn (ADK 0.9 runs them concurrently and appends every result), the follow-up request carries the function responses in separate turns instead of one grouped turn, which the Gemini API may reject.
- `thoughtSignature` on function-call parts is neither captured nor replayed, so models that require it (the Gemini 3 family) may reject tool-calling turns after the first.
- The `timeout` option (default 120000 ms) is passed as `httpOptions.timeout` and also bounds reading a streamed response, so a stream that runs longer than the timeout is cut off.
