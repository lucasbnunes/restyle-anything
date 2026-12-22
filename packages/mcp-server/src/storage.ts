import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RuleRevision, StyleRule } from "@restyle-anything/shared";
import {
	MAX_RULE_REVISIONS,
	normalizeCssNewlines,
	StyleRuleSchema,
} from "@restyle-anything/shared";
import {
	appendRuleRevision,
	createRuleRevision,
	trimRuleRevisions,
} from "./revisions.js";

/**
 * Version written into the `rules.json` envelope.
 *
 * A different version is rejected rather than guessed, so an incompatible
 * future format cannot silently lose rule state.
 */
export const RULES_INDEX_VERSION = 1;

/**
 * The only filesystem operations the storage layer needs.
 *
 * Tests inject failing implementations to prove rollback behavior without
 * touching the real disk. Production uses {@link nodeFileSystem}.
 */
export interface RuleStorageFileSystem {
	mkdir(path: string, options: { recursive: true }): Promise<void>;
	readFile(path: string): Promise<string>;
	writeFile(path: string, data: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	rm(
		path: string,
		options: { recursive?: boolean; force?: boolean },
	): Promise<void>;
	readdir(path: string): Promise<string[]>;
}

/**
 * The real filesystem adapter used when no test adapter is supplied.
 */
export const nodeFileSystem: RuleStorageFileSystem = {
	mkdir: async (path, options) => {
		await nodeFs.mkdir(path, options);
	},
	readFile: (path) => nodeFs.readFile(path, "utf8"),
	writeFile: (path, data) => nodeFs.writeFile(path, data, "utf8"),
	rename: (from, to) => nodeFs.rename(from, to),
	rm: (path, options) => nodeFs.rm(path, options),
	readdir: (path) => nodeFs.readdir(path),
};

/**
 * One stylesheet file that a mutation plans or commits to create, change, or
 * remove.
 *
 * `css` is `null` when the stylesheet does not exist (or will not exist), for
 * example after a tombstone commit.
 */
export interface CommittedStylesheet {
	ruleId: string;
	path: string;
	css: string | null;
}

/**
 * A callback invoked with planned stylesheet effects before a write becomes
 * observable on disk, and again with the restored state when a write that had
 * been announced fails and rolls back.
 */
export type StylesheetPlanListener = (
	stylesheets: readonly CommittedStylesheet[],
) => void | Promise<void>;

/**
 * The durable result of one successfully committed mutation.
 *
 * Listeners must treat these as already committed records: they are emitted
 * only after `rules.json`, the stylesheet, and history snapshots are on disk.
 */
export interface CommittedRuleChanges {
	/** Complete next-state records for every changed rule ID. */
	changed: StyleRule[];
	/** Stylesheet effects used for expected-write suppression. */
	stylesheets: CommittedStylesheet[];
}

/**
 * A callback invoked after a mutation has been fully committed.
 */
export type RuleChangeListener = (
	changes: CommittedRuleChanges,
) => void | Promise<void>;

/**
 * Computes the complete next rule state from the current state.
 *
 * The supplied map is a defensive copy, so a mutator cannot change the live
 * in-memory store by accident. It must return every rule that should remain
 * known, including tombstones; existing IDs cannot be dropped (use a
 * tombstone instead).
 */
export type RuleMutator = (
	rules: ReadonlyMap<string, StyleRule>,
) => ReadonlyMap<string, StyleRule> | Promise<ReadonlyMap<string, StyleRule>>;

/**
 * The outcome of {@link RuleStorage.applyMutation}.
 *
 * A failed result means no memory or disk state changed and no post-commit
 * listener ran. Pre-write stylesheet listeners announced before the failure
 * receive a correction with the restored disk state.
 */
export type RuleCommitResult =
	| { ok: true; changes: CommittedRuleChanges }
	| { ok: false; error: Error };

/**
 * Options accepted by {@link RuleStorage.open}.
 */
export interface RuleStorageOptions {
	/** Root directory holding `rules.json`, `styles/`, and `history/`. */
	dataDir: string;
	/** Optional filesystem adapter, mainly for failure-injection tests. */
	fileSystem?: RuleStorageFileSystem;
	/** Maximum retained CSS revisions per rule. Defaults to 20. */
	maxRevisions?: number;
	/** Listener invoked after every successful mutation. */
	onCommitted?: RuleChangeListener;
}

interface PlannedChange {
	target: string;
	content: string | null;
	kind: "stylesheet" | "history" | "index";
}

interface MutationPlan {
	files: PlannedChange[];
	changed: StyleRule[];
	stylesheets: CommittedStylesheet[];
}

interface StagedChange {
	change: PlannedChange;
	tempPath: string;
}

const TRANSIENT_FS_ERROR_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const TRANSIENT_RETRY_INITIAL_DELAY_MS = 10;
const TRANSIENT_RETRY_MAX_DELAY_MS = 100;
const TRANSIENT_RETRY_BUDGET_MS = 1_000;

function isNotFound(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}

function isTransientFileSystemError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string" &&
		TRANSIENT_FS_ERROR_CODES.has((error as { code: string }).code)
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

/**
 * Encode a rule ID for use as one filesystem path segment.
 *
 * Hex encoding can never contain a separator, a drive prefix, `..`, or case
 * variants that collide on a case-insensitive filesystem.
 */
export function encodeRuleId(ruleId: string): string {
	if (ruleId.length === 0) {
		throw new Error("Rule ID must not be empty");
	}
	return Buffer.from(ruleId, "utf8").toString("hex");
}

/**
 * Decode a path segment produced by {@link encodeRuleId}.
 *
 * Non-canonical encodings are rejected so only real rule files are considered.
 */
export function decodeRuleId(encoded: string): string | undefined {
	if (!/^(?:[0-9a-f]{2})+$/.test(encoded)) {
		return undefined;
	}
	const decoded = Buffer.from(encoded, "hex").toString("utf8");
	return encodeRuleId(decoded) === encoded ? decoded : undefined;
}

/**
 * Clone a rule so callers cannot mutate the store's cached record.
 */
function cloneRule(rule: StyleRule): StyleRule {
	return { ...rule, revisions: rule.revisions.map((entry) => ({ ...entry })) };
}

/**
 * Clone a revision, omitting an absent summary.
 */
function cloneRevision(revision: RuleRevision): RuleRevision {
	return revision.summary === undefined
		? { version: revision.version, createdAt: revision.createdAt }
		: {
				version: revision.version,
				createdAt: revision.createdAt,
				summary: revision.summary,
			};
}

/**
 * Serialize a rule for stable comparison and index output.
 */
function serializeRule(rule: StyleRule): string {
	return JSON.stringify(rule);
}

/**
 * Durable rule storage for the single MCP leader.
 *
 * `rules.json` is the recovery authority; `styles/` and `history/` are derived
 * files that stay editable. All mutations run through one promise queue, stage
 * temporary files beside their destinations, commit with renames (the index
 * last), and roll back every already-committed file if a required operation
 * fails. Memory changes only after the whole commit succeeds, so a failed
 * mutation is never reported to post-commit listeners.
 */
export class RuleStorage {
	readonly dataDir: string;
	readonly stylesDir: string;
	readonly historyDir: string;

