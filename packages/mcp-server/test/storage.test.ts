import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StyleRule } from "@restyle-anything/shared";
import { MAX_RULE_REVISIONS, StyleRuleSchema } from "@restyle-anything/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withCssRevision } from "../src/revisions.js";
import type {
	CommittedStylesheet,
	RuleStorageFileSystem,
	RuleStorageOptions,
} from "../src/storage.js";
import { encodeRuleId, nodeFileSystem, RuleStorage } from "../src/storage.js";
import { createTempDir, createTestRule, removeTempDir } from "./helpers.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(removeTempDir));
});

async function temporaryDataDir(): Promise<string> {
	const directory = await createTempDir("restyle-storage-");
	temporaryDirectories.push(directory);
	return directory;
}

async function openStorage(
	dataDir: string,
	options: Omit<RuleStorageOptions, "dataDir"> = {},
): Promise<RuleStorage> {
	return RuleStorage.open({ dataDir, ...options });
}

async function commitRule(
	storage: RuleStorage,
	rule: StyleRule,
): Promise<void> {
	const result = await storage.applyMutation((rules) => {
		const next = new Map(rules);
		next.set(rule.id, rule);
		return next;
	});
	expect(result.ok).toBe(true);
}

async function commitCss(
	storage: RuleStorage,
	ruleId: string,
	css: string,
	now: number,
): Promise<void> {
	const result = await storage.applyMutation((rules) => {
		const current = rules.get(ruleId);
		if (current === undefined) {
			throw new Error(`Missing rule ${ruleId}`);
		}
		const next = new Map(rules);
		next.set(ruleId, withCssRevision(current, css, { now }));
		return next;
	});
	expect(result.ok).toBe(true);
}

async function readIndex(dataDir: string): Promise<{
	version: number;
	rules: unknown[];
}> {
	return JSON.parse(await readFile(join(dataDir, "rules.json"), "utf8")) as {
		version: number;
		rules: unknown[];
	};
}

describe("RuleStorage startup", () => {
	it("creates the storage layout and an empty versioned index", async () => {
		const dataDir = await temporaryDataDir();
		const storage = await openStorage(dataDir);

		expect(storage.dataDir).toBe(dataDir);
		expect(storage.listRules()).toEqual([]);
		expect(await readIndex(dataDir)).toEqual({ version: 1, rules: [] });

		const entries = await readdir(dataDir);
		expect(entries.sort()).toEqual(["history", "rules.json", "styles"]);
	});

	it("rejects an index with an unsupported version", async () => {
		const dataDir = await temporaryDataDir();
		await writeFile(
			join(dataDir, "rules.json"),
			JSON.stringify({ version: 2, rules: [] }),
			"utf8",
		);

		await expect(openStorage(dataDir)).rejects.toThrow(/version/);
	});
});

