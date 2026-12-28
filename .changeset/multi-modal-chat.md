---
"@ainetwork/adk": minor
"@ainetwork/adk-provider-model-azure": minor
"@ainetwork/adk-provider-model-gemini": minor
"@ainetwork/adk-provider-memory-mongodb": minor
"@ainetwork/adk-provider-artifact-localdisk": minor
---

Multimodal chat on the 0.9 pipeline.

- Messages are canonical multipart (`schemaVersion: 2`, `parts[]`); `/query` and `/query/stream` accept `input.parts` (text and artifact references) and answer with a canonical `message` (`message_start`, `part_delta`, `message_complete`, `artifact_ready`, `tool_start`, `tool_output` events alongside `text_chunk`).
- New optional `ArtifactModule` (`/api/artifacts`) and `ToolModule` (in-process function tools); new provider `@ainetwork/adk-provider-artifact-localdisk`.
- `BaseModel.generateMessages` also receives the turn's `input` and `resolveArtifactContent`, may return a promise, and `history` entries list their `artifacts`. The Azure and Gemini providers send attached images (and PDFs on Gemini) as native input; opt out with `nativeInput: false`.
- The MongoDB memory provider stores and reads canonical messages.