	readonly #fileSystem: RuleStorageFileSystem;
	readonly #maxRevisions: number;
	readonly #rules = new Map<string, StyleRule>();
	readonly #listeners = new Set<RuleChangeListener>();
	readonly #stylesheetPlanListeners = new Set<StylesheetPlanListener>();
	#queue: Promise<void> = Promise.resolve();

	private constructor(
		options: RuleStorageOptions,
		fileSystem: RuleStorageFileSystem,
	) {
		this.dataDir = options.dataDir;
		this.stylesDir = join(options.dataDir, "styles");
		this.historyDir = join(options.dataDir, "history");
		this.#fileSystem = fileSystem;
		this.#maxRevisions = options.maxRevisions ?? MAX_RULE_REVISIONS;
		if (options.onCommitted !== undefined) {
			this.#listeners.add(options.onCommitted);
		}
	}

	/**
	 * Open a data directory, creating it when missing and reconciling derived
	 * files from the authoritative index.
	 */
	static async open(options: RuleStorageOptions): Promise<RuleStorage> {
		const storage = new RuleStorage(
			options,
			options.fileSystem ?? nodeFileSystem,
		);
		await storage.#initialize();
		return storage;
	}

	/**
	 * The authoritative on-disk index file.
	 */
	get indexPath(): string {
		return join(this.dataDir, "rules.json");
	}

