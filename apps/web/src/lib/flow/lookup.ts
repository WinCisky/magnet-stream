/** Looking a torrent up, from its magnet to its list of files: one at a time, whichever page shows it. */
import type { Metainfo } from "@magnet-stream/engine/metainfo";
import type { Diagnostics, SessionRecorder } from "$lib/diagnostics/recorder";
import { LOOKUP_CAP_MS, type TorrentFile, type TorrentMetadata } from "$lib/magnet/api";
import { isVideoFile } from "$lib/magnet/files";
import { LookupFailedError, type LookupProgress } from "$lib/torrent/lookup-wait";
import type { LookupResult, PageSession } from "$lib/torrent/page-session";

/** How long a failed lookup keeps its session, for a retry on the same connections. */
export const FAILED_SESSION_IDLE_MS = 120_000;

export interface LookupRequest {
	magnet: string;
	/** The file asked for, played if it is a video. */
	file: number | null;
	/** The bytes of a .torrent file. Its session takes them over. */
	torrent?: ArrayBuffer;
}

export type LookupSession = Pick<PageSession, "lookup" | "retry" | "retryable" | "close" | "onDiag" | "onLookupProgress">;

export interface OpenTorrent<S extends LookupSession = PageSession> {
	magnet: string;
	metadata: TorrentMetadata;
	meta: Metainfo;
	seeders: number;
	videos: { file: TorrentFile; index: number }[];
	session: S;
}

export type LookupOutcome<S extends LookupSession = PageSession> =
	/** `file` is the video to play, null when there are several to pick from. */
	{ ok: true; torrent: OpenTorrent<S>; file: number | null } | { ok: false; message: string };

export interface LookupState {
	looking: boolean;
	progress: LookupProgress | null;
	/** What to look up again on the session that failed, while it is kept. */
	failed: Omit<LookupRequest, "torrent"> | null;
}

export const NOT_LOOKING: LookupState = { looking: false, progress: null, failed: null };

export interface LookupOptions<S extends LookupSession> {
	open: () => S;
	diagnostics: Pick<Diagnostics, "session" | "metadataApi" | "count">;
	onChange: (state: LookupState) => void;
}

export class Lookup<S extends LookupSession = PageSession> {
	state = NOT_LOOKING;
	private readonly options: LookupOptions<S>;
	/** Of the lookup under way, of the one that failed, or of the torrent that is open. */
	private session: S | null = null;
	private recorder: SessionRecorder | null = null;
	private failedTimer: ReturnType<typeof setTimeout> | undefined;
	/** Changes when a lookup starts or is given up: one that ends in another turn is too late. */
	private turn = 0;

	constructor(options: LookupOptions<S>) {
		this.options = options;
	}

	/** Undefined when it was given up meanwhile: there is nothing to do or to show then. */
	async look(request: LookupRequest): Promise<LookupOutcome<S> | undefined> {
		const { magnet, file, torrent } = request;
		const { diagnostics } = this.options;
		const again = !torrent && this.state.failed?.magnet === magnet && this.session?.retryable === true;
		if (again) {
			clearTimeout(this.failedTimer);
			this.recorder?.retried();
		} else {
			this.close();
			this.open();
		}
		const session = this.session!;
		const recorder = this.recorder!;
		const turn = ++this.turn;
		this.set({ looking: true, progress: null, failed: null });

		const started = performance.now();
		let found: LookupResult;
		try {
			found = await (again ? session.retry() : session.lookup(magnet, { capMs: LOOKUP_CAP_MS, ...(torrent ? { torrent } : {}) }));
		} catch (e) {
			if (turn !== this.turn) return undefined;
			const message = e instanceof Error ? e.message : "Something went wrong.";
			diagnostics.metadataApi(performance.now() - started, e instanceof LookupFailedError ? `lookup ${e.reason}` : message);
			if (e instanceof LookupFailedError && session.retryable) {
				recorder.failed(e.reason, e.progress);
				this.failedTimer = setTimeout(() => this.close(), FAILED_SESSION_IDLE_MS);
				this.set({ looking: false, progress: null, failed: { magnet, file } });
			} else {
				this.close();
			}
			return { ok: false, message };
		}
		if (turn !== this.turn) return undefined;
		diagnostics.metadataApi(performance.now() - started, null);
		recorder.listed(found.source);

		const { metadata, meta, seeders } = found;
		const videos = metadata.files.map((f, index) => ({ file: f, index })).filter((v) => isVideoFile(v.file.path));
		if (videos.length === 0) {
			diagnostics.count("no_video_in_magnet");
			this.close();
			return { ok: false, message: "No video file was found in this magnet." };
		}
		this.set(NOT_LOOKING);
		const wanted = videos.length === 1 ? videos[0] : videos.find((v) => v.index === file);
		return { ok: true, torrent: { magnet, metadata, meta, seeders, videos, session }, file: wanted?.index ?? null };
	}

	/** Gives up the lookup under way. A torrent that is open stays so, and so does what a failure kept. */
	cancel(): void {
		if (this.state.looking) this.close();
	}

	/** Leaves nothing open. */
	close(): void {
		this.turn++;
		clearTimeout(this.failedTimer);
		this.session?.close();
		this.session = null;
		this.recorder?.end();
		this.recorder = null;
		this.set(NOT_LOOKING);
	}

	private open(): void {
		const session = this.options.open();
		const recorder = this.options.diagnostics.session();
		session.onDiag = (d) => recorder.update(d);
		session.onLookupProgress = (progress) => {
			if (session === this.session && this.state.looking) this.set({ ...this.state, progress });
		};
		this.session = session;
		this.recorder = recorder;
	}

	private set(state: LookupState): void {
		this.state = state;
		this.options.onChange(state);
	}
}
