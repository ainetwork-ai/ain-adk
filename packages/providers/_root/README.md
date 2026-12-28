# AINetwork ADK Providers

This monorepo contains official and community-driven provider packages for the [AINetwork Agent Development Kit (ADK)](https://github.com/ainetwork-ai/ain-adk). These packages extend the capabilities of ADK agents by enabling them to connect to various Large Language Models (LLMs) and memory/database systems.

## Packages

This repository is managed using [Lerna](https://lerna.js.org/) (independent versioning) on top of [pnpm workspaces](https://pnpm.io/workspaces). Each package is published to npm as `@ainetwork/adk-provider-*`.

### Model Providers

-   [`packages/models/azure`](./packages/models/azure/): A provider to integrate with Azure OpenAI models.
-   [`packages/models/gemini`](./packages/models/gemini/): A provider to integrate with Google Gemini models.

### Memory Providers

-   [`packages/memory/inmemory`](./packages/memory/inmemory/): A simple, non-persistent in-memory provider for agent state and conversation history.
-   [`packages/memory/mongodb`](./packages/memory/mongodb/): A persistent memory provider using MongoDB to store agent data.

### Auth Providers

-   [`packages/auth/firebase`](./packages/auth/firebase/): A provider to integrate with Firebase auth.
-   [`packages/auth/google`](./packages/auth/google/): A provider to authenticate with Google identity tokens.
-   [`packages/auth/m365`](./packages/auth/m365/): A provider to authenticate with Microsoft 365 (Entra ID) tokens.
-   [`packages/auth/next`](./packages/auth/next/): A provider that verifies NextAuth (HS256) session JWTs issued by a Next.js frontend.

### Authz Providers

-   [`packages/authz/mongodb`](./packages/authz/mongodb/): A MongoDB-backed authorization (RBAC) provider.

## Getting Started

To see how to use this package in your project, check out our comprehensive examples:

👉 **[View Examples](https://github.com/ainetwork-ai/ain-adk-providers/tree/main/examples)**

## Development

### Prerequisites

-   [Node.js](https://nodejs.org/) (v20 or higher)
-   [pnpm](https://pnpm.io/) (v10; pinned via `packageManager`)

### Installation

Clone the repository and install all dependencies using pnpm.

```bash
git clone https://github.com/ainetwork-ai/ain-adk-providers.git
cd ain-adk-providers
pnpm install
```

> **Local ADK checkout.** The root `pnpm.overrides` pins `@ainetwork/adk` to `file:../ain-adk`, so a sibling [`ain-adk`](https://github.com/ainetwork-ai/ain-adk) checkout (built with `pnpm build`) is expected next to this repository. Package `peerDependencies` keep the registry range for publishing. pnpm copies `file:` dependencies at install time — after rebuilding the ADK, run `rm -rf node_modules && pnpm install` here to pick up the new build.

### Available Scripts

You can run the following scripts from the root directory:

-   `pnpm build`: Builds all packages using `tsup`.
-   `pnpm clean`: Removes `dist` directories from all packages.
-   `pnpm lint`: Checks for code quality and style issues using Biome.
-   `pnpm lint:write`: Automatically fixes linting and formatting issues.
-   `pnpm update:adk`: Updates the `@ainetwork/adk` dependency across all packages (edits `package.json` files only — run `pnpm install` afterwards). Accepts a version, dist-tag or range, which it resolves against the npm registry and writes as a caret range of the resolved version: `pnpm update:adk 0.9.0-beta.0` writes `^0.9.0-beta.0` (the peer range `main` uses); `pnpm update:adk beta` writes a caret range of whatever `beta` currently points to. Do not pass a 0.8.x version on `main`: it would rewrite every peer range to the old line.
-   `pnpm test`: Runs the Jest test suite (`pnpm test path/to/file.test.ts` for a single file).

### Running Examples

The [`examples`](./examples/) directory contains sample agents that demonstrate how to use these providers. Check the `README.md` file in each example directory for specific instructions.

## Publishing

This project uses Lerna to manage versioning and publishing to NPM.

Before publishing, ensure all changes are committed. Then, run the following command:

```bash
pnpm release
```

This builds every package, then runs `lerna publish --no-private`, which prompts for the new version of each changed package (independent mode) and publishes them to the NPM registry. Changes under `examples/` do not trigger a publish.

### 0.9.0 beta

These packages require `@ainetwork/adk` 0.9 (peer range `^0.9.0-beta.0`).

-   Model providers implement the 0.9 model interface: `generateMessages({ query, history?, systemPrompt? })`, `ModelFetchOptions.responseSchema` and `ModelFetchOptions.signal`. See the [Azure](./packages/models/azure/README.md) and [Gemini](./packages/models/gemini/README.md) READMEs.
-   Azure needs an `apiVersion` that supports the `json_schema` response format.
-   `memory-mongodb` and `authz-mongodb` depend on mongoose 9 (MongoDB driver 7), which requires Node.js 20.19.0 or higher. An application that uses mongoose itself must be on mongoose 9 as well; a pnpm override that forced these packages onto mongoose 9 is no longer needed.
-   Router instructions customised in the memory store (`getSingleTriggerPrompt` / `getMultiTriggerPrompt`) should be reviewed against the ADK's "Migrating to 0.9.0 (beta)" notes.

### Releasing a beta

The providers' `peerDependencies` on `@ainetwork/adk` are `^0.9.0-beta.0`, so **publish the ADK beta first** (`pnpm release:beta:first` in `ain-adk`, see its README) and check it is on npm (`npm view @ainetwork/adk@beta version`). Betas are cut from `main`, which carries the next version; the previous stable line is maintained on the `0.8.x` branch. On `main`, with a clean working tree and `npm whoami` working:

```bash
pnpm release:beta:first   # changed packages 0.8.10 -> 0.9.0-beta.0 (lerna publish preminor --preid beta)
pnpm release:beta         # later betas: 0.9.0-beta.0 -> 0.9.0-beta.1, ... (lerna publish prerelease --preid beta)
```

Both build every package, let lerna commit the new versions, tag `<package>@<version>`, push, and publish under the npm dist-tag `beta` (`--dist-tag beta`). The `latest` tag is not moved, so `npm install @ainetwork/adk-provider-…` keeps resolving to the last stable release. Lerna publishes only packages changed since their last tag; a package left unchanged keeps its version.

Consumers pin exact betas, for example `"@ainetwork/adk": "0.9.0-beta.0"` and `"@ainetwork/adk-provider-memory-mongodb": "0.9.0-beta.0"`, or take whatever `beta` points to with `pnpm add @ainetwork/adk-provider-memory-mongodb@beta`. A range like `^0.9.0` does not match prereleases.

To promote, publish the final ADK 0.9.0 first, then on `main` run `pnpm release minor`. The `release` script is `lerna run build && lerna publish --no-private`, and pnpm appends the argument to the script's last command, so this builds and runs `lerna publish --no-private minor`: an explicit bump with no version prompt, and from a prerelease `minor` graduates to 0.9.0. Plain `pnpm release` prompts per package and may find nothing to publish for packages unchanged since their last beta; a bare `lerna publish minor` skips the build. This publishes under `latest`. The `^0.9.0-beta.0` peer range already accepts 0.9.x; tighten it to `^0.9.0` when you no longer want betas to satisfy it.

## License

This project is licensed under the MIT License.