	/**
	 * The editable stylesheet path for a rule ID.
	 */
	stylesheetPath(ruleId: string): string {
		return join(this.stylesDir, `${encodeRuleId(ruleId)}.css`);
	}

	/**
	 * The snapshot directory for a rule ID.
	 */
	historyDirectory(ruleId: string): string {
		return join(this.historyDir, encodeRuleId(ruleId));
	}

	/**
	 * The snapshot path for one rule version.
	 */
	historyPath(ruleId: string, version: number): string {
		return join(this.historyDirectory(ruleId), `${version}.css`);
	}

	/**
	 * Return every known rule, including tombstones, as defensive copies.
	 */
	listRules(): StyleRule[] {
		return [...this.#rules.values()]
			.map(cloneRule)
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	}

	/**
	 * Look up one rule as a defensive copy.
	 */
	getRule(ruleId: string): StyleRule | undefined {
		const rule = this.#rules.get(ruleId);
		return rule === undefined ? undefined : cloneRule(rule);
	}

	/**
	 * Register a post-commit listener. Returns an unsubscribe function.
	 */
	subscribe(listener: RuleChangeListener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/**
	 * Register a pre-write stylesheet listener. Returns an unsubscribe
	 * function.
	 *
	 * The listener receives the planned stylesheet effects before the commit
	 * renames them into place. If the commit fails after that notification,
	 * the same listener receives the actual restored stylesheet state so an
	 * expectation cannot outlive the failed write.
	 */
	subscribeStylesheetPlans(listener: StylesheetPlanListener): () => void {
		this.#stylesheetPlanListeners.add(listener);
		return () => {
			this.#stylesheetPlanListeners.delete(listener);
		};
	}

	/**
	 * Atomically apply one mutation through the single-writer queue.
	 *
	 * The returned success payload is already durable. On failure, memory and
	 * every touched file match the last committed state and no post-commit
	 * listener ran; announced stylesheet plans are corrected to the restored
	 * state.
	 */
	applyMutation(mutator: RuleMutator): Promise<RuleCommitResult> {
		return this.#enqueue(async () => {
			let proposed: ReadonlyMap<string, StyleRule>;
			try {
				proposed = await mutator(this.#snapshot());
			} catch (error) {
				return { ok: false, error: toError(error) };
			}

			let next: Map<string, StyleRule>;
			try {
				next = this.#prepareNextState(proposed);
			} catch (error) {
				return { ok: false, error: toError(error) };
			}

			let plan: MutationPlan;
			try {
				plan = await this.#planChanges(next);
			} catch (error) {
				return { ok: false, error: toError(error) };
			}

			if (plan.changed.length === 0) {
				return { ok: true, changes: { changed: [], stylesheets: [] } };
			}

			const commit = await this.#commit(plan.files, plan.stylesheets, next);
			if (!commit.ok) {
				return commit;
			}

			const payload: CommittedRuleChanges = {
				changed: plan.changed,
				stylesheets: plan.stylesheets,
			};
			await this.#notify(payload);
			return { ok: true, changes: payload };
		});
	}

	/**
	 * Read the current stylesheet content, or `undefined` when absent.
	 */
	async readStylesheet(ruleId: string): Promise<string | undefined> {
		return this.#readText(this.stylesheetPath(ruleId));
	}

	/**
	 * Write a stylesheet without changing the index.
	 *
	 * Intended for caller-driven repair (for example restoring a stylesheet
	 * that a user deleted) and for later synchronization code. Rule
	 * mutations must use {@link applyMutation} instead.
	 *
	 * The write is announced through the pre-write stylesheet channel before
	 * it becomes observable, and a failed write reports the restored disk
	 * state, so internal repair writes are suppressed by construction.
	 */
	async writeStylesheet(ruleId: string, css: string): Promise<void> {
		await this.#enqueue(async () => {
			const path = this.stylesheetPath(ruleId);
			const content = normalizeCssNewlines(css);
			const previous = (await this.#readText(path)) ?? null;
			const planned: CommittedStylesheet = {
				ruleId,
				path,
				css: content,
			};
			await this.#notifyStylesheetPlans([planned]);
			try {
				await this.#writeFileAtomic(path, content);
			} catch (error) {
				await this.#notifyRestoredStylesheets(
					[planned],
					new Map([[path, previous]]),
				);
				throw error;
			}
		});
	}

