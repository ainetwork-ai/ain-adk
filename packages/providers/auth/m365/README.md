# @ainetwork/adk-provider-auth-m365

Microsoft 365 (Entra ID) token authentication for `@ainetwork/adk` agents.

```bash
pnpm add @ainetwork/adk-provider-auth-m365
```

Requires `@ainetwork/adk` of the same version line (peer dependency).

## Usage

```ts
import { M365Auth } from "@ainetwork/adk-provider-auth-m365";

const authModule = new M365Auth({ clientId: "...", tenantId: "..." });
```

Pass it to the agent as `authModule`. The token is read from the `Authorization: Bearer <token>` header.

## Configuration (`M365AuthConfig`)

| Option | Required | Description |
| --- | --- | --- |
| `clientId` | yes | Application (client) id |
| `tenantId` | yes | Directory (tenant) id |
| `cloudInstance` | no | Login endpoint. Default `https://login.microsoftonline.com` |
| `acceptedAudiences` | no | Exact `aud` values accepted. Default `[clientId, "api://" + clientId]`; providing this replaces the default list |
| `nextAuthSecret` | no | Secret of a NextAuth frontend. When set, a token is first verified as a NextAuth session JWT (HS256) before the provider's own verification |

Both v1.0 and v2.0 issuers of the tenant are accepted.

See the [SDK README](https://github.com/ainetwork-ai/ain-adk/tree/main/packages/adk#readme) for how modules are passed to an agent.
