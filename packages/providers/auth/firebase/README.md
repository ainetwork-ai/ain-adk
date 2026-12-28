# @ainetwork/adk-provider-auth-firebase

Firebase authentication for `@ainetwork/adk` agents.

```bash
pnpm add @ainetwork/adk-provider-auth-firebase
```

Requires `@ainetwork/adk` of the same version line (peer dependency).

## Usage

```ts
import { FirebaseAuth } from "@ainetwork/adk-provider-auth-firebase";

const authModule = new FirebaseAuth({ projectId: "...", privateKey: "...", clientEmail: "..." });
```

Pass it to the agent as `authModule`. The token is read from the `Authorization: Bearer <token>` header.

## Configuration (`FirebaseConfig`)

| Option | Required | Description |
| --- | --- | --- |
| `projectId` | yes | Firebase project id |
| `privateKey` | yes | Service account private key (escaped `\n` is accepted) |
| `clientEmail` | yes | Service account client e-mail |

See the [SDK README](https://github.com/ainetwork-ai/ain-adk/tree/main/packages/adk#readme) for how modules are passed to an agent.