	/**
	 * Read one history snapshot, or `undefined` when absent.
	 */
	async readHistorySnapshot(
		ruleId: string,
		version: number,
	): Promise<string | undefined> {
		return this.#readText(this.historyPath(ruleId, version));
	}

	/**
	 * List the snapshot versions currently stored for a rule.
	 */
	async listHistoryVersions(ruleId: string): Promise<number[]> {
		const entries = await this.#readDir(this.historyDirectory(ruleId));
		const versions: number[] = [];
		for (const entry of entries) {
			if (!/^\d+\.css$/.test(entry)) {
				continue;
			}
			const version = Number.parseInt(entry.slice(0, -4), 10);
			if (Number.isSafeInteger(version) && version > 0) {
				versions.push(version);
			}
		}
		return versions.sort((a, b) => a - b);
	}

	/**
	 * Create the directory layout, load and validate the index, and reconcile
	 * every derived file from it.
	 */
	async #initialize(): Promise<void> {
		await this.#fileSystem.mkdir(this.dataDir, { recursive: true });
		await this.#fileSystem.mkdir(this.stylesDir, { recursive: true });
		await this.#fileSystem.mkdir(this.historyDir, { recursive: true });

		const rawIndex = await this.#readText(this.indexPath);
		let indexNeedsWrite = rawIndex === undefined;
		let loaded: StyleRule[] = [];

		if (rawIndex !== undefined) {
			const parsed = this.#parseIndex(rawIndex);
			loaded = parsed.rules;
			indexNeedsWrite = parsed.repaired;
		}

		for (const rule of loaded) {
			this.#rules.set(rule.id, rule);
		}

