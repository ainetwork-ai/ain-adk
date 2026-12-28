# @ainetwork/adk-provider-auth-google

Google identity token authentication for `@ainetwork/adk` agents.

```bash
pnpm add @ainetwork/adk-provider-auth-google
```

Requires `@ainetwork/adk` of the same version line (peer dependency).

## Usage

```ts
import { GoogleAuth } from "@ainetwork/adk-provider-auth-google";

const authModule = new GoogleAuth({ clientId: "..." });
```

Pass it to the agent as `authModule`. The token is read from the `Authorization: Bearer <token>` header.

## Configuration (`GoogleAuthConfig`)

| Option | Required | Description |
| --- | --- | --- |
| `clientId` | yes | Google OAuth client id the tokens are issued for |
| `nextAuthSecret` | no | Secret of a NextAuth frontend. When set, a token is first verified as a NextAuth session JWT (HS256) before the provider's own verification |

See the [SDK README](https://github.com/ainetwork-ai/ain-adk/tree/main/packages/adk#readme) for how modules are passed to an agent.