describe("RuleStorage commits", () => {
	it("writes the index, stylesheet, and snapshot before notifying listeners", async () => {
		const dataDir = await temporaryDataDir();
		const storage = await openStorage(dataDir);
		const notifications: string[] = [];
		storage.subscribe((changes) => {
			for (const rule of changes.changed) {
				notifications.push(rule.id);
			}
		});

		const rule = createTestRule({ id: "rule/with:odd?chars" });
		await commitRule(storage, rule);

		expect(notifications).toEqual([rule.id]);
		expect(await storage.readStylesheet(rule.id)).toBe(rule.css);
		expect(await storage.readHistorySnapshot(rule.id, 1)).toBe(rule.css);

		const index = await readIndex(dataDir);
		expect(index.version).toBe(1);
		expect(StyleRuleSchema.parse(index.rules[0])).toEqual(rule);
		expect(await readdir(join(dataDir, "styles"))).toEqual([
			`${encodeRuleId(rule.id)}.css`,
		]);
	});

	it("announces planned stylesheet effects before the new content reaches disk", async () => {
		const dataDir = await temporaryDataDir();
		const storage = await openStorage(dataDir);
		const rule = createTestRule();
		await commitRule(storage, rule);

		const announcements: Array<{
			stylesheets: CommittedStylesheet[];
			disk: string | undefined;
		}> = [];
		storage.subscribeStylesheetPlans(async (stylesheets) => {
			announcements.push({
				stylesheets: stylesheets.map((stylesheet) => ({ ...stylesheet })),
				disk: await storage.readStylesheet(rule.id),
			});
		});

		await commitCss(storage, rule.id, "body { color: blue; }", 2_000);

		expect(announcements).toHaveLength(1);
		expect(announcements[0]?.stylesheets).toEqual([
			{
				ruleId: rule.id,
				path: storage.stylesheetPath(rule.id),
				css: "body { color: blue; }",
			},
		]);
		expect(announcements[0]?.disk).toBe("body { color: red; }");
		expect(await storage.readStylesheet(rule.id)).toBe("body { color: blue; }");
	});

	it("announces planned removals with a null css value", async () => {
		const storage = await openStorage(await temporaryDataDir());
		const rule = createTestRule();
		await commitRule(storage, rule);
		const announcements: CommittedStylesheet[][] = [];
		storage.subscribeStylesheetPlans((stylesheets) => {
			announcements.push(stylesheets.map((stylesheet) => ({ ...stylesheet })));
		});

		const result = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(rule.id, {
				...current,
				version: 2,
				updatedAt: 3_000,
				deletedAt: 3_000,
			});
			return next;
		});

		expect(result.ok).toBe(true);
		expect(announcements).toEqual([
			[
				{
					ruleId: rule.id,
					path: storage.stylesheetPath(rule.id),
					css: null,
				},
			],
		]);
	});

	it("isolates pre-write listener failures from the commit", async () => {
		const storage = await openStorage(await temporaryDataDir());
		const rule = createTestRule();
		await commitRule(storage, rule);
		storage.subscribeStylesheetPlans(() => {
			throw new Error("listener failure");
		});
		const observed = vi.fn();
		storage.subscribeStylesheetPlans(observed);

		await commitCss(storage, rule.id, "body { color: blue; }", 2_000);

		expect(observed).toHaveBeenCalledTimes(1);
		expect(await storage.readStylesheet(rule.id)).toBe("body { color: blue; }");
	});

	it("announces repair writes through the pre-write stylesheet channel", async () => {
		const storage = await openStorage(await temporaryDataDir());
		const rule = createTestRule();
		await commitRule(storage, rule);
		const announcements: Array<{
			stylesheets: CommittedStylesheet[];
			disk: string | undefined;
		}> = [];
		storage.subscribeStylesheetPlans(async (stylesheets) => {
			announcements.push({
				stylesheets: stylesheets.map((stylesheet) => ({ ...stylesheet })),
				disk: await storage.readStylesheet(rule.id),
			});
		});

		await storage.writeStylesheet(rule.id, "body { color: teal; }");

		expect(announcements).toHaveLength(1);
		expect(announcements[0]?.stylesheets).toEqual([
			{
				ruleId: rule.id,
				path: storage.stylesheetPath(rule.id),
				css: "body { color: teal; }",
			},
		]);
		expect(announcements[0]?.disk).toBe("body { color: red; }");
		expect(await storage.readStylesheet(rule.id)).toBe("body { color: teal; }");
	});

	it("reloads active, disabled, and deleted state after a restart", async () => {
		const dataDir = await temporaryDataDir();
		const first = await openStorage(dataDir);
		const active = createTestRule({ id: "active" });
		const disabled = createTestRule({
			id: "disabled",
			enabled: false,
			version: 3,
			updatedAt: 2_000,
			revisions: [{ version: 3, createdAt: 2_000 }],
		});
		const deleted = createTestRule({ id: "deleted" });
		await commitRule(first, active);
		await commitRule(first, disabled);
		await commitRule(first, deleted);

		await first.applyMutation((rules) => {
			const current = rules.get("deleted");
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set("deleted", {
				...current,
				version: current.version + 1,
				updatedAt: current.updatedAt + 1,
				deletedAt: current.updatedAt + 1,
			});
			return next;
		});

		const second = await openStorage(dataDir);
		expect(second.getRule("active")).toEqual(
			expect.objectContaining({ enabled: true, version: 1 }),
		);
		expect(second.getRule("disabled")).toEqual(
			expect.objectContaining({ enabled: false, version: 3 }),
		);
		expect(second.getRule("deleted")).toEqual(
			expect.objectContaining({ deletedAt: 1_001 }),
		);
		expect(await second.readStylesheet("deleted")).toBeUndefined();
	});

	it("keeps tombstones in the index and removes the stylesheet", async () => {
		const dataDir = await temporaryDataDir();
		const storage = await openStorage(dataDir);
		await commitRule(storage, createTestRule());

		await storage.applyMutation((rules) => {
			const current = rules.get("rule-1");
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set("rule-1", {
				...current,
				version: 2,
				updatedAt: 3_000,
				deletedAt: 3_000,
			});
			return next;
		});

		expect(await storage.readStylesheet("rule-1")).toBeUndefined();
		const index = await readIndex(dataDir);
		expect(index.rules).toHaveLength(1);
		expect(index.rules[0]).toEqual(
			expect.objectContaining({ id: "rule-1", deletedAt: 3_000 }),
		);
	});

	it("serializes concurrent mutations through one queue", async () => {
		const storage = await openStorage(await temporaryDataDir());
		await commitRule(storage, createTestRule());

		await Promise.all([
			commitCss(storage, "rule-1", "p { color: blue; }", 4_000),
			commitCss(storage, "rule-1", "p { color: green; }", 5_000),
		]);

		expect(storage.getRule("rule-1")?.version).toBe(3);
		expect(await storage.readStylesheet("rule-1")).toBe("p { color: green; }");
	});

	it("does not write or notify for an identical mutation", async () => {
		const storage = await openStorage(await temporaryDataDir());
		await commitRule(storage, createTestRule());
		const listener = vi.fn();
		storage.subscribe(listener);

		const result = await storage.applyMutation((rules) => new Map(rules));

		expect(result.ok).toBe(true);
		expect(listener).not.toHaveBeenCalled();
	});
});