		const repaired = await this.#reconcileDerivedFiles();
		if (indexNeedsWrite || repaired) {
			await this.#writeFileAtomic(
				this.indexPath,
				this.#serializeIndex(this.#rules),
			);
		}
	}

	/**
	 * Parse `rules.json`, skipping malformed records and trimming oversized
	 * revision arrays so one bad entry cannot prevent the server from starting.
	 */
	#parseIndex(rawIndex: string): { rules: StyleRule[]; repaired: boolean } {
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawIndex);
		} catch (error) {
			throw new Error(
				`Invalid rule index JSON at ${this.indexPath}: ${toError(error).message}`,
			);
		}

		if (
			typeof parsed !== "object" ||
			parsed === null ||
			(parsed as { version?: unknown }).version !== RULES_INDEX_VERSION ||
			!Array.isArray((parsed as { rules?: unknown }).rules)
		) {
			throw new Error(
				`Unsupported rule index at ${this.indexPath}: expected version ${RULES_INDEX_VERSION}`,
			);
		}

		const rules: StyleRule[] = [];
		const seen = new Set<string>();
		let repaired = false;

		for (const entry of (parsed as { rules: unknown[] }).rules) {
			const revisions =
				typeof entry === "object" &&
				entry !== null &&
				Array.isArray((entry as { revisions?: unknown }).revisions)
					? (entry as { revisions: RuleRevision[] }).revisions
					: undefined;
			if (revisions !== undefined && revisions.length > this.#maxRevisions) {
				repaired = true;
			}
			const candidate: unknown =
				revisions === undefined
					? entry
					: {
							...(entry as Record<string, unknown>),
							revisions: trimRuleRevisions(revisions, this.#maxRevisions),
						};
			const result = StyleRuleSchema.safeParse(candidate);
			if (!result.success) {
				repaired = true;
				continue;
			}

			const rule = this.#normalizeRule(result.data);
			if (rule.css !== result.data.css) {
				repaired = true;
			}
			if (seen.has(rule.id)) {
				repaired = true;
				continue;
			}
			seen.add(rule.id);
			rules.push(rule);
		}

		if (rules.length !== (parsed as { rules: unknown[] }).rules.length) {
			repaired = true;
		}
		return { rules, repaired };
	}

	/**
	 * Normalize persisted rule content to the invariants the store maintains.
	 */
	#normalizeRule(rule: StyleRule): StyleRule {
		return {
			...rule,
			css: normalizeCssNewlines(rule.css),
			revisions: trimRuleRevisions(rule.revisions, this.#maxRevisions).map(
				cloneRevision,
			),
		};
	}

	/**
	 * Reconcile stylesheets and snapshots from the authoritative index.
	 *
	 * Returns true when the index itself changed and must be rewritten.
	 */
	async #reconcileDerivedFiles(): Promise<boolean> {
		let indexChanged = false;
		const knownIds = new Set<string>();
		const knownDirectories = new Set<string>();

		for (const rule of [...this.#rules.values()]) {
			knownIds.add(rule.id);
			const directory = this.historyDirectory(rule.id);
			knownDirectories.add(encodeRuleId(rule.id));

			if (rule.deletedAt !== undefined) {
				await this.#removeIfExists(this.stylesheetPath(rule.id));
			} else {
				const current = await this.#readText(this.stylesheetPath(rule.id));
				if (current !== rule.css) {
					await this.#writeFileAtomic(this.stylesheetPath(rule.id), rule.css);
				}
			}

			let activeRule = rule;
			if (
				activeRule.deletedAt === undefined &&
				activeRule.revisions.length === 0
			) {
				activeRule = {
					...activeRule,
					revisions: [
						createRuleRevision(
							activeRule.version,
							activeRule.updatedAt,
							undefined,
						),
					],
				};
				this.#rules.set(activeRule.id, activeRule);
				indexChanged = true;
			}

			const keptVersions = new Set(
				activeRule.revisions.map((revision) => revision.version),
			);
			const snapshotText =
				activeRule.deletedAt === undefined ? activeRule.css : undefined;
			if (snapshotText !== undefined && keptVersions.has(activeRule.version)) {
				const current = await this.#readText(
					this.historyPath(activeRule.id, activeRule.version),
				);
				if (current !== snapshotText) {
					await this.#writeFileAtomic(
						this.historyPath(activeRule.id, activeRule.version),
						snapshotText,
					);
				}
			}

			for (const entry of await this.#readDir(directory)) {
				const match = /^(\d+)\.css$/.exec(entry);
				if (match === null) {
					continue;
				}
				const version = Number.parseInt(match[1] ?? "", 10);
				if (!keptVersions.has(version)) {
					await this.#removeIfExists(join(directory, entry));
				}
			}
		}

		for (const entry of await this.#readDir(this.stylesDir)) {
			if (!entry.endsWith(".css")) {
				continue;
			}
			const ruleId = decodeRuleId(entry.slice(0, -4));
			if (ruleId === undefined || !knownIds.has(ruleId)) {
				await this.#removeIfExists(join(this.stylesDir, entry));
			}
		}

		for (const entry of await this.#readDir(this.historyDir)) {
			if (!knownDirectories.has(entry)) {
				await this.#fileSystem.rm(join(this.historyDir, entry), {
					recursive: true,
					force: true,
				});
			}
		}

		return indexChanged;
	}

	/**
	 * Validate a mutator's proposal and apply storage-owned invariants
	 * (normalization, fallback CSS revisions, bounded revision arrays).
	 */
	#prepareNextState(
		proposed: ReadonlyMap<string, StyleRule>,
	): Map<string, StyleRule> {
		const next = new Map<string, StyleRule>();

		for (const [id, entry] of proposed) {
			if (entry.id !== id) {
				throw new Error(
					`Rule state key ${JSON.stringify(id)} does not match record ID ${JSON.stringify(entry.id)}`,
				);
			}

			const candidate = {
				...entry,
				revisions: trimRuleRevisions(entry.revisions, this.#maxRevisions),
			};
			const result = StyleRuleSchema.safeParse(candidate);
			if (!result.success) {
				throw new Error(
					`Invalid rule record ${JSON.stringify(id)}: ${result.error.message}`,
				);
			}
			next.set(
				id,
				this.#applyRevisionInvariant(this.#normalizeRule(result.data)),
			);
		}

		for (const id of this.#rules.keys()) {
			if (!next.has(id)) {
				throw new Error(
					`Rule ${JSON.stringify(id)} cannot be removed; commit a tombstone instead`,
				);
			}
		}

		return next;
	}

	/**
	 * Guarantee that CSS-changing commits carry matching revision metadata.
	 *
	 * A service is expected to append a revision with its own summary; this is
	 * a safety net so snapshots and metadata can never drift.
	 */
	#applyRevisionInvariant(rule: StyleRule): StyleRule {
		if (rule.deletedAt !== undefined) {
			return rule;
		}

		const previous = this.#rules.get(rule.id);
		const cssChanged = previous === undefined || previous.css !== rule.css;
		const latest = rule.revisions[rule.revisions.length - 1];
		if (!cssChanged || latest?.version === rule.version) {
			return rule;
		}

		return {
			...rule,
			revisions: appendRuleRevision(
				rule.revisions,
				createRuleRevision(rule.version, rule.updatedAt, undefined),
				this.#maxRevisions,
			),
		};
	}

	/**
	 * Compute every file change needed to persist the next state.
	 */
	async #planChanges(
		next: ReadonlyMap<string, StyleRule>,
	): Promise<MutationPlan> {
		const planned = new Map<string, PlannedChange>();
		const plan = (change: PlannedChange): void => {
			planned.set(change.target, change);
		};
		const changed: StyleRule[] = [];
		const stylesheets: CommittedStylesheet[] = [];

		for (const [id, rule] of next) {
			const previous = this.#rules.get(id);
			if (
				previous !== undefined &&
				serializeRule(previous) === serializeRule(rule)
			) {
				continue;
			}
			changed.push(cloneRule(rule));

			if (rule.deletedAt !== undefined) {
				if (previous === undefined || previous.deletedAt === undefined) {
					plan({
						target: this.stylesheetPath(id),
						content: null,
						kind: "stylesheet",
					});
					stylesheets.push({
						ruleId: id,
						path: this.stylesheetPath(id),
						css: null,
					});
				}
			} else {
				const stylesheetChanged =
					previous === undefined ||
					previous.deletedAt !== undefined ||
					previous.css !== rule.css;
				if (stylesheetChanged) {
					plan({
						target: this.stylesheetPath(id),
						content: rule.css,
						kind: "stylesheet",
					});
					stylesheets.push({
						ruleId: id,
						path: this.stylesheetPath(id),
						css: rule.css,
					});
				}
				if (previous === undefined || previous.css !== rule.css) {
					plan({
						target: this.historyPath(id, rule.version),
						content: rule.css,
						kind: "history",
					});
				}
			}

			const keptFiles = new Set(
				rule.revisions.map((revision) => `${revision.version}.css`),
			);
			for (const entry of await this.#readDir(this.historyDirectory(id))) {
				if (/^\d+\.css$/.test(entry) && !keptFiles.has(entry)) {
					plan({
						target: join(this.historyDirectory(id), entry),
						content: null,
						kind: "history",
					});
				}
			}
		}

		plan({
			target: this.indexPath,
			content: this.#serializeIndex(next),
			kind: "index",
		});

		const order: Record<PlannedChange["kind"], number> = {
			stylesheet: 0,
			history: 1,
			index: 2,
		};
		const files = [...planned.values()].sort((a, b) => {
			const kindOrder = order[a.kind] - order[b.kind];
			return kindOrder !== 0 ? kindOrder : a.target < b.target ? -1 : 1;
		});

		return { files, changed, stylesheets };
	}

	/**
	 * Stage, rename, and roll back a complete set of file changes.
	 */
	async #commit(
		changes: readonly PlannedChange[],
		stylesheets: readonly CommittedStylesheet[],
		next: Map<string, StyleRule>,
	): Promise<{ ok: true } | { ok: false; error: Error }> {
		const backups = new Map<string, string | null>();
		const staged: StagedChange[] = [];

		try {
			for (const change of changes) {
				backups.set(
					change.target,
					(await this.#readText(change.target)) ?? null,
				);
			}

			for (const change of changes) {
				if (change.content === null) {
					continue;
				}
				await this.#fileSystem.mkdir(dirname(change.target), {
					recursive: true,
				});
				const tempPath = `${change.target}.${randomUUID()}.tmp`;
				await this.#fileSystem.writeFile(tempPath, change.content);
				staged.push({ change, tempPath });
			}
		} catch (error) {
			await this.#removeTemps(staged);
			return { ok: false, error: toError(error) };
		}

		if (stylesheets.length > 0) {
			await this.#notifyStylesheetPlans(stylesheets);
		}

		const committed: PlannedChange[] = [];
		try {
			for (const change of changes) {
				const stagedChange = staged.find(
					(entry) => entry.change.target === change.target,
				);
				if (change.content === null) {
					await this.#withTransientRetry(() =>
						this.#fileSystem.rm(change.target, { force: true }),
					);
				} else if (stagedChange !== undefined) {
					await this.#withTransientRetry(() =>
						this.#fileSystem.rename(stagedChange.tempPath, change.target),
					);
				}
				committed.push(change);
			}
		} catch (error) {
			await this.#removeTemps(staged);
			await this.#restore(committed, backups);
			if (stylesheets.length > 0) {
				await this.#notifyRestoredStylesheets(stylesheets, backups);
			}
			return { ok: false, error: toError(error) };
		}

		this.#rules.clear();
		for (const [id, rule] of next) {
			this.#rules.set(id, rule);
		}

		return { ok: true };
	}

	/**
	 * Report the post-rollback disk state for every previously announced
	 * stylesheet effect.
	 */
	async #notifyRestoredStylesheets(
		stylesheets: readonly CommittedStylesheet[],
		backups: ReadonlyMap<string, string | null>,
	): Promise<void> {
		const restored: CommittedStylesheet[] = [];
		for (const stylesheet of stylesheets) {
			let css: string | null;
			try {
				css = (await this.#readText(stylesheet.path)) ?? null;
			} catch {
				// The target could not be read back; fall back to the pre-write
				// backup so the planned content is not left expected.
				css = backups.get(stylesheet.path) ?? null;
			}
			restored.push({
				ruleId: stylesheet.ruleId,
				path: stylesheet.path,
				css,
			});
		}
		await this.#notifyStylesheetPlans(restored);
	}

	/**
	 * Restore previously committed files in reverse order.
	 */
	async #restore(
		committed: readonly PlannedChange[],
		backups: ReadonlyMap<string, string | null>,
	): Promise<void> {
		for (const change of [...committed].reverse()) {
			const previous = backups.get(change.target) ?? null;
			try {
				if (previous === null) {
					await this.#withTransientRetry(() =>
						this.#fileSystem.rm(change.target, { force: true }),
					);
				} else {
					await this.#writeFileAtomic(change.target, previous);
				}
			} catch {
				// Rollback is best effort; the returned error still reports failure.
			}
		}
	}

	/**
	 * Remove any staged temporary files.
	 */
	async #removeTemps(staged: readonly StagedChange[]): Promise<void> {
		for (const entry of staged) {
			try {
				await this.#fileSystem.rm(entry.tempPath, { force: true });
			} catch {
				// A leftover temp file is harmless and never part of the index.
			}
		}
	}

	/**
	 * Notify listeners sequentially, isolating listener failures.
	 */
	async #notify(changes: CommittedRuleChanges): Promise<void> {
		for (const listener of this.#listeners) {
			try {
				await listener(changes);
			} catch {
				// A listener failure cannot roll back an already committed write.
			}
		}
	}

	/**
	 * Notify pre-write stylesheet listeners sequentially, isolating failures.
	 */
	async #notifyStylesheetPlans(
		stylesheets: readonly CommittedStylesheet[],
	): Promise<void> {
		for (const listener of this.#stylesheetPlanListeners) {
			try {
				await listener(stylesheets);
			} catch {
				// Suppression marking must never block or fail a write.
			}
		}
	}

	/**
	 * Serialize tasks through the single-writer queue.
	 */
	#enqueue<T>(task: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(task, task);
		this.#queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * Copy the in-memory state for a mutator.
	 */
	#snapshot(): Map<string, StyleRule> {
		const copy = new Map<string, StyleRule>();
		for (const [id, rule] of this.#rules) {
			copy.set(id, cloneRule(rule));
		}
		return copy;
	}

	/**
	 * Serialize the index with rules sorted by ID.
	 */
	#serializeIndex(rules: ReadonlyMap<string, StyleRule>): string {
		const sorted = [...rules.values()]
			.map(cloneRule)
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		return `${JSON.stringify({ version: RULES_INDEX_VERSION, rules: sorted }, null, 2)}\n`;
	}

	/**
	 * Read UTF-8 text, treating a missing file as absent.
	 */
	async #readText(path: string): Promise<string | undefined> {
		try {
			return await this.#fileSystem.readFile(path);
		} catch (error) {
			if (isNotFound(error)) {
				return undefined;
			}
			throw error;
		}
	}

	/**
	 * Read directory entries, treating a missing directory as empty.
	 */
	async #readDir(path: string): Promise<string[]> {
		try {
			return await this.#fileSystem.readdir(path);
		} catch (error) {
			if (isNotFound(error)) {
				return [];
			}
			throw error;
		}
	}

	/**
	 * Remove a file if it exists.
	 */
	async #removeIfExists(path: string): Promise<void> {
		await this.#fileSystem.rm(path, { force: true });
	}

	/**
	 * Retry transient sharing-violation errors (`EPERM`, `EACCES`, `EBUSY`)
	 * with short exponential backoff inside a bounded total budget.
	 */
	async #withTransientRetry<T>(operation: () => Promise<T>): Promise<T> {
		const deadline = Date.now() + TRANSIENT_RETRY_BUDGET_MS;
		let delayMs = TRANSIENT_RETRY_INITIAL_DELAY_MS;
		for (;;) {
			try {
				return await operation();
			} catch (error) {
				const remaining = deadline - Date.now();
				if (!isTransientFileSystemError(error) || remaining <= 0) {
					throw error;
				}
				const waitMs = Math.min(
					delayMs,
					TRANSIENT_RETRY_MAX_DELAY_MS,
					remaining,
				);
				await sleep(waitMs);
				delayMs = Math.min(delayMs * 2, TRANSIENT_RETRY_MAX_DELAY_MS);
			}
		}
	}

	/**
	 * Write a file atomically through a temporary sibling and rename.
	 */
	async #writeFileAtomic(path: string, content: string): Promise<void> {
		await this.#fileSystem.mkdir(dirname(path), { recursive: true });
		const tempPath = `${path}.${randomUUID()}.tmp`;
		try {
			await this.#fileSystem.writeFile(tempPath, content);
			await this.#withTransientRetry(() =>
				this.#fileSystem.rename(tempPath, path),
			);
		} catch (error) {
			try {
				await this.#fileSystem.rm(tempPath, { force: true });
			} catch {
				// Ignore cleanup failures; the original error is what matters.
			}
			throw error;
		}
	}
}
