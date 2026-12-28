# @ainetwork/adk-provider-memory-mongodb

Persistent memory module in MongoDB for `@ainetwork/adk` agents.

```bash
pnpm add @ainetwork/adk-provider-memory-mongodb
```

Requires `@ainetwork/adk` of the same version line (peer dependency).

## Usage

```ts
import { MongoDBMemory } from "@ainetwork/adk-provider-memory-mongodb";

const memory = new MongoDBMemory(process.env.MONGO_URI);        // or a MongoDBMemoryConfig object
const memoryModule = new MemoryModule(memory);                  // MemoryModule from "@ainetwork/adk/modules"
```

## Configuration (`MongoDBMemoryConfig`)

| Option | Required | Description |
| --- | --- | --- |
| `uri` | yes | MongoDB connection string |
| `maxReconnectAttempts` | no | Default 5 |
| `reconnectInterval` | no | In ms. Default 5000 |
| `operationTimeoutMS` | no | Timeout for database operations. Default 10000 |
| `maxPoolSize`, `serverSelectionTimeoutMS`, `socketTimeoutMS`, `connectTimeoutMS`, `waitQueueTimeoutMS` | no | Passed to the MongoDB connection |
| `threadTTLSeconds` | no | TTL for thread documents, in seconds. Orphaned messages are cleaned up periodically |

Requires mongoose 9 (MongoDB driver 7) and Node.js 20.19.0 or higher. An application that uses mongoose itself must be on mongoose 9 as well.

See the [SDK README](https://github.com/ainetwork-ai/ain-adk/tree/main/packages/adk#readme) for how modules are passed to an agent.
