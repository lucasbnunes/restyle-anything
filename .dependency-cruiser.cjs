/**
 * Package boundary rules for the Restyle Anything monorepo.
 *
 * `packages/shared` is the only package both applications may import. The
 * extension and MCP server communicate at runtime over the WebSocket protocol
 * defined in `packages/shared`; they must never import each other's code.
 *
 * Local feedback lives in `biome.json` (`noRestrictedImports` overrides) and
 * mirrors the forbidden edges below. When this matrix changes, update both
 * files.
 *
 * @type {import("dependency-cruiser").IConfiguration}
 */
module.exports = {
	forbidden: [
		{
			name: "extension-cannot-import-mcp-server",
			comment:
				"The Chrome extension must not import MCP server code. Share contracts through @restyle-anything/shared or the WebSocket protocol instead.",
			severity: "error",
			from: { path: "^packages/extension/" },
			to: { path: "^packages/mcp-server/" },
		},
		{
			name: "mcp-server-cannot-import-extension",
			comment:
				"The MCP server must not import Chrome extension code. Share contracts through @restyle-anything/shared or the WebSocket protocol instead.",
			severity: "error",
			from: { path: "^packages/mcp-server/" },
			to: { path: "^packages/extension/" },
		},
		{
			name: "shared-cannot-import-applications",
			comment:
				"@restyle-anything/shared is platform-neutral and bundled into both apps. It must not import the extension or MCP server.",
			severity: "error",
			from: { path: "^packages/shared/" },
			to: { path: "^packages/(extension|mcp-server)/" },
		},
		{
			name: "not-to-unresolvable",
			comment:
				"Every dependency must resolve. This also rejects deep imports blocked by a workspace package's exports map, such as @restyle-anything/shared/src/*.",
			severity: "error",
			from: {},
			to: { couldNotResolve: true },
		},
		{
			name: "only-shared-public-entry",
			comment:
				"Consumers must import @restyle-anything/shared through its public entry point, not internal source files.",
			severity: "error",
			from: { pathNot: "^packages/shared/" },
			to: {
				path: "^packages/shared/",
				pathNot: "^packages/shared/(src/index|dist/index\\.d)\\.ts$",
			},
		},
	],
	options: {
		doNotFollow: {
			path: "node_modules",
		},
		// Include type-only imports so forbidden boundaries are enforced for
		// `import type` as well as runtime imports.
		tsPreCompilationDeps: true,
		exclude: {
			path: "(^|/)(dist|release|temp)(/|$)",
		},
		// Resolve the workspace package through its package.json `exports`
		// map so imports of @restyle-anything/shared are seen as edges into
		// packages/shared, not as unresolved npm dependencies.
		enhancedResolveOptions: {
			exportsFields: ["exports"],
			conditionNames: ["import", "require", "node", "default"],
		},
	},
};
