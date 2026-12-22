import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StyleRule } from "@restyle-anything/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withCssRevision } from "../src/revisions.js";
import {
	encodeRuleId,
	nodeFileSystem,
	RuleStorage,
	type RuleStorageFileSystem,
} from "../src/storage.js";
import { StylesheetWatcher } from "../src/watcher.js";
import {
	createTempDir,
	createTestRule,
	delay,
	removeTempDir,
	waitFor,
} from "./helpers.js";

const readFileHook = vi.hoisted(() => ({
	current: undefined as
		| ((
				realReadFile: typeof import("node:fs/promises").readFile,
				path: Parameters<typeof import("node:fs/promises").readFile>[0],
				encoding: Parameters<typeof import("node:fs/promises").readFile>[1],
		  ) => Promise<string>)
		| undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (
			path: Parameters<typeof actual.readFile>[0],
			encoding?: Parameters<typeof actual.readFile>[1],
		) => {
			if (readFileHook.current !== undefined && encoding !== undefined) {
				return readFileHook.current(actual.readFile, path, encoding);
			}
			return actual.readFile(path, encoding as never);
		},
	};
});

const temporaryDirectories: string[] = [];
const runningWatchers: StylesheetWatcher[] = [];

afterEach(async () => {
	readFileHook.current = undefined;
	await Promise.all(runningWatchers.splice(0).map((watcher) => watcher.stop()));
	await Promise.all(temporaryDirectories.splice(0).map(removeTempDir));
});

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await createTempDir(prefix);
	temporaryDirectories.push(directory);
	return directory;
}

async function startWatcher(options: {
	stylesDir: string;
	lookupRule: (ruleId: string) => StyleRule | undefined;
	onExternalEdit: (edit: { ruleId: string; css: string }) => void;
	onExternalDelete?: (ruleId: string) => void;
	debounceMs?: number;
}): Promise<StylesheetWatcher> {
	const watcher = new StylesheetWatcher({
		...options,
		debounceMs: options.debounceMs ?? 40,
	});
	await watcher.start();
	runningWatchers.push(watcher);
	return watcher;
}

