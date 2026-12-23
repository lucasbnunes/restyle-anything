<!-- markdownlint-disable MD033 -->
<div align="center">

<img src="./packages/extension/public/icons/icon-128.png" alt="Restyle Anything" align="center" height="72" />

# Restyle Anything

[![CI](https://img.shields.io/github/actions/workflow/status/lucasbnunes/restyle-anything/ci.yml?style=flat-square&label=CI)](https://github.com/lucasbnunes/restyle-anything/actions)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-3c873a?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Chrome](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?style=flat-square&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop)
[![MCP](https://img.shields.io/badge/Model_Context_Protocol-stdio-black?style=flat-square)](https://modelcontextprotocol.io)

**Let an AI agent restyle any web page — and keep your changes.**

[Overview](#overview) • [How it works](#how-it-works) • [Get started](#get-started) • [MCP tools](#mcp-tools) • [Configuration](#configuration) • [Development](#development) • [Troubleshooting](#troubleshooting)

</div>

## Overview

Restyle Anything is a Chrome Manifest V3 extension paired with a [Model Context Protocol](https://modelcontextprotocol.io) server. You ask an MCP-capable agent to restyle a web page; the agent writes CSS rules through the server, checks the result with live page inspection and screenshots, and iterates until the design is right.

The result is not a throwaway screenshot edit. Rules persist on disk, match by URL pattern, and are injected into every matching page on subsequent visits — with or without the agent, the server, or even a network connection.

```mermaid
flowchart LR
    A[MCP client<br/>AI agent] <-->|stdio| B[MCP server<br/>rules + history]
    B <-->|WebSocket<br/>127.0.0.1:43120| C[Chrome extension<br/>MV3]
    C -->|inject &lt;style&gt;| D[Web pages]
```

### Features

- **Persistent CSS rules** — rules live in `~/.restyle-anything/` as editable stylesheet files, with up to 20 tracked revisions and revert support.
- **Live sync, no reloads** — committed changes hot-reload already-open pages; a localStorage startup cache prevents flashes of unstyled content.
- **Agent preview loop** — `preview_rule` applies ephemeral CSS for a quick look, while `inspect_dom`, `get_computed_styles`, and `capture_screenshot` close the feedback loop.
- **Full manual control** — edit rules in the Side Panel with a CodeMirror CSS editor and live preview, toggle per-rule or per-site from the popup, and pause injection per origin from a floating in-page control.
- **Works offline** — the extension keeps a synchronized replica and reconciles automatically on reconnect; deleted rules stay deleted via tombstones.
- **Multi-session safe** — several MCP clients share one leader server with follower forwarding and automatic failover.

## How it works

The repository is an npm-workspaces monorepo with three packages:

| Package                                        | Purpose                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [`packages/shared`](./packages/shared)         | Rule schema, URL pattern matching, cascade ordering, and WebSocket contracts shared by both sides.                       |
| [`packages/extension`](./packages/extension)   | Chrome MV3 extension: `document_start` CSS injector, background sync service worker, popup, and Side Panel rule manager. |
| [`packages/mcp-server`](./packages/mcp-server) | MCP server (stdio) with rule storage, file watcher, and a loopback WebSocket bridge to the extension.                    |

The flow end to end:

1. The agent calls a rule tool on the MCP server. The server validates the rule and commits it atomically to `rules.json` plus a stylesheet file under `styles/`.
2. The server broadcasts the commit over a loopback WebSocket bridge (`127.0.0.1:43120`).
3. The extension reconciles its `chrome.storage.local` replica and injects the matching CSS into open pages as `<style>` elements, in a deterministic cascade order.
4. Rule matching uses five pattern types (`exact`, `prefix`, `glob`, `urlpattern`, `regex`); invalid patterns fail closed instead of matching everything.
5. When the leader server exits, other MCP processes elect a replacement; when the extension is offline, it keeps applying its replica and uploads local edits on reconnect.

## Get started

### Prerequisites

- [Node.js](https://nodejs.org) 22 or later (CI runs on Node 24)
- [Google Chrome](https://www.google.com/chrome/) or another Chromium browser with extension developer mode
- An MCP-capable client (CLI agent, IDE, or desktop app) that can launch a stdio server

### Install and build

```bash
git clone https://github.com/lucasbnunes/restyle-anything.git
cd restyle-anything
npm install
npm run build
```

This builds all three workspaces. The extension output lands in `packages/extension/dist`, and the server bundle in `packages/mcp-server/dist/index.js`.

### Load the extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `packages/extension/dist`.

The extension starts in local mode. The toolbar popup shows **Offline — Local Mode** until the MCP server connects.

### Connect your agent

Add the server to your MCP client configuration. The exact location depends on the client; most use a JSON block like this:

```json
{
	"mcpServers": {
		"restyle-anything": {
			"command": "node",
			"args": [
				"/absolute/path/to/restyle-anything/packages/mcp-server/dist/index.js"
			]
		}
	}
}
```

The server speaks MCP over stdio, so no port or URL configuration is needed for the client.

> [!TIP]
> On startup the server prints the storage path it uses to stderr, so you can confirm where your rules will live (see [Configuration](#configuration)). To check the connection without an agent, run `node packages/mcp-server/dist/index.js` and watch the popup badge switch to **Connected**.

### Try it

1. Open any web page. The extension injects CSS for matching rules; with none yet, nothing changes.
2. Ask your agent something like: _"Make_ `example.com` _more readable by using a monospace font and increasing the text size"_
3. Watch the page restyle instantly. Open the popup to see the rule listed, or the Side Panel to edit the CSS by hand.
4. Close Chrome, reopen it, and revisit the page — the restyled page is still there.

## MCP tools

### Rule tools

| Tool             | Description                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `list_rules`     | List all rules with match metadata.                                                               |
| `get_rule`       | Read one rule with its CSS and revisions.                                                         |
| `upsert_rule`    | Create or fully update a rule.                                                                    |
| `patch_rule_css` | Apply ordered, exact-match search-and-replace edits to a rule's CSS.                              |
| `toggle_rule`    | Enable or disable a rule without touching its CSS.                                                |
| `delete_rule`    | Delete a rule (tombstoned so it cannot resurrect from a stale replica).                           |
| `revert_rule`    | Roll a rule back to a previous revision.                                                          |
| `preview_rule`   | Apply ephemeral CSS on a connected page without saving — perfect for iterating before committing. |

### Browser tools

| Tool                  | Description                                                                          |
| --------------------- | ------------------------------------------------------------------------------------ |
| `list_tabs`           | List open browser tabs.                                                              |
| `inspect_dom`         | Read a pruned DOM outline of a tab (tags, ids, classes, ARIA roles, text).           |
| `get_computed_styles` | Read computed styles for up to 10 elements matching a selector, with bounding rects. |
| `capture_screenshot`  | Capture the visible tab as a PNG, optionally with restyle CSS suppressed.            |

Browser tools require the extension to be running and connected. The `tabId` argument is optional everywhere and defaults to the active tab.

## Configuration

| Setting         | Default                | Override                                                                         |
| --------------- | ---------------------- | -------------------------------------------------------------------------------- |
| Data directory  | `~/.restyle-anything/` | `RESTYLE_DATA_DIR` env var, or `--data-dir <path>` CLI flag (highest precedence) |
| Bridge endpoint | `127.0.0.1:43120`      | Fixed — loopback only, not configurable                                          |

Inside the data directory you will find:

```
~/.restyle-anything/
├── rules.json      # rule metadata, index of record
├── styles/         # one editable CSS file per rule (external edits become new revisions)
└── history/        # up to 20 revisions per rule
```

> [!IMPORTANT]
> **Breaking change from the previous name.** The server ignores the legacy data directory from before the rename rather than migrating it, so rules saved there do not carry over. To keep them, move the directory to `~/.restyle-anything/` or point `RESTYLE_DATA_DIR` / `--data-dir` at it.

> [!NOTE]
> The bridge accepts WebSocket connections from `chrome-extension://` origins only and rejects requests from web origins, so pages cannot read or write your rules.

## Development

```bash
npm run dev               # Vite dev server with extension HMR (popup, side panel, UI)
npm run build             # Build all workspaces (extension output: packages/extension/dist)
npm test                  # Vitest across shared, extension, and mcp-server projects
npm run typecheck         # TypeScript project references, strict mode
npm run check             # Biome lint and format (writes fixes)
npm run check:boundaries  # Validate monorepo package boundaries (dependency-cruiser)
```

CI runs `biome ci`, `typecheck`, `check:boundaries`, `test`, and `build` on every push and pull request ([workflow](./.github/workflows/ci.yml)).

Feature work follows a spec-driven process: each capability has a requirement spec under [`openspec/specs/`](./openspec/specs), and proposals for changes live in [`openspec/changes/`](./openspec/changes).

## Troubleshooting

**The popup shows "Offline — Local Mode"**

The extension cannot reach the bridge at `127.0.0.1:43120`. Make sure the MCP server is running (start your MCP client, or run `node packages/mcp-server/dist/index.js`). Use the popup's **Reconnect** button once it is up. Local mode is safe meanwhile — rules you already have keep applying.

**Port 43120 is already in use**

That instance is the leader. A second MCP process automatically becomes a follower and forwards its tool calls to the leader, so nothing needs fixing unless the port is held by an unrelated process.

**A rule does not apply to a page**

Check the Side Panel: the rule must be enabled, its URL pattern must match the page (pattern types: `exact`, `prefix`, `glob`, `urlpattern`, `regex`), and the origin must not be paused. Pauses set from the floating in-page control or the popup suppress all rules for that site.

**Edits made in the Side Panel do not reach the server**

Revert and Undo require a leader connection. Other edits are stored locally and upload automatically once the extension reconnects; if they conflict with newer server changes, the most recent `updatedAt` wins.
