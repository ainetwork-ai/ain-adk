# @ainetwork/adk-provider-memory-inmemory

Non-persistent in-memory memory module for `@ainetwork/adk` agents. Everything is lost when the process exits; use it for development and tests.

```bash
pnpm add @ainetwork/adk-provider-memory-inmemory
```

Requires `@ainetwork/adk` of the same version line (peer dependency).

## Usage

```ts
import { InMemoryMemory } from "@ainetwork/adk-provider-memory-inmemory";

const memoryModule = new MemoryModule(new InMemoryMemory()); // MemoryModule from "@ainetwork/adk/modules"
```

See the [SDK README](https://github.com/ainetwork-ai/ain-adk/tree/main/packages/adk#readme) for how modules are passed to an agent.
