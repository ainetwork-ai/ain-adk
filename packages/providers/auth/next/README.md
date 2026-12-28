# @ainetwork/adk-provider-auth-next

Verifies NextAuth (HS256) session JWTs issued by a Next.js frontend for `@ainetwork/adk` agents.

```bash
pnpm add @ainetwork/adk-provider-auth-next
```

Requires `@ainetwork/adk` of the same version line (peer dependency).

## Usage

```ts
import { NextAuth } from "@ainetwork/adk-provider-auth-next";

const authModule = new NextAuth({ nextAuthSecret: "..." });
```

Pass it to the agent as `authModule`. The token is read from the `Authorization: Bearer <token>` header.

## Configuration (`NextAuthConfig`)

| Option | Required | Description |
| --- | --- | --- |
| `nextAuthSecret` | yes | The frontend's `NEXTAUTH_SECRET` |

See the [SDK README](https://github.com/ainetwork-ai/ain-adk/tree/main/packages/adk#readme) for how modules are passed to an agent.