describe("RuleStorage history", () => {
	it("keeps snapshots and revision metadata aligned to the newest twenty", async () => {
		const storage = await openStorage(await temporaryDataDir());
		await commitRule(storage, createTestRule());
		expect(await storage.readHistorySnapshot("rule-1", 1)).toBe(
			"body { color: red; }",
		);

		const versions = new Map<number, string>();
		versions.set(1, "body { color: red; }");
		for (let index = 2; index <= 25; index += 1) {
			const css = `body { color: shade(${index}); }`;
			versions.set(index, css);
			await commitCss(storage, "rule-1", css, 1_000 + index);
		}

		const rule = storage.getRule("rule-1");
		expect(rule?.version).toBe(25);
		expect(rule?.revisions).toHaveLength(MAX_RULE_REVISIONS);
		expect(rule?.revisions.map((revision) => revision.version)).toEqual(
			Array.from({ length: MAX_RULE_REVISIONS }, (_, index) => index + 6),
		);

		const storedVersions = await storage.listHistoryVersions("rule-1");
		expect(storedVersions).toEqual(
			rule?.revisions.map((entry) => entry.version),
		);

		for (const version of storedVersions) {
			expect(await storage.readHistorySnapshot("rule-1", version)).toBe(
				versions.get(version),
			);
		}
		expect(await storage.readHistorySnapshot("rule-1", 5)).toBeUndefined();
	});
});

