import type { IArtifactStore } from "./base.artifact.js";

export type ArtifactModuleOptions = {
	/** Maximum upload size in bytes. Unlimited when unset. */
	maxSizeBytes?: number;
	/** Allowed upload mime types; supports "type/*" wildcards. All allowed when unset. */
	allowedMimeTypes?: string[];
	/**
	 * Origins (e.g. "https://bucket.s3.amazonaws.com") whose share URLs this
	 * agent may fetch when a peer agent sends a file by link. Peer-supplied
	 * URLs from any other origin are never fetched. None trusted when unset.
	 */
	trustedShareOrigins?: string[];
	/**
	 * Tool text results longer than this many characters are saved as a file
	 * (CSV for tabular data) and the model gets a preview. Default 20,000.
	 */
	inlineResultMaxChars?: number;
	/**
	 * How many characters of one file's text the model reads (uploads, files
	 * received by link, tool results saved as files). A file within this
	 * budget is read whole; a longer one is cut with a marker. Size it to the
	 * model's context window. Default 100,000.
	 */
	modelTextMaxChars?: number;
};

export class ArtifactModule {
	private artifactStore: IArtifactStore;
	private options: ArtifactModuleOptions;

	constructor(
		artifactStore: IArtifactStore,
		options: ArtifactModuleOptions = {},
	) {
		this.artifactStore = artifactStore;
		this.options = options;
	}

	public getStore(): IArtifactStore {
		return this.artifactStore;
	}

	public getOptions(): ArtifactModuleOptions {
		return this.options;
	}
}