describe("StylesheetWatcher", () => {
	it("reports one genuine external edit with normalized content", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
		});

		await writeFile(stylesheet, "body {\r\n\tcolor: blue;\r\n}", "utf8");
		await waitFor(() => onExternalEdit.mock.calls.length > 0);

		expect(onExternalEdit).toHaveBeenCalledTimes(1);
		expect(onExternalEdit).toHaveBeenCalledWith({
			ruleId: rule.id,
			css: "body {\n\tcolor: blue;\n}",
		});
	});

	it("ignores an event whose content equals the in-memory rule", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
		});

		await writeFile(stylesheet, rule.css, "utf8");
		await delay(300);

		expect(onExternalEdit).not.toHaveBeenCalled();
	});

	it("collapses duplicate events into one callback", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
			debounceMs: 200,
		});

		await writeFile(stylesheet, "body { color: teal; }", "utf8");
		await delay(5);
		await writeFile(stylesheet, "body { color: teal; }", "utf8");
		await waitFor(() => onExternalEdit.mock.calls.length > 0);
		await delay(300);

		expect(onExternalEdit).toHaveBeenCalledTimes(1);
		expect(onExternalEdit).toHaveBeenCalledWith({
			ruleId: rule.id,
			css: "body { color: teal; }",
		});
	});

	it("collapses a follow-up edit arriving after write-finish stability within the debounce window", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
			debounceMs: 200,
		});

		await writeFile(stylesheet, "body { color: amber; }", "utf8");
		// Lands past awaitWriteFinish stability (50 ms) while still inside the
		// 200 ms debounce window.
		await delay(75);
		await writeFile(stylesheet, "body { color: crimson; }", "utf8");
		await waitFor(() => onExternalEdit.mock.calls.length > 0);
		await delay(300);

		expect(onExternalEdit).toHaveBeenCalledTimes(1);
		expect(onExternalEdit).toHaveBeenCalledWith({
			ruleId: rule.id,
			css: "body { color: crimson; }",
		});
	});

	it("does not report an edit while a rewrite is held mid-write, then commits the final content once", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
		});

		// Truncate in place and hold the handle open past the debounce (and
		// past the empty-read retry), so the file is empty mid-rewrite.
		const handle = await open(stylesheet, "w");
		try {
			await delay(300);
			expect(onExternalEdit).not.toHaveBeenCalled();

			await handle.writeFile("body { color: navy; }");
		} finally {
			await handle.close();
		}
		await waitFor(() => onExternalEdit.mock.calls.length > 0);
		await delay(200);

		expect(onExternalEdit).toHaveBeenCalledTimes(1);
		expect(onExternalEdit).toHaveBeenCalledWith({
			ruleId: rule.id,
			css: "body { color: navy; }",
		});
	});

	it("suppresses internal storage commits and still reports later external edits", async () => {
		const dataDir = await temporaryDirectory("restyle-watch-");
		const storage = await RuleStorage.open({ dataDir });
		const rule = createTestRule();
		const added = await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});
		expect(added.ok).toBe(true);

		const onExternalEdit = vi.fn();
		const watcher = await startWatcher({
			stylesDir: storage.stylesDir,
			lookupRule: (ruleId) => storage.getRule(ruleId),
			onExternalEdit,
		});
		storage.subscribeStylesheetPlans((stylesheets) => {
			for (const stylesheet of stylesheets) {
				watcher.markExpected(stylesheet.path, stylesheet.css);
			}
		});

		const updated = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: orange; }", { now: 2_000 }),
			);
			return next;
		});
		expect(updated.ok).toBe(true);
		await delay(300);
		expect(onExternalEdit).not.toHaveBeenCalled();

		await writeFile(
			storage.stylesheetPath(rule.id),
			"body { color: green; }",
			"utf8",
		);
		await waitFor(() => onExternalEdit.mock.calls.length > 0);
		expect(onExternalEdit).toHaveBeenCalledTimes(1);
		expect(onExternalEdit).toHaveBeenCalledWith({
			ruleId: rule.id,
			css: "body { color: green; }",
		});
	});

	it("suppresses an internal commit whose tail stalls past the watcher settle", async () => {
		const dataDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		let stallCommitTail = false;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			rename: async (from, to) => {
				if (stallCommitTail && to.startsWith(join(dataDir, "history"))) {
					await delay(400);
				}
				await nodeFileSystem.rename(from, to);
			},
		};
		const storage = await RuleStorage.open({ dataDir, fileSystem });
		await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});

		const onExternalEdit = vi.fn();
		const watcher = await startWatcher({
			stylesDir: storage.stylesDir,
			lookupRule: (ruleId) => storage.getRule(ruleId),
			onExternalEdit,
		});
		storage.subscribeStylesheetPlans((stylesheets) => {
			for (const stylesheet of stylesheets) {
				watcher.markExpected(stylesheet.path, stylesheet.css);
			}
		});

		stallCommitTail = true;
		const updated = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: orange; }", { now: 2_000 }),
			);
			return next;
		});
		stallCommitTail = false;

		expect(updated.ok).toBe(true);
		await delay(200);
		expect(onExternalEdit).not.toHaveBeenCalled();
		expect(storage.getRule(rule.id)?.css).toBe("body { color: orange; }");
		expect(storage.getRule(rule.id)?.version).toBe(2);
		expect(await storage.readStylesheet(rule.id)).toBe(
			"body { color: orange; }",
		);
		expect(await storage.readHistorySnapshot(rule.id, 2)).toBe(
			"body { color: orange; }",
		);
	});

	it("suppresses rapid successive internal commits when the second commit tail stalls", async () => {
		const dataDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		let stallSecondCommitTail = false;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			rename: async (from, to) => {
				if (stallSecondCommitTail && to.startsWith(join(dataDir, "history"))) {
					await delay(400);
				}
				await nodeFileSystem.rename(from, to);
			},
		};
		const storage = await RuleStorage.open({ dataDir, fileSystem });
		await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});

		const onExternalEdit = vi.fn();
		const watcher = await startWatcher({
			stylesDir: storage.stylesDir,
			lookupRule: (ruleId) => storage.getRule(ruleId),
			onExternalEdit,
		});
		storage.subscribeStylesheetPlans((stylesheets) => {
			for (const stylesheet of stylesheets) {
				watcher.markExpected(stylesheet.path, stylesheet.css);
			}
		});

		const first = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: orange; }", { now: 2_000 }),
			);
			return next;
		});
		expect(first.ok).toBe(true);

		stallSecondCommitTail = true;
		const second = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: purple; }", { now: 3_000 }),
			);
			return next;
		});
		stallSecondCommitTail = false;

		expect(second.ok).toBe(true);
		await delay(200);
		expect(onExternalEdit).not.toHaveBeenCalled();
		expect(storage.getRule(rule.id)?.css).toBe("body { color: purple; }");
		expect(storage.getRule(rule.id)?.version).toBe(3);
	});

	it("does not clear an in-flight commit expectation when an earlier identical-content write settles", async () => {
		const dataDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		let stallCommitTail = false;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			rename: async (from, to) => {
				if (stallCommitTail && to.startsWith(join(dataDir, "history"))) {
					await delay(400);
				}
				await nodeFileSystem.rename(from, to);
			},
		};
		const storage = await RuleStorage.open({ dataDir, fileSystem });
		await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});

		const onExternalEdit = vi.fn();
		const watcher = await startWatcher({
			stylesDir: storage.stylesDir,
			lookupRule: (ruleId) => storage.getRule(ruleId),
			onExternalEdit,
		});
		storage.subscribeStylesheetPlans((stylesheets) => {
			for (const stylesheet of stylesheets) {
				watcher.markExpected(stylesheet.path, stylesheet.css);
			}
		});

		await writeFile(storage.stylesheetPath(rule.id), rule.css, "utf8");
		stallCommitTail = true;
		const updated = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: teal; }", { now: 2_000 }),
			);
			return next;
		});
		stallCommitTail = false;

		expect(updated.ok).toBe(true);
		await delay(200);
		expect(onExternalEdit).not.toHaveBeenCalled();
		expect(storage.getRule(rule.id)?.css).toBe("body { color: teal; }");
		expect(storage.getRule(rule.id)?.version).toBe(2);
	});

	it("reports a genuine external edit after a failed internal commit", async () => {
		const dataDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		let failIndex = false;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			rename: async (from, to) => {
				if (failIndex && to.endsWith("rules.json")) {
					throw new Error("injected index rename failure");
				}
				await nodeFileSystem.rename(from, to);
			},
		};
		const storage = await RuleStorage.open({ dataDir, fileSystem });
		await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});

		const onExternalEdit = vi.fn();
		const watcher = await startWatcher({
			stylesDir: storage.stylesDir,
			lookupRule: (ruleId) => storage.getRule(ruleId),
			onExternalEdit,
		});
		storage.subscribeStylesheetPlans((stylesheets) => {
			for (const stylesheet of stylesheets) {
				watcher.markExpected(stylesheet.path, stylesheet.css);
			}
		});

		const failedCss = "body { color: orange; }";
		failIndex = true;
		const failed = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(rule.id, withCssRevision(current, failedCss, { now: 2_000 }));
			return next;
		});
		failIndex = false;
		expect(failed.ok).toBe(false);
		expect(await storage.readStylesheet(rule.id)).toBe(rule.css);

		// A stale expected mark for the failed write would swallow this edit.
		await writeFile(storage.stylesheetPath(rule.id), failedCss, "utf8");
		await waitFor(() => onExternalEdit.mock.calls.length > 0);
		expect(onExternalEdit).toHaveBeenCalledTimes(1);
		expect(onExternalEdit).toHaveBeenCalledWith({
			ruleId: rule.id,
			css: failedCss,
		});
	});

	it("reschedules when a failed plan rolls back during an in-flight read", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		const watcher = await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
		});

		const failedCss = "body { color: orange; }";

		// Case A: Pre-rollback read observes the failed commit's temporary
		// content while rollback updates the expectation and restores disk.
		// The rescheduled settle must re-read the restored CSS and stay silent.
		let caseAReads = 0;
		watcher.markExpected(stylesheet, failedCss);
		readFileHook.current = async (realReadFile, path, encoding) => {
			caseAReads += 1;
			if (caseAReads === 1) {
				watcher.markExpected(stylesheet, rule.css);
				await writeFile(stylesheet, rule.css, "utf8");
				return failedCss;
			}
			return String(await realReadFile(path, encoding));
		};
		await writeFile(stylesheet, failedCss, "utf8");
		await waitFor(() => caseAReads >= 2);
		await delay(150);
		expect(onExternalEdit).not.toHaveBeenCalled();

		// Case B: Rollback changes the expectation during an in-flight read of
		// a post-rollback external edit with the same CSS as the failed plan.
		// The rescheduled settle must report the edit instead of swallowing it.
		let caseBReads = 0;
		watcher.markExpected(stylesheet, failedCss);
		readFileHook.current = async (realReadFile, path, encoding) => {
			caseBReads += 1;
			if (caseBReads === 1) {
				watcher.markExpected(stylesheet, rule.css);
				return failedCss;
			}
			return String(await realReadFile(path, encoding));
		};
		await writeFile(stylesheet, failedCss, "utf8");
		await waitFor(() => onExternalEdit.mock.calls.length > 0);
		expect(caseBReads).toBeGreaterThanOrEqual(2);
		expect(onExternalEdit).toHaveBeenCalledTimes(1);
		expect(onExternalEdit).toHaveBeenCalledWith({
			ruleId: rule.id,
			css: failedCss,
		});
	});

	it("reports an edit back to a stale expected content after a genuine edit", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = { ...createTestRule() };
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const committedCss = "body { color: green; }";
		const editedCss = "body { color: purple; }";
		const onExternalEdit = vi.fn((edit: { ruleId: string; css: string }) => {
			rule.css = edit.css;
		});
		const watcher = await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
		});

		watcher.markExpected(stylesheet, committedCss);
		await writeFile(stylesheet, committedCss, "utf8");
		await delay(300);
		expect(onExternalEdit).not.toHaveBeenCalled();
		rule.css = committedCss;

		await writeFile(stylesheet, editedCss, "utf8");
		await waitFor(() => onExternalEdit.mock.calls.length === 1);
		expect(onExternalEdit).toHaveBeenLastCalledWith({
			ruleId: rule.id,
			css: editedCss,
		});

		await writeFile(stylesheet, committedCss, "utf8");
		await waitFor(() => onExternalEdit.mock.calls.length === 2);
		expect(onExternalEdit).toHaveBeenLastCalledWith({
			ruleId: rule.id,
			css: committedCss,
		});
	});

	it("does not report a repair write that matches the committed content", async () => {
		const dataDir = await temporaryDirectory("restyle-watch-");
		const storage = await RuleStorage.open({ dataDir });
		const rule = createTestRule();
		await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});
		await rm(storage.stylesheetPath(rule.id), { force: true });

		const onExternalEdit = vi.fn();
		await startWatcher({
			stylesDir: storage.stylesDir,
			lookupRule: (ruleId) => storage.getRule(ruleId),
			onExternalEdit,
		});

		await storage.writeStylesheet(rule.id, rule.css);
		await delay(300);

		expect(onExternalEdit).not.toHaveBeenCalled();
	});

	it("commits a genuine edit as exactly one version and one broadcast", async () => {
		const dataDir = await temporaryDirectory("restyle-watch-");
		const storage = await RuleStorage.open({ dataDir });
		const rule = createTestRule();
		await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});
		const broadcasts = vi.fn();
		storage.subscribe(broadcasts);

		const watcher = await startWatcher({
			stylesDir: storage.stylesDir,
			lookupRule: (ruleId) => storage.getRule(ruleId),
			onExternalEdit: async (edit) => {
				await storage.applyMutation((rules) => {
					const current = rules.get(edit.ruleId);
					if (current === undefined) {
						throw new Error("missing rule");
					}
					if (current.css === edit.css) {
						return rules;
					}
					const next = new Map(rules);
					next.set(
						edit.ruleId,
						withCssRevision(current, edit.css, {
							now: 5_000,
							summary: "External edit",
						}),
					);
					return next;
				});
			},
		});
		storage.subscribeStylesheetPlans((stylesheets) => {
			for (const stylesheet of stylesheets) {
				watcher.markExpected(stylesheet.path, stylesheet.css);
			}
		});

		const stylesheet = storage.stylesheetPath(rule.id);
		await writeFile(stylesheet, "body { color: navy; }", "utf8");
		await delay(5);
		await writeFile(stylesheet, "body { color: navy; }", "utf8");
		await waitFor(() => storage.getRule(rule.id)?.version === 2);
		await delay(300);

		const updated = storage.getRule(rule.id);
		expect(updated?.version).toBe(2);
		expect(updated?.css).toBe("body { color: navy; }");
		expect(updated?.revisions.at(-1)).toEqual({
			version: 2,
			createdAt: 5_000,
			summary: "External edit",
		});
		expect(broadcasts).toHaveBeenCalledTimes(1);
		expect(await storage.readHistorySnapshot(rule.id, 2)).toBe(
			"body { color: navy; }",
		);
	});

	it("reports an external stylesheet deletion once", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		const onExternalDelete = vi.fn();
		await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
			onExternalDelete,
		});

		await rm(stylesheet);
		await waitFor(() => onExternalDelete.mock.calls.length > 0);
		await delay(200);

		expect(onExternalDelete).toHaveBeenCalledTimes(1);
		expect(onExternalDelete).toHaveBeenCalledWith(rule.id);
		expect(onExternalEdit).not.toHaveBeenCalled();
	});

	it("ignores an expected internal stylesheet deletion", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalDelete = vi.fn();
		const watcher = await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit: vi.fn(),
			onExternalDelete,
		});

		watcher.markExpected(stylesheet, null);
		await rm(stylesheet);
		await delay(300);

		expect(onExternalDelete).not.toHaveBeenCalled();
	});

	it("ignores stylesheets for unknown rule IDs", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		await mkdir(stylesDir, { recursive: true });

		const onExternalEdit = vi.fn();
		await startWatcher({
			stylesDir,
			lookupRule: () => undefined,
			onExternalEdit,
		});

		await writeFile(join(stylesDir, "not-a-rule.css"), "body {}", "utf8");
		await delay(300);

		expect(onExternalEdit).not.toHaveBeenCalled();
	});

	it("stops cleanly while a write-finish stability poll is pending", async () => {
		const stylesDir = await temporaryDirectory("restyle-watch-");
		const rule = createTestRule();
		const stylesheet = join(stylesDir, `${encodeRuleId(rule.id)}.css`);
		await writeFile(stylesheet, rule.css, "utf8");

		const onExternalEdit = vi.fn();
		const watcher = await startWatcher({
			stylesDir,
			lookupRule: () => rule,
			onExternalEdit,
			debounceMs: 500,
		});

		const handle = await open(stylesheet, "w");
		try {
			await handle.writeFile("body { color: purple; }");
			// Stop well inside the stability window, before any settle fires.
			await delay(10);
			await expect(watcher.stop()).resolves.toBeUndefined();
		} finally {
			await handle.close();
		}

		expect(onExternalEdit).not.toHaveBeenCalled();
	});
});
