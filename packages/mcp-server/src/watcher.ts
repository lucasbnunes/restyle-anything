import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { StyleRule } from "@restyle-anything/shared";
import { normalizeCssNewlines } from "@restyle-anything/shared";
import type { FSWatcher } from "chokidar";
import { watch } from "chokidar";
import { decodeRuleId } from "./storage.js";

/**
 * Default per-file debounce for stylesheet events.
 */
export const DEFAULT_WATCH_DEBOUNCE_MS = 200;

/**
 * A genuinely external stylesheet edit that the caller must commit.
 *
 * `css` is normalized to LF line endings and is guaranteed to differ from the
 * in-memory rule's CSS.
 */
export interface ExternalStylesheetEdit {
	ruleId: string;
	css: string;
}

/**
 * Options for {@link StylesheetWatcher}.
 */
export interface StylesheetWatcherOptions {
	/** Directory containing `<encoded-rule-id>.css` files. */
	stylesDir: string;
	/** Current committed rule lookup, used for exact content comparison. */
	lookupRule: (ruleId: string) => StyleRule | undefined;
	/**
	 * Called once per settled genuine edit. The callback must route the
	 * resulting mutation through the storage single-writer queue; the watcher
	 * itself never writes disk state.
	 */
	onExternalEdit: (edit: ExternalStylesheetEdit) => void | Promise<void>;
	/** Called once when an active stylesheet file is deleted externally. */
	onExternalDelete?: (ruleId: string) => void | Promise<void>;
	/** Debounce window per file. Defaults to 200 ms. */
	debounceMs?: number;
}

/**
 * Watch editable rule stylesheets and report genuine external edits.
 *
 * Every filesystem event restarts that file's debounce timer. After the timer
 * fires, the content is read, normalized, and compared exactly with the
 * in-memory rule. Expected internal writes and identical saves are ignored, so
 * only real differences reach the callback and no duplicate revision can be
 * produced by an event burst.
 */
