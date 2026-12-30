import type {
	A2AModule,
	ArtifactModule,
	AuthModule,
	MCPModule,
	MemoryModule,
	ModelModule,
	ToolModule,
} from "@/modules";

export interface AgentModules {
	modelModule: ModelModule;
	memoryModule: MemoryModule;
	authModule?: AuthModule;
	artifactModule?: ArtifactModule;
	a2aModule?: A2AModule;
	mcpModule?: MCPModule;
	toolModule?: ToolModule;
}

let _modules: AgentModules | null = null;

export function setModules(modules: AgentModules): void {
	_modules = modules;
}

export function getModules(): AgentModules {
	if (!_modules) {
		throw new Error("Modules not initialized. AINAgent must be created first.");
	}
	return _modules;
}

export function getModelModule(): ModelModule {
	return getModules().modelModule;
}

export function getMemoryModule(): MemoryModule {
	return getModules().memoryModule;
}

export function getAuthModule(): AuthModule | undefined {
	return getModules().authModule;
}

export function getArtifactModule(): ArtifactModule | undefined {
	return getModules().artifactModule;
}

export function getA2AModule(): A2AModule | undefined {
	return getModules().a2aModule;
}

export function getMCPModule(): MCPModule | undefined {
	return getModules().mcpModule;
}

export function getToolModule(): ToolModule | undefined {
	return getModules().toolModule;
}
