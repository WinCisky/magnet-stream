import { MAX_ROWS, mergeCopies, toCopy, type Copy, type Outcome, type Plugin, type ResultsPage, type Row } from "@magnet-stream/search-plugin";
import { search, type PluginFailure } from "./plugin-client";
import { sortRows, type SortOrder } from "./results-view";

/** How long the first list waits for the other plugins once there are results. */
export const FIRST_LIST_WAIT_MS = 3_000;

export type PluginState = { plugin: Plugin } & ({ status: "waiting" | "answered" } | { status: "failed"; failure: PluginFailure });

export interface SearchSnapshot {
	/** The list as shown. The same array until something the user did changes it. */
	rows: readonly Row[];
	order: SortOrder;
	/** In the order the plugins were given. A plugin asked for a further page stays "answered". */
	plugins: readonly PluginState[];
	/** Whether any plugin is being asked for anything. */
	searching: boolean;
	/** New rows that `showMore()` would add. */
	waiting: number;
	/** Whether pages asked for by `showMore()` are on their way. */
	asking: boolean;
	/** Whether `showMore()` would ask for further pages. */
	more: boolean;
}

export interface SearchRunOptions {
	/** Been through `cleanQuery`. */
	query: string;
	/** The plugins that are on, in the order of the plugins page. */
	plugins: readonly Plugin[];
	order?: SortOrder;
	onChange: (snapshot: SearchSnapshot) => void;
	search?: typeof search;
}

interface Source {
	index: number;
	plugin: Plugin;
	busy: boolean;
	answered: boolean;
	failure?: PluginFailure;
	/** The page to ask for next, or again after a failure; undefined for the first one. */
	cursor?: string;
	/** Keys of all its results, to notice when it only repeats itself. */
	keys: Set<string>;
	received: number;
}

/**
 * One search over several plugins, from its creation to `cancel()`.
 *
 * The rows shown change only on `showMore()` and `setOrder()`, and when pages arrive that
 * `showMore()` asked for while nothing was waiting. Whatever else arrives waits, further
 * copies of rows already shown included: those aren't counted in `waiting`, and are merged
 * at the user's next `showMore()` or `setOrder()`.
 */
export class SearchRun {
	private readonly query: string;
	private readonly onChange: (snapshot: SearchSnapshot) => void;
	private readonly ask: typeof search;
	private readonly plugins: readonly Plugin[];
	private readonly sources: Source[];
	private readonly controller = new AbortController();
	private order: SortOrder;
	private shown: Copy[] = [];
	private held: Copy[] = [];
	/** Keys of the copies shown and held: at most `MAX_ROWS`. */
	private readonly known = new Set<string>();
	private rows: readonly Row[] = [];
	private firstListTimer: ReturnType<typeof setTimeout> | undefined;
	private current: SearchSnapshot;

	constructor(options: SearchRunOptions) {
		this.query = options.query;
		this.plugins = options.plugins;
		this.order = options.order ?? "seeders";
		this.onChange = options.onChange;
		this.ask = options.search ?? search;
		this.sources = options.plugins.map((plugin, index) => ({ index, plugin, busy: false, answered: false, keys: new Set(), received: 0 }));
		for (const source of this.sources) void this.request(source, false);
		this.current = this.build();
	}

	get snapshot(): SearchSnapshot {
		return this.current;
	}

	/** Shows what is waiting and asks for the next pages. Does nothing before the first list. */
	showMore(): void {
		if (this.controller.signal.aborted || this.rows.length === 0) return;
		// With nothing to show now, the click was for the pages: they are shown when they arrive.
		const join = this.countWaiting() === 0;
		this.showHeld();
		for (const source of this.sources) if (this.hasMore(source)) void this.request(source, join);
		this.changed();
	}

	setOrder(order: SortOrder): void {
		if (this.controller.signal.aborted) return;
		this.order = order;
		const visible = new Set(this.rows.map((r) => r.key));
		this.shown.push(...this.held.filter((c) => visible.has(c.key)));
		this.held = this.held.filter((c) => !visible.has(c.key));
		this.updateRows();
		this.changed();
	}

	/** Asks again the plugins that failed, for the page that failed. */
	retry(): void {
		if (this.controller.signal.aborted) return;
		for (const source of this.sources) {
			if (!source.failure) continue;
			source.failure = undefined;
			source.answered = false;
			void this.request(source, false);
		}
		this.changed();
	}

	/** Stops every request. Nothing changes and nobody is told anything afterwards. */
	cancel(): void {
		clearTimeout(this.firstListTimer);
		this.controller.abort();
	}

	private async request(source: Source, join: boolean): Promise<void> {
		source.busy = true;
		let outcome: Outcome<ResultsPage, PluginFailure>;
		try {
			outcome = await this.ask(source.plugin, this.query, source.cursor, this.controller.signal);
		} catch {
			// The client only rejects when cancelled. Anything else must not leave the plugin waiting for ever.
			outcome = { ok: false, failure: { code: "invalid" } };
		}
		if (this.controller.signal.aborted) return;
		source.busy = false;
		if (outcome.ok) this.receive(source, outcome.value, join);
		else source.failure = outcome.failure;
		this.showFirstList();
		this.changed();
	}

	private receive(source: Source, page: ResultsPage, join: boolean): void {
		source.answered = true;
		const before = source.keys.size;
		for (const result of page.results) {
			const copy = toCopy(result, source.index, source.received++);
			source.keys.add(copy.key);
			if (!this.known.has(copy.key)) {
				if (this.known.size >= MAX_ROWS) continue;
				this.known.add(copy.key);
			}
			(join ? this.shown : this.held).push(copy);
		}
		// A plugin that ignores the cursor would otherwise have further pages for ever.
		const repeats = source.keys.size === before || page.next === source.cursor;
		source.cursor = repeats ? undefined : page.next;
		if (join) this.updateRows();
	}

	/** While nothing is shown: when every plugin has answered, or a while after the first results. */
	private showFirstList(): void {
		if (this.rows.length > 0 || this.held.length === 0) return;
		if (!this.sources.some((s) => s.busy)) {
			clearTimeout(this.firstListTimer);
			this.showHeld();
			return;
		}
		this.firstListTimer ??= setTimeout(() => {
			this.showHeld();
			this.changed();
		}, FIRST_LIST_WAIT_MS);
	}

	private showHeld(): void {
		this.shown.push(...this.held);
		this.held = [];
		this.updateRows();
	}

	private hasMore(source: Source): boolean {
		return this.rows.length > 0 && source.answered && !source.busy && !source.failure && source.cursor !== undefined && this.known.size < MAX_ROWS;
	}

	private countWaiting(): number {
		if (this.rows.length === 0) return 0;
		const visible = new Set(this.rows.map((r) => r.key));
		return new Set(this.held.map((c) => c.key).filter((key) => !visible.has(key))).size;
	}

	private updateRows(): void {
		this.rows = sortRows(mergeCopies(this.shown, this.plugins), this.order);
	}

	private changed(): void {
		this.current = this.build();
		this.onChange(this.current);
	}

	private build(): SearchSnapshot {
		return {
			rows: this.rows,
			order: this.order,
			plugins: this.sources.map(({ plugin, failure, answered }) => (failure ? { plugin, status: "failed", failure } : { plugin, status: answered ? "answered" : "waiting" })),
			searching: this.sources.some((s) => s.busy),
			waiting: this.countWaiting(),
			asking: this.sources.some((s) => s.busy && s.answered),
			more: this.sources.some((s) => this.hasMore(s)),
		};
	}
}
