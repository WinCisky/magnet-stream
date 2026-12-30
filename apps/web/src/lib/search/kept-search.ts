import type { Plugin } from "@magnet-stream/search-plugin";
import { search } from "./plugin-client";
import { NO_FILTER, type ResultFilter, type SortOrder } from "./results-view";
import { SearchRun, type SearchSnapshot } from "./search-run";

export interface ShownSearch {
	query: string;
	snapshot: SearchSnapshot;
	filter: ResultFilter;
	/** Where the page was when it was left, and the row it was left for. The same object as long as the search is. */
	place: { scrollY: number; row: string | null };
}

export interface KeptSearchOptions {
	onChange: (shown: ShownSearch | null) => void;
	/** Whether a plugin is on now. One turned off or removed since the search began is asked nothing more, and what it still sends is dropped. */
	isOn: (plugin: Plugin) => boolean;
	search?: typeof search;
}

/**
 * The page's one search. It lasts while the player, the file list or another page shows, so that
 * the way back asks nothing (docs/design.md § 5.6), until another starts or no plugin is on.
 */
export class KeptSearch {
	shown: ShownSearch | null = null;
	private readonly options: KeptSearchOptions;
	private readonly ask: typeof search;
	private run: SearchRun | undefined;
	private asked = "";
	private order: SortOrder = "seeders";
	private filter = NO_FILTER;

	constructor(options: KeptSearchOptions) {
		this.options = options;
		this.ask = async (plugin, ...request) => {
			const answer = options.isOn(plugin) ? await (options.search ?? search)(plugin, ...request) : undefined;
			// An empty page is a plugin's last one.
			return answer && options.isOn(plugin) ? answer : { ok: true, value: { results: [], dropped: 0 } };
		};
	}

	/** Asks the plugins, whatever is kept. */
	start(query: string, plugins: readonly Plugin[]): void {
		this.run?.cancel();
		const place = { scrollY: 0, row: null };
		const tell = (snapshot: SearchSnapshot) => this.set({ query, snapshot, filter: this.filter, place });
		this.run = new SearchRun({ query, plugins, order: this.order, search: this.ask, onChange: tell });
		this.asked = question(query, plugins);
		tell(this.run.snapshot);
	}

	/** For an address: what is kept when it is of the same words and the same plugins, else asks anew. */
	resume(query: string, plugins: readonly Plugin[]): void {
		if (!this.run || this.asked !== question(query, plugins)) this.start(query, plugins);
	}

	showMore(): void {
		this.run?.showMore();
	}

	retry(): void {
		this.run?.retry();
	}

	setOrder(order: SortOrder): void {
		this.order = order;
		this.run?.setOrder(order);
	}

	/** Like the order, it lasts for the searches that follow. */
	setFilter(filter: ResultFilter): void {
		this.filter = filter;
		if (this.shown) this.set({ ...this.shown, filter });
	}

	end(): void {
		this.run?.cancel();
		this.run = undefined;
		this.set(null);
	}

	private set(shown: ShownSearch | null): void {
		this.shown = shown;
		this.options.onChange(shown);
	}
}

function question(query: string, plugins: readonly Plugin[]): string {
	return JSON.stringify([query, plugins]);
}
