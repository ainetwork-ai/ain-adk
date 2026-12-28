# AI Network Agent Development Kit

This repository holds the AI Network Agent Development Kit (`@ainetwork/adk`) and its official provider packages, which connect ADK agents to model APIs, memory stores and identity providers. It is a [pnpm workspace](https://pnpm.io/workspaces); releases are made with [Changesets](https://github.com/changesets/changesets), with all published packages in one fixed group, so they always share one version.

The SDK documentation, including the [0.9 migration notes](./packages/adk/README.md#migrating-to-090-beta), is in [`packages/adk/README.md`](./packages/adk/README.md).

## Packages

| Package | Path | Description |
| --- | --- | --- |
| `@ainetwork/adk` | [`packages/adk`](./packages/adk/) | The SDK: agent server, intent routing, tool loop, MCP and A2A connectors, module interfaces |
| `@ainetwork/adk-provider-model-azure` | [`packages/providers/models/azure`](./packages/providers/models/azure/) | Azure OpenAI models |
| `@ainetwork/adk-provider-model-gemini` | [`packages/providers/models/gemini`](./packages/providers/models/gemini/) | Google Gemini models |
| `@ainetwork/adk-provider-memory-mongodb` | [`packages/providers/memory/mongodb`](./packages/providers/memory/mongodb/) | Persistent memory in MongoDB |
| `@ainetwork/adk-provider-memory-inmemory` | [`packages/providers/memory/inmemory`](./packages/providers/memory/inmemory/) | Non-persistent in-memory store for agent state and conversation history |
| `@ainetwork/adk-provider-auth-m365` | [`packages/providers/auth/m365`](./packages/providers/auth/m365/) | Microsoft 365 (Entra ID) token authentication |
| `@ainetwork/adk-provider-auth-google` | [`packages/providers/auth/google`](./packages/providers/auth/google/) | Google identity token authentication |
| `@ainetwork/adk-provider-auth-firebase` | [`packages/providers/auth/firebase`](./packages/providers/auth/firebase/) | Firebase authentication |
| `@ainetwork/adk-provider-auth-next` | [`packages/providers/auth/next`](./packages/providers/auth/next/) | Verifies NextAuth (HS256) session JWTs issued by a Next.js frontend |
| `@ainetwork/adk-provider-authz-mongodb` | [`packages/providers/authz/mongodb`](./packages/providers/authz/mongodb/) | MongoDB-backed authorization (RBAC) |

The [`examples`](./examples/) directory contains sample agents built with the SDK and the providers. They are private workspace packages and are not published.

## 0.9.0 beta

The 0.9 line is in beta: install with the `beta` dist-tag (`pnpm add @ainetwork/adk@beta @ainetwork/adk-provider-memory-mongodb@beta`) or pin exact versions such as `0.9.0-beta.0`. A range like `^0.9.0` does not match prereleases.

-   The providers require `@ainetwork/adk` 0.9. Each provider declares a peer range on the SDK version released with it (`^0.9.0-beta.0` for the first beta).
-   Model providers implement the 0.9 model interface: `generateMessages({ query, history?, systemPrompt? })`, `ModelFetchOptions.responseSchema` and `ModelFetchOptions.signal`. See the [Azure](./packages/providers/models/azure/README.md) and [Gemini](./packages/providers/models/gemini/README.md) READMEs.
-   Azure needs an `apiVersion` that supports the `json_schema` response format.
-   `memory-mongodb` and `authz-mongodb` depend on mongoose 9 (MongoDB driver 7), which requires Node.js 20.19.0 or higher. An application that uses mongoose itself must be on mongoose 9 as well.
-   Router instructions customised in the memory store (`getSingleTriggerPrompt` / `getMultiTriggerPrompt`) should be reviewed against the SDK's [migration notes](./packages/adk/README.md#migrating-to-090-beta).

## Development

### Prerequisites

-   [Node.js](https://nodejs.org/) 20 or higher (20.19.0 or higher for the MongoDB providers)
-   [pnpm](https://pnpm.io/) 10 (pinned via `packageManager`)

### Commands

Run from the repository root:

```bash
pnpm install
pnpm build          # Build every package with tsup; the SDK is built before the providers
pnpm test           # SDK tests, then provider tests (Jest)
pnpm lint           # Biome check of packages/adk/src
pnpm lint:write     # Check and auto-fix
pnpm clean          # Remove build output
```

The providers import the SDK through its built output (`packages/adk/dist`), so build before running provider tests or the examples. The provider packages are not linted yet: `pnpm lint` covers only the SDK.

A husky pre-commit hook runs `pnpm lint`, `pnpm build` and `pnpm test`.

## Releasing

All ten packages are versioned and published together ([Changesets](https://github.com/changesets/changesets) `fixed` group in [`.changeset/config.json`](./.changeset/config.json)). Private packages (the examples) are never versioned or published. `workspace:` ranges are replaced with real versions when publishing (Changesets publishes with `pnpm publish`).

### Changesets

Every user-facing change (a fix, a feature, a breaking change in any published package) adds a changeset in the same pull request:

```bash
pnpm changeset            # pick the packages and the bump type, write a summary for the changelog
```

This writes a Markdown file under `.changeset/`; commit it with the change. Internal changes (tests, tooling, docs that do not ship) need none. Because the packages are fixed, the highest bump among the pending changesets applies to all ten. `pnpm changeset status --verbose` shows what the next version would be.

### Beta releases (prerelease mode)

The repository is in prerelease mode with the tag `beta` ([`.changeset/pre.json`](./.changeset/pre.json)): versions are `0.9.0-beta.N` and they are published under the npm dist-tag `beta`, so `latest` keeps pointing at the last stable release. Betas are cut from `main`; the previous stable line is maintained on the `0.8.x` branch.

The manifests already carry `0.9.0-beta.0`, which is not on npm yet, so the first release only publishes:

```bash
pnpm release              # build, then changeset publish: every package whose version is not on npm, under the beta tag
git push --follow-tags    # push the release tags (@ainetwork/adk@0.9.0-beta.0, ...)
```

Each later beta, with one or more changesets merged on `main`, a clean working tree and `npm whoami` working:

```bash
pnpm version-packages     # changeset version: every package to the next beta (0.9.0-beta.1, ...), changelogs, lockfile
git add -A && git commit -m "chore(release): version packages"
pnpm release              # build, then publish the new versions under the beta tag and create the git tags
git push --follow-tags
```

-   Use `pnpm version-packages`, not `pnpm version`: `version` is a built-in pnpm command and does not run the script.
-   `changeset publish` does not commit or push; it creates one annotated tag per package (`<package>@<version>`) locally.
-   In prerelease mode the consumed changesets move to `.changeset/pre/`; commit them, they become the changelog of the final release.
-   If a publish fails part-way, fix the cause and run `pnpm release` again: it publishes only the versions that are missing from npm.
-   `pnpm changeset publish-plan` lists what `pnpm release` would publish, and under which dist-tag, without publishing.

### Leaving prerelease mode (0.9.0)

```bash
pnpm changeset pre exit   # mark the end of prerelease mode in .changeset/pre.json
pnpm version-packages     # every package to 0.9.0; the beta changesets are folded into the changelog
git add -A && git commit -m "chore(release): version packages"
pnpm release              # publishes 0.9.0 under latest
git push --follow-tags
```

To start the next beta line later, run `pnpm changeset pre enter beta` and commit `.changeset/pre.json`.

## License

MIT
