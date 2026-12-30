# @ainetwork/adk-provider-artifact-localdisk

Local-disk artifact store for AIN-ADK: the artifact counterpart of the in-memory memory provider, for local development and simple single-node deployments.

```ts
import { ArtifactModule } from "@ainetwork/adk/modules";
import { LocalDiskArtifactStore } from "@ainetwork/adk-provider-artifact-localdisk";

const artifactModule = new ArtifactModule(
	new LocalDiskArtifactStore({ baseDir: "./artifacts" }),
);
```

## Shared drive

Agents pointed at the same directory with `shared: true` exchange files over A2A as `file://` links instead of sending bytes or text:

```ts
new LocalDiskArtifactStore({ baseDir: "/path/to/shared-artifacts", shared: true });
```

Links never expire and anyone with access to the directory can read them. Use a real storage provider when agents run on different machines.