describe("RuleStorage recovery", () => {
	it("repairs missing and stale stylesheet and history files from the index", async () => {
		const dataDir = await temporaryDataDir();
		const storage = await openStorage(dataDir);
		await commitRule(storage, createTestRule());
		await commitCss(storage, "rule-1", "body { color: blue; }", 2_000);

		const stylesheet = storage.stylesheetPath("rule-1");
		await writeFile(stylesheet, "stale { content: yes; }", "utf8");
		await writeFile(join(storage.historyDirectory("rule-1"), "99.css"), "x");

		const reopened = await openStorage(dataDir);
		expect(await reopened.readStylesheet("rule-1")).toBe(
			"body { color: blue; }",
		);
		expect(await reopened.readHistorySnapshot("rule-1", 2)).toBe(
			"body { color: blue; }",
		);
		expect(await reopened.listHistoryVersions("rule-1")).toEqual([1, 2]);
	});

	it("removes an orphan stylesheet that the index does not know", async () => {
		const dataDir = await temporaryDataDir();
		const first = await openStorage(dataDir);
		await commitRule(first, createTestRule());

		await first.applyMutation((rules) => {
			const current = rules.get("rule-1");
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set("rule-1", {
				...current,
				version: 2,
				updatedAt: 2_000,
				deletedAt: 2_000,
			});
			return next;
		});
		await writeFile(join(first.stylesDir, "deadbeef.css"), "orphan", "utf8");

		const reopened = await openStorage(dataDir);
		expect(await readdir(reopened.stylesDir)).toEqual([]);
	});

	it("skips malformed index records and rewrites a valid index", async () => {
		const dataDir = await temporaryDataDir();
		const valid = createTestRule();
		await writeFile(
			join(dataDir, "rules.json"),
			JSON.stringify({
				version: 1,
				rules: [
					valid,
					{ id: "missing-fields" },
					{ ...createTestRule({ id: "other" }), version: -1 },
					createTestRule({ id: "other" }),
				],
			}),
			"utf8",
		);

		const storage = await openStorage(dataDir);

		expect(storage.listRules().map((rule) => rule.id)).toEqual([
			"other",
			"rule-1",
		]);
		const index = await readIndex(dataDir);
		expect(index.rules).toHaveLength(2);
	});

	it("backfills a revision entry for an active rule with none", async () => {
		const dataDir = await temporaryDataDir();
		const rule = createTestRule();
		await writeFile(
			join(dataDir, "rules.json"),
			JSON.stringify({ version: 1, rules: [{ ...rule, revisions: [] }] }),
			"utf8",
		);

		const storage = await openStorage(dataDir);
		expect(storage.getRule("rule-1")?.revisions).toEqual([
			{ version: 1, createdAt: rule.updatedAt },
		]);
		expect(await storage.readHistorySnapshot("rule-1", 1)).toBe(rule.css);
	});
});

