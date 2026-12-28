# AI Network Agent Development Kit

This repository holds the AI Network Agent Development Kit (`@ainetwork/adk`) and its official provider packages, which connect ADK agents to model APIs, memory stores and identity providers. It is a [pnpm workspace](https://pnpm.io/workspaces); releases are made with [Changesets](https://github.com/changesets/changesets), with all packages in one fixed group, so they always share one version.

The SDK documentation, including the [0.9 migration notes](./packages/adk/README.md#migrating-to-090-beta), is in [`packages/adk/README.md`](./packages/adk/README.md).

## Packages

| Package | Path | Description |
| --- | --- | --- |
| `@ainetwork/adk` | [`packages/adk`](./packages/adk/) | The SDK: agent server, intent routing, tool loop, MCP and A2A connectors, module interfaces |
| `@ainetwork/adk-provider-model-azure` | [`packages/providers/models/azure`](./packages/providers/models/azure/) | Azure OpenAI models |
| `@ainetwork/adk-provider-model-gemini` | [`packages/providers/models/gemini`](./packages/providers/models/gemini/) | Google Gemini models |
| `@ainetwork/adk-provider-memory-mongodb` | [`packages/providers/memory/mongodb`](./packages/providers/memory/mongodb/) | Persistent memory in MongoDB |
| `@ainetwork/adk-provider-memory-inmemory` | [`packages/providers/memory/inmemory`](./packages/providers/memory/inmemory/) | Non-persistent in-memory store for agent state and conversation history |
| `@ainetwork/adk-provider-artifact-localdisk` | [`packages/providers/artifacts/localdisk`](./packages/providers/artifacts/localdisk/) | Local-disk artifact store; a directory shared between agents works as a shared drive for exchanging files by link |
| `@ainetwork/adk-provider-auth-m365` | [`packages/providers/auth/m365`](./packages/providers/auth/m365/) | Microsoft 365 (Entra ID) token authentication |
| `@ainetwork/adk-provider-auth-google` | [`packages/providers/auth/google`](./packages/providers/auth/google/) | Google identity token authentication |
| `@ainetwork/adk-provider-auth-firebase` | [`packages/providers/auth/firebase`](./packages/providers/auth/firebase/) | Firebase authentication |
| `@ainetwork/adk-provider-auth-next` | [`packages/providers/auth/next`](./packages/providers/auth/next/) | Verifies NextAuth (HS256) session JWTs issued by a Next.js frontend |
| `@ainetwork/adk-provider-authz-mongodb` | [`packages/providers/authz/mongodb`](./packages/providers/authz/mongodb/) | MongoDB-backed authorization (RBAC) |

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

### Layout

```
packages/adk/                        @ainetwork/adk: src/, tests/
packages/providers/<kind>/<name>/    @ainetwork/adk-provider-<kind>-<name>: index.ts, tests/
packages/providers/tsconfig.json     base tsconfig every provider extends
packages/providers/jest.config.cjs   one Jest config for every provider's tests/
.changeset/                          release configuration and pending changesets
```

There is one lockfile, `pnpm-lock.yaml` at the root. Providers depend on the SDK with `workspace:^`, so they always build and test against the SDK in this checkout.

### Commands

Run from the repository root:

```bash
pnpm install
pnpm build            # Build every package with tsup; the SDK is built before the providers
pnpm test             # SDK tests, then provider tests (Jest)
pnpm test:adk         # SDK tests only
pnpm test:providers   # Build the SDK, then provider tests only
pnpm lint             # Biome check of packages/adk/src
pnpm lint:write       # Check and auto-fix
pnpm clean            # Remove build output
```

One package or one test file:

```bash
pnpm --filter @ainetwork/adk test tests/path/to/file.test.ts
pnpm test:providers packages/providers/models/azure
pnpm --filter @ainetwork/adk-provider-model-azure... build   # the trailing ... also builds the SDK it depends on
```

-   Providers import the SDK through its built output (`packages/adk/dist`). After changing SDK source, rebuild the SDK before building or testing a provider; `pnpm build` and `pnpm test:providers` do this. Building a single provider without the trailing `...` fails on a tree where the SDK has not been built.
-   The provider packages are not linted yet: `pnpm lint` covers only the SDK.
-   A husky pre-commit hook runs `pnpm lint`, `pnpm build` and `pnpm test`.

### Adding a provider package

A provider lives in `packages/providers/<kind>/<name>`, where `<kind>` is `models`, `memory`, `auth` or `authz`. The workspace picks up any folder at that depth; no root configuration changes.

1.  **Copy the closest existing provider** of the same kind (for example `packages/providers/models/azure`) and keep `package.json`, `tsconfig.json`, `tsup.config.ts`, `index.ts` and `tests/`.
2.  **Edit `package.json`:**
    -   `name`: `@ainetwork/adk-provider-<kind>-<name>`, with the kind in the singular for models (`adk-provider-model-<name>`).
    -   `version`: the version the other packages currently have. All packages share one version.
    -   Set `description`, and `directory` in `repository` and `homepage` to the new folder.
    -   Keep `files` (`dist`, `README.md`, `LICENSE`), the `exports` map, `publishConfig.access: "public"`, and `@ainetwork/adk` as `workspace:^` in both `peerDependencies` and `devDependencies`.
    -   Replace `dependencies` with what the new provider needs.
3.  **Implement the module** in `index.ts` against the SDK's interfaces:

    | Kind | Implements | Reference |
    | --- | --- | --- |
    | `models` | `BaseModel` (`@ainetwork/adk/modules`) | [`models/azure`](./packages/providers/models/azure/) |
    | `memory` | `IMemory` and the per-domain memory interfaces | [`memory/inmemory`](./packages/providers/memory/inmemory/) |
    | `auth` | `AuthModule` (`@ainetwork/adk/modules`) | [`auth/next`](./packages/providers/auth/next/) |
    | `authz` | `AuthzConfig` (`@ainetwork/adk/types/authz`) | [`authz/mongodb`](./packages/providers/authz/mongodb/) |

4.  **Add tests** as `tests/*.test.ts`. The shared Jest config finds them; no per-package Jest config is needed.
5.  **Write a `README.md`** in the package folder and copy the root `LICENSE` next to it. Both are published with the package.
6.  **Install, build and test:**

    ```bash
    pnpm install
    pnpm --filter @ainetwork/adk-provider-<kind>-<name>... build
    pnpm test:providers packages/providers/<kind>/<name>
    ```

7.  **Add the package to the table** under [Packages](#packages).
8.  **Add a changeset** (`pnpm changeset`, bump type `minor`) that selects the new package. The fixed group in `.changeset/config.json` matches `@ainetwork/*`, so the package joins the shared version without a configuration change. Its first publish creates a new package on npm, which needs permission to create packages in the `@ainetwork` scope.

## Releasing

All published packages are versioned and published together: they form one [Changesets](https://github.com/changesets/changesets) `fixed` group ([`.changeset/config.json`](./.changeset/config.json)) and always share one version. Releases are run by hand from `main`; there is no release automation.

| Step | Command | What it does |
| --- | --- | --- |
| Record a change | `pnpm changeset` | Writes a changeset file under `.changeset/`; committed with the change |
| Version | `pnpm version-packages` | Consumes the pending changesets: bumps every package, writes the changelogs, updates the lockfile |
| Publish | `pnpm release` | Builds, then publishes every version that is not on npm yet and creates the git tags |

### Changesets

Every user-facing change to a published package (a fix, a feature, a breaking change) adds a changeset in the same pull request:

```bash
pnpm changeset            # pick the packages and the bump type, write a summary for the changelog
```

-   Changes that do not ship (tests, tooling, repository docs) need no changeset.
-   **Bump types while the version is 0.x:** `patch` for fixes, `minor` for features and for breaking changes. Do not pick `major`: it moves every package to 1.0.0.
-   Because the packages are fixed, the highest bump among the pending changesets applies to all of them.
-   `pnpm changeset status --verbose` shows what the next version would be.

### Before publishing

-   Be on `main`, up to date with `origin/main`, with a clean working tree. `changeset publish` does not check any of this itself.
-   Be logged in to npm (`npm whoami`) with publish rights on every `@ainetwork/adk*` package.
-   With two-factor authentication, pass a one-time code: `pnpm release --otp 123456`.
-   `pnpm changeset publish-plan` lists what would be published, and under which dist-tag, without publishing.

### Beta releases (prerelease mode)

The repository is in prerelease mode with the tag `beta` ([`.changeset/pre.json`](./.changeset/pre.json)). Versions are `0.9.0-beta.N` and are published under the npm dist-tag `beta`, so `latest` keeps pointing at the last stable release.

**First beta.** The manifests already carry `0.9.0-beta.0`, which is not on npm yet, so there is nothing to version:

```bash
pnpm release              # build, then publish every package under the beta tag
git push --follow-tags    # push the release tags
```

**Each later beta**, once one or more changesets are on `main`:

```bash
git switch -c chore/release
pnpm version-packages     # every package to the next beta (0.9.0-beta.1, ...), changelogs, lockfile
git add -A && git commit -m "chore(release): version packages"
# open a pull request and merge it, then on an up-to-date main:
pnpm release
git push --follow-tags
```

-   Use `pnpm version-packages`, not `pnpm version`: `version` is a built-in pnpm command and does not run the script.
-   In prerelease mode the consumed changesets move to `.changeset/pre/`; commit them. They become the changelog of the final release.
-   If a publish fails part-way, fix the cause and run `pnpm release` again: it publishes only the versions missing from npm.
-   The first beta has no changelog entry; changelogs start with the first versioned release.

### Leaving prerelease mode (0.9.0)

```bash
git switch -c chore/release
pnpm changeset pre exit   # mark the end of prerelease mode in .changeset/pre.json
pnpm version-packages     # every package to 0.9.0; the beta changesets are folded into the changelog
git add -A && git commit -m "chore(release): version packages"
# open a pull request and merge it, then on an up-to-date main:
pnpm release              # publishes 0.9.0 under latest
git push --follow-tags
```

To start the next beta line later, run `pnpm changeset pre enter beta` and commit `.changeset/pre.json`.

After 0.9.0 is released the `beta` dist-tag keeps pointing at the last beta until the next beta is published. `npm dist-tag rm <package> beta` removes it, per package.

### Tags

`changeset publish` creates one annotated git tag per package and release, named `<package>@<version>` (for example `@ainetwork/adk@0.9.0-beta.0`). It does not commit or push. Releases up to 0.8.x are tagged with the bare version (`0.8.10`).

### The 0.8.x line

0.8.x is maintained outside this release flow, with the tooling it was released with:

-   the SDK on the `0.8.x` branch of this repository (release-it);
-   the providers on the `0.8.x` branch of [`ain-adk-providers`](https://github.com/ainetwork-ai/ain-adk-providers) (lerna), where they lived before 0.9.

Both publish under `latest` by default. Once 0.9.0 is on `latest`, a later 0.8 patch must be published under another dist-tag (release-it: `--npm.tag=<tag>`; lerna: `--dist-tag <tag>`), or it takes `latest` back from 0.9.

## License

MIT