export class StylesheetWatcher {
	readonly #stylesDir: string;
	readonly #resolvedStylesDir: string;
	readonly #lookupRule: (ruleId: string) => StyleRule | undefined;
	readonly #onExternalEdit: (
		edit: ExternalStylesheetEdit,
	) => void | Promise<void>;
	readonly #onExternalDelete:
		| ((ruleId: string) => void | Promise<void>)
		| undefined;
	readonly #debounceMs: number;
	readonly #timers = new Map<string, NodeJS.Timeout>();
	readonly #expected = new Map<string, string | null>();
	/** Paths whose current settle chain already used its one empty-read retry. */
	readonly #emptyRetries = new Set<string>();
	/** Paths whose current settle chain already used its one transient-read retry. */
	readonly #readRetries = new Set<string>();
	readonly #generations = new Map<string, number>();
	readonly #pending = new Map<string, Promise<void>>();
	#watcher: FSWatcher | undefined;
	#stopped = false;

	constructor(options: StylesheetWatcherOptions) {
		this.#stylesDir = options.stylesDir;
		this.#resolvedStylesDir = resolve(options.stylesDir);
		this.#lookupRule = options.lookupRule;
		this.#onExternalEdit = options.onExternalEdit;
		this.#onExternalDelete = options.onExternalDelete;
		this.#debounceMs = options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
	}

	/**
	 * Begin watching the stylesheet directory.
	 */
	async start(): Promise<void> {
		if (this.#watcher !== undefined) {
			return;
		}
		this.#stopped = false;
		const stabilityThreshold = Math.max(10, Math.floor(this.#debounceMs / 4));
		const pollInterval = Math.max(10, Math.floor(stabilityThreshold / 2));
		const watcher = watch(this.#stylesDir, {
			ignoreInitial: true,
			depth: 0,
			ignored: (filePath) =>
				resolve(filePath) !== this.#resolvedStylesDir &&
				!filePath.endsWith(".css"),
			awaitWriteFinish: {
				stabilityThreshold,
				pollInterval,
			},
		});
		this.#watcher = watcher;
		watcher.on("add", (path) => this.#schedule(path));
		watcher.on("change", (path) => this.#schedule(path));
		watcher.on("unlink", (path) => this.#schedule(path));
		await new Promise<void>((onReady, onError) => {
			const handleReady = (): void => {
				watcher.off("error", handleError);
				watcher.on("error", () => undefined);
				onReady();
			};
			const handleError = (error: unknown): void => {
				watcher.off("ready", handleReady);
				onError(error);
			};
			watcher.once("ready", handleReady);
			watcher.once("error", handleError);
		});
	}

	/**
	 * Stop watching and wait for callbacks that already started.
	 */
	async stop(): Promise<void> {
		this.#stopped = true;
		for (const timer of this.#timers.values()) {
			clearTimeout(timer);
		}
		this.#timers.clear();
		const watcher = this.#watcher;
		this.#watcher = undefined;
		if (watcher !== undefined) {
			await watcher.close();
		}
		await Promise.allSettled(this.#pending.values());
		this.#pending.clear();
		this.#expected.clear();
		this.#emptyRetries.clear();
		this.#readRetries.clear();
		this.#generations.clear();
	}

	/**
	 * Record content that storage is about to commit itself.
	 *
	 * A matching filesystem event is suppressed until committed rule state
	 * reflects it or a rollback supersedes it. `null` marks an expected
	 * deletion.
	 */
	markExpected(path: string, css: string | null): void {
		this.#expected.set(
			resolve(path),
			css === null ? null : normalizeCssNewlines(css),
		);
	}

	/**
	 * Restart the debounce timer for one changed path.
	 */
	#schedule(path: string): void {
		if (this.#stopped) {
			return;
		}
		const canonical = resolve(path);
		// A fresh filesystem event starts a new settle chain, so it earns a
		// fresh empty-read retry and supersedes any in-flight settle read.
		const generation = (this.#generations.get(canonical) ?? 0) + 1;
		this.#generations.set(canonical, generation);
		this.#emptyRetries.delete(canonical);
		this.#readRetries.delete(canonical);
		this.#scheduleSettle(canonical, generation);
	}

	/**
	 * Restart the debounce timer without resetting empty-read retry state.
	 */
	#scheduleSettle(path: string, generation: number): void {
		if (this.#stopped) {
			return;
		}
		const canonical = resolve(path);
		const existing = this.#timers.get(canonical);
		if (existing !== undefined) {
			clearTimeout(existing);
		}
		const timer = setTimeout(() => {
			this.#timers.delete(canonical);
			this.#enqueue(canonical, () => this.#settle(canonical, generation));
		}, this.#debounceMs);
		this.#timers.set(canonical, timer);
	}

	/**
	 * Handle one settled event after its debounce window.
	 */
	async #settle(path: string, generation: number): Promise<void> {
		const canonical = resolve(path);
		if (this.#stopped || this.#generations.get(canonical) !== generation) {
			return;
		}
		const encoded = basename(canonical).replace(/\.css$/, "");
		const ruleId = decodeRuleId(encoded);
		if (ruleId === undefined) {
			return;
		}

		// Snapshot expectation before reading so if it changes during the read
		// (e.g. a failed commit rolls back), we reschedule and re-read rather
		// than comparing against stale pre-read expectation state.
		const expectedBefore = this.#expected.get(canonical);

		let content: string | undefined;
		try {
			content = normalizeCssNewlines(await readFile(canonical, "utf8"));
		} catch (error) {
			if (this.#stopped || this.#generations.get(canonical) !== generation) {
				return;
			}
			if (!isNotFound(error)) {
				// Retry once on transient read errors (e.g. Windows EBUSY/EPERM
				// right after an atomic rename rollback); drop on a second error.
				if (this.#readRetries.has(canonical)) {
					this.#readRetries.delete(canonical);
					return;
				}
				this.#readRetries.add(canonical);
				this.#scheduleSettle(canonical, generation);
				return;
			}
		}

		if (this.#stopped || this.#generations.get(canonical) !== generation) {
			return;
		}
		this.#readRetries.delete(canonical);

		const expectedAfter = this.#expected.get(canonical);
		if (expectedAfter !== expectedBefore) {
			this.#scheduleSettle(canonical, generation);
			return;
		}

		const rule = this.#lookupRule(ruleId);
		if (rule === undefined) {
			if (expectedAfter === null) {
				this.#expected.delete(canonical);
			}
			return;
		}

		// Retire the expectation only once committed in-memory rule state
		// already reflects it (or rollback has restored it to match the rule).
		if (expectedAfter !== undefined) {
			const committedMatches =
				expectedAfter === null
					? rule.deletedAt !== undefined
					: rule.deletedAt === undefined && rule.css === expectedAfter;
			if (committedMatches) {
				this.#expected.delete(canonical);
			}
		}

		if (content === undefined) {
			this.#emptyRetries.delete(canonical);
			if (expectedAfter === null) {
				return;
			}
			if (rule.deletedAt !== undefined) {
				return;
			}
			if (this.#onExternalDelete !== undefined) {
				this.#expected.delete(canonical);
				await this.#onExternalDelete(ruleId);
			}
			return;
		}

		if (content !== "") {
			this.#emptyRetries.delete(canonical);
		}
		if (expectedAfter !== undefined && expectedAfter === content) {
			return;
		}
		if (rule.deletedAt !== undefined) {
			return;
		}
		if (content === rule.css) {
			return;
		}
		if (content === "") {
			// An empty settled read means a write is likely still in progress
			// (e.g. an in-place save caught between truncate and write), since
			// size stability alone cannot prove the writer finished. Reschedule
			// once; a second empty read drops the event without reporting, so
			// empty content never becomes a rule update.
			if (this.#emptyRetries.has(canonical)) {
				this.#emptyRetries.delete(canonical);
				return;
			}
			this.#emptyRetries.add(canonical);
			this.#scheduleSettle(canonical, generation);
			return;
		}

		this.#expected.delete(canonical);
		await this.#onExternalEdit({ ruleId, css: content });
	}

	/**
	 * Serialize callback work per path without blocking later events.
	 */
	#enqueue(path: string, task: () => Promise<void>): void {
		const previous = this.#pending.get(path) ?? Promise.resolve();
		const next = previous.then(task, task);
		this.#pending.set(path, next);
		const cleanup = (): void => {
			if (this.#pending.get(path) === next) {
				this.#pending.delete(path);
			}
		};
		// Callback failures must not become unhandled rejections or stop the
		// watcher; the committed storage state remains authoritative.
		void next.then(cleanup, cleanup);
	}
}

function isNotFound(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}