describe("RuleStorage failure handling", () => {
	it("rolls back stylesheet and history when the index rename fails", async () => {
		const dataDir = await temporaryDataDir();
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
		const storage = await openStorage(dataDir, { fileSystem });
		await commitRule(storage, createTestRule());
		const listener = vi.fn();
		storage.subscribe(listener);

		failIndex = true;
		const result = await storage.applyMutation((rules) => {
			const current = rules.get("rule-1");
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				"rule-1",
				withCssRevision(current, "body { color: green; }", { now: 9_000 }),
			);
			return next;
		});

		expect(result.ok).toBe(false);
		expect(listener).not.toHaveBeenCalled();
		expect(storage.getRule("rule-1")?.version).toBe(1);
		expect(await storage.readStylesheet("rule-1")).toBe("body { color: red; }");
		expect(await storage.listHistoryVersions("rule-1")).toEqual([1]);
		expect(await readIndex(dataDir)).toEqual({
			version: 1,
			rules: [createTestRule()],
		});
		expect(
			(await readdir(join(dataDir, "styles"))).filter((name) =>
				name.endsWith(".tmp"),
			),
		).toEqual([]);
	});

	it("reports the restored stylesheet state when a commit fails after announcing plans", async () => {
		const dataDir = await temporaryDataDir();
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
		const storage = await openStorage(dataDir, { fileSystem });
		const rule = createTestRule();
		await commitRule(storage, rule);
		const announcements: CommittedStylesheet[][] = [];
		storage.subscribeStylesheetPlans((stylesheets) => {
			announcements.push(stylesheets.map((stylesheet) => ({ ...stylesheet })));
		});

		failIndex = true;
		const result = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: green; }", { now: 9_000 }),
			);
			return next;
		});

		expect(result.ok).toBe(false);
		expect(announcements).toEqual([
			[
				{
					ruleId: rule.id,
					path: storage.stylesheetPath(rule.id),
					css: "body { color: green; }",
				},
			],
			[
				{
					ruleId: rule.id,
					path: storage.stylesheetPath(rule.id),
					css: "body { color: red; }",
				},
			],
		]);
		expect(await storage.readStylesheet(rule.id)).toBe("body { color: red; }");
	});

	it("reports a null correction when rollback removes a newly announced stylesheet", async () => {
		const dataDir = await temporaryDataDir();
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
		const storage = await openStorage(dataDir, { fileSystem });
		const announcements: CommittedStylesheet[][] = [];
		storage.subscribeStylesheetPlans((stylesheets) => {
			announcements.push(stylesheets.map((stylesheet) => ({ ...stylesheet })));
		});

		failIndex = true;
		const rule = createTestRule();
		const result = await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set(rule.id, rule);
			return next;
		});

		expect(result.ok).toBe(false);
		expect(announcements).toEqual([
			[
				{
					ruleId: rule.id,
					path: storage.stylesheetPath(rule.id),
					css: rule.css,
				},
			],
			[
				{
					ruleId: rule.id,
					path: storage.stylesheetPath(rule.id),
					css: null,
				},
			],
		]);
		expect(await storage.readStylesheet(rule.id)).toBeUndefined();
	});

	it("returns an error and keeps memory when staging a stylesheet write fails", async () => {
		const dataDir = await temporaryDataDir();
		let failStyles = false;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			writeFile: async (path, data) => {
				if (failStyles && path.includes(`${encodeRuleId("rule-1")}.css.`)) {
					throw new Error("injected stylesheet write failure");
				}
				await nodeFileSystem.writeFile(path, data);
			},
		};
		const storage = await openStorage(dataDir, { fileSystem });
		await commitRule(storage, createTestRule());
		const listener = vi.fn();
		storage.subscribe(listener);

		failStyles = true;
		const result = await storage.applyMutation((rules) => {
			const current = rules.get("rule-1");
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				"rule-1",
				withCssRevision(current, "body { color: purple; }", { now: 9_000 }),
			);
			return next;
		});

		expect(result.ok).toBe(false);
		expect(listener).not.toHaveBeenCalled();
		expect(storage.getRule("rule-1")).toEqual(
			expect.objectContaining({ version: 1, css: "body { color: red; }" }),
		);
		expect(await storage.readStylesheet("rule-1")).toBe("body { color: red; }");
		expect(await storage.listHistoryVersions("rule-1")).toEqual([1]);
	});

	it("rejects an invalid mutator result without touching disk", async () => {
		const dataDir = await temporaryDataDir();
		const storage = await openStorage(dataDir);
		const before = await readIndex(dataDir);

		const result = await storage.applyMutation((rules) => {
			const next = new Map(rules);
			next.set("broken", {
				id: "broken",
				name: "Broken",
				urlPattern: "",
				patternType: "glob",
				css: "",
				enabled: true,
				version: 0,
				updatedAt: -1,
				revisions: [],
			});
			return next;
		});

		expect(result.ok).toBe(false);
		expect(storage.listRules()).toEqual([]);
		expect(await readIndex(dataDir)).toEqual(before);
	});

	it("retries transient EPERM errors on forward stylesheet rename", async () => {
		const dataDir = await temporaryDataDir();
		let failRemaining = 0;
		let attempts = 0;
		const stylesheetFile = `${encodeRuleId("rule-1")}.css`;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			rename: async (from, to) => {
				if (to.endsWith(stylesheetFile) && attempts < 3 && failRemaining > 0) {
					attempts += 1;
					failRemaining -= 1;
					const error = new Error("injected EPERM") as NodeJS.ErrnoException;
					error.code = "EPERM";
					throw error;
				}
				if (
					to.endsWith(stylesheetFile) &&
					failRemaining === 0 &&
					attempts > 0
				) {
					attempts += 1;
				}
				await nodeFileSystem.rename(from, to);
			},
		};
		const storage = await openStorage(dataDir, { fileSystem });
		const rule = createTestRule();
		await commitRule(storage, rule);

		failRemaining = 2;
		const result = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: blue; }", { now: 2_000 }),
			);
			return next;
		});

		expect(result.ok).toBe(true);
		expect(attempts).toBe(3);
		expect(storage.getRule(rule.id)?.version).toBe(2);
		expect(await storage.readStylesheet(rule.id)).toBe("body { color: blue; }");
	});

	it("retries transient EBUSY errors when rolling back a stylesheet", async () => {
		const dataDir = await temporaryDataDir();
		let failIndex = false;
		let indexFailed = false;
		let rollbackAttempts = 0;
		const stylesheetFile = `${encodeRuleId("rule-1")}.css`;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			rename: async (from, to) => {
				if (failIndex && to.endsWith("rules.json")) {
					indexFailed = true;
					throw new Error("injected index rename failure");
				}
				if (indexFailed && to.endsWith(stylesheetFile)) {
					rollbackAttempts += 1;
					if (rollbackAttempts <= 2) {
						const error = new Error("injected EBUSY") as NodeJS.ErrnoException;
						error.code = "EBUSY";
						throw error;
					}
				}
				await nodeFileSystem.rename(from, to);
			},
		};
		const storage = await openStorage(dataDir, { fileSystem });
		const rule = createTestRule();
		await commitRule(storage, rule);

		const announcements: CommittedStylesheet[][] = [];
		storage.subscribeStylesheetPlans((stylesheets) => {
			announcements.push(stylesheets.map((stylesheet) => ({ ...stylesheet })));
		});

		failIndex = true;
		const result = await storage.applyMutation((rules) => {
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

		expect(result.ok).toBe(false);
		expect(rollbackAttempts).toBe(3);
		expect(await storage.readStylesheet(rule.id)).toBe(rule.css);
		expect(announcements).toEqual([
			[
				{
					ruleId: rule.id,
					path: storage.stylesheetPath(rule.id),
					css: "body { color: orange; }",
				},
			],
			[
				{
					ruleId: rule.id,
					path: storage.stylesheetPath(rule.id),
					css: rule.css,
				},
			],
		]);
	});

	it("stops retrying persistent EPERM rename errors within the budget", async () => {
		const dataDir = await temporaryDataDir();
		let failAlways = false;
		let attempts = 0;
		const stylesheetFile = `${encodeRuleId("rule-1")}.css`;
		const fileSystem: RuleStorageFileSystem = {
			...nodeFileSystem,
			rename: async (from, to) => {
				if (failAlways && to.endsWith(stylesheetFile)) {
					attempts += 1;
					const error = new Error("injected EPERM") as NodeJS.ErrnoException;
					error.code = "EPERM";
					throw error;
				}
				await nodeFileSystem.rename(from, to);
			},
		};
		const storage = await openStorage(dataDir, { fileSystem });
		const rule = createTestRule();
		await commitRule(storage, rule);

		failAlways = true;
		const startedAt = Date.now();
		const result = await storage.applyMutation((rules) => {
			const current = rules.get(rule.id);
			if (current === undefined) {
				throw new Error("missing rule");
			}
			const next = new Map(rules);
			next.set(
				rule.id,
				withCssRevision(current, "body { color: blue; }", { now: 2_000 }),
			);
			return next;
		});
		const elapsedMs = Date.now() - startedAt;

		expect(result.ok).toBe(false);
		expect(attempts).toBeGreaterThan(1);
		expect(elapsedMs).toBeLessThan(2_000);
		expect(storage.getRule(rule.id)?.version).toBe(1);
		expect(await storage.readStylesheet(rule.id)).toBe(rule.css);
	});
});
