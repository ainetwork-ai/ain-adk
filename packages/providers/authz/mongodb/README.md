# @ainetwork/adk-provider-authz-mongodb

MongoDB-backed authorization (RBAC) for `@ainetwork/adk` agents.

```bash
pnpm add @ainetwork/adk-provider-authz-mongodb
```

Requires `@ainetwork/adk` of the same version line (peer dependency).

## Usage

```ts
import { MongoAuthz } from "@ainetwork/adk-provider-authz-mongodb";

const authz = new MongoAuthz({ connectionString: process.env.MONGO_URI, memoryModule });
// new AINAgent(manifest, { authModule, modelModule, memoryModule, authz });
```

`MongoAuthz` satisfies the SDK's `AuthzConfig` (`resolver` and `routes`). It opens its own mongoose connection and only reads roles and role assignments (`roles`, `role_assignments` collections); they are managed elsewhere, for example by an admin UI writing to MongoDB.

## Options (`MongoAuthzOptions`)

| Option | Required | Description |
| --- | --- | --- |
| `connectionString` | yes | MongoDB connection string of the role store. Usually the agent's memory database |
| `memoryModule` | no | The agent's `MemoryModule`, used to load built-in resources by id. Without it only create and list are gated for built-ins; update and delete fall back to the owner check |
| `resources` | no | Resources to protect. Default `["document"]` |
| `categoryLabel` | no | Label key holding a record's category. Default `"category"` |
| `managedCategories` | no | Static managed-category set, unioned with the set derived from roles |
| `cacheTtlMs` | no | Resolver cache TTL in ms. Default 30 s |
| `managedCacheTtlMs` | no | Managed-category cache TTL in ms. Default 30 s |

Requires mongoose 9 (MongoDB driver 7) and Node.js 20.19.0 or higher.

See the [SDK README](https://github.com/ainetwork-ai/ain-adk/tree/main/packages/adk#readme) for how modules are passed to an agent.
