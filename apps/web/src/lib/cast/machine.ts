// Casting (U4-03; UX-Q1 path B: Cast Web Sender SDK + our receiver, the
// bytes over a WebRTC data channel; docs/player.md › Casting): the state
// machine between the player UI and the Cast adapter.
//
// Pure and sans-IO. `step(state, event)` returns the next state and the
// commands the host runs, in order; the input state is never changed. The
// machine never reads a clock (timers are commands, `startTimer` /
// `cancelTimer`, and come back as `timeout` events), never touches the
// network, the DOM or storage, and never logs.
//
// - Every (state, event) pair is in `TABLE`: a handler, or `IGNORE` (the
//   state comes back as it was, with no command). Before the table, an
//   adapter event from another cast (`cast` ≠ `ctx.castId`) is dropped the
//   same way (`fromOtherCast`): a late answer to a cast that is over can't
//   act on the next one.
// - Every state but `unavailable` and `available` arms exactly one timer
//   (`TIMER_OF`), so nothing waits forever for an event that never comes.
// - Every way out of a cast gives playback back to the page
//   (`resumeLocal`) at the last known position: the receiver's last media
//   status, or a seek asked for since, or where the cast started.
// - A lost session gets `maxRejoins` (1) rejoin attempts per cast
//   (`reconnecting`); after that, or on any fatal error or timeout, the
//   cast ends (`error`: one status line) and the page plays on.
// - A file that can't be cast (`canCast` false, or one the receiver
//   refused: every file is tried first) never leaves `available`: `cast` is ignored there.
// - Device names are opaque (`DeviceLabel`): they stringify and serialise
//   as "[device]", so neither the state nor a command can log one. Only
//   `deviceName` reads it, for the "Playing on <device>" line.

import { audioChoice, sameAudio, type AudioChoice } from "./audio.ts";

// ---------------------------------------------------------------------------
// Timeouts (ms) and the configuration

/** `connecting`, until a device is picked (the browser's device picker is open). */
export const PICK_TIMEOUT_MS = 60_000;
/** `connecting`, from the pick (`sessionStarting`) until the session is ready (receiver launched, data channel open). */
export const CONNECT_TIMEOUT_MS = 30_000;
/** `loading`: from `load` until the receiver's first playback status (a `loading` status doesn't count). */
export const LOAD_TIMEOUT_MS = 30_000;
/** `playing`, `paused`, `buffering`, `ended`: no playback status for this long means the receiver is lost (it reports about once a second). */
export const STATUS_TIMEOUT_MS = 10_000;
/** `reconnecting`: the one rejoin attempt. */
export const REJOIN_TIMEOUT_MS = 15_000;
/** `disconnecting`: waiting for the session to end after `stop` (local playback is already back). */
export const DISCONNECT_TIMEOUT_MS = 5_000;
/** `error`: how long the status line shows (docs/design.md §6.3) before casting can start again. */
export const ERROR_TIMEOUT_MS = 5_000;
/** Rejoin attempts per cast for a lost session. */
export const MAX_REJOINS = 1;
/** Positions and durations are kept under this (ms; about 115 days, the receiver protocol's bound). */
export const MAX_POSITION_MS = 10_000_000_000;
/** The longest file key `format` takes. */
export const MAX_KEY_LENGTH = 256;

export interface CastConfig {
	pickMs: number;
	connectMs: number;
	loadMs: number;
	statusMs: number;
	rejoinMs: number;
	disconnectMs: number;
	errorMs: number;
	maxRejoins: number;
}

export const CAST_DEFAULTS: Readonly<CastConfig> = Object.freeze({
	pickMs: PICK_TIMEOUT_MS,
	connectMs: CONNECT_TIMEOUT_MS,
	loadMs: LOAD_TIMEOUT_MS,
	statusMs: STATUS_TIMEOUT_MS,
	rejoinMs: REJOIN_TIMEOUT_MS,
	disconnectMs: DISCONNECT_TIMEOUT_MS,
	errorMs: ERROR_TIMEOUT_MS,
	maxRejoins: MAX_REJOINS,
});

/** Clamp a configured value into a sane range (a bad value falls back to the default). */
function sane(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

const MAX_TIMEOUT_MS = 3_600_000;

/** The defaults, overridden by `over` (each value clamped: 1 ms … 1 h, 0 … 5 rejoins). */
export function castConfig(over: Partial<CastConfig> = {}): CastConfig {
	const ms = (key: Exclude<keyof CastConfig, "maxRejoins">) => sane(over[key], CAST_DEFAULTS[key], 1, MAX_TIMEOUT_MS);
	return {
		pickMs: ms("pickMs"),
		connectMs: ms("connectMs"),
		loadMs: ms("loadMs"),
		statusMs: ms("statusMs"),
		rejoinMs: ms("rejoinMs"),
		disconnectMs: ms("disconnectMs"),
		errorMs: ms("errorMs"),
		maxRejoins: sane(over.maxRejoins, CAST_DEFAULTS.maxRejoins, 0, 5),
	};
}

// ---------------------------------------------------------------------------
// Device labels: opaque, never logged

const names = new WeakMap<object, string>();
const MAX_NAME = 64;
// C0/C1 controls; invisible, zero-width and blank-looking characters (soft
// hyphen, combining grapheme joiner, Hangul fillers, Mongolian vowel
// separator, interlinear annotation marks, tags); bidi marks, overrides and
// isolates. A name must not hide text or reorder the text around it. (The
// combining grapheme joiner stays out of the class: lint reads a combining
// mark there as joined to the character before it.)
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f-\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|\u034f/gu;

/** A Cast device's name, held opaquely: `String(label)` and `JSON.stringify(label)` give "[device]". */
export interface DeviceLabel {
	readonly kind: "device";
}

/** A label for the name the SDK reports (`friendlyName`); null when it isn't a usable string. */
export function deviceLabel(name: unknown): DeviceLabel | null {
	if (typeof name !== "string") return null;
	const clean = [...name.normalize("NFC").replace(UNSAFE, " ").replace(/\s+/g, " ").trim()].slice(0, MAX_NAME).join("").trim();
	if (!clean) return null;
	const label: DeviceLabel = Object.freeze({
		kind: "device" as const,
		toString: () => "[device]",
		toJSON: () => "[device]",
	});
	names.set(label, clean);
	return label;
}

/** The name behind a label, for display only (never for logs or diagnostics). */
export function deviceName(label: DeviceLabel | null | undefined): string | null {
	return label ? (names.get(label) ?? null) : null;
}

function isLabel(value: unknown): value is DeviceLabel {
	return typeof value === "object" && value !== null && names.has(value);
}

// ---------------------------------------------------------------------------
// States, events, commands

export type StateName =
	| "unavailable"
	| "available"
	| "connecting"
	| "loading"
	| "playing"
	| "paused"
	| "buffering"
	| "ended"
	| "reconnecting"
	| "disconnecting"
	| "error";

export const STATE_NAMES: readonly StateName[] = Object.freeze([
	"unavailable",
	"available",
	"connecting",
	"loading",
	"playing",
	"paused",
	"buffering",
	"ended",
	"reconnecting",
	"disconnecting",
	"error",
] as const);

export type TimerName = "connect" | "load" | "status" | "rejoin" | "disconnect" | "error";

/** The one timer each state arms (null: none). */
export const TIMER_OF: Readonly<Record<StateName, TimerName | null>> = Object.freeze({
	unavailable: null,
	available: null,
	connecting: "connect",
	loading: "load",
	playing: "status",
	paused: "status",
	buffering: "status",
	ended: "status",
	reconnecting: "rejoin",
	disconnecting: "disconnect",
	error: "error",
});

/**
 * The receiver's media state. `loading`: the file isn't loaded yet (not a
 * playback report: it moves no position and feeds no watchdog).
 * `buffering`: it wants to play and waits for data (a paused receiver
 * reports `paused`).
 */
export type RemoteMediaState = "loading" | "playing" | "paused" | "buffering" | "ended";

/** The states that follow the receiver's playback. */
export type PlaybackState = Exclude<RemoteMediaState, "loading">;

/**
 * Why a cast ended on its own (`showError`):
 * - `connect_failed`: the session couldn't start (SDK error, receiver gone before it was up)
 * - `connect_timeout`: no session within `pickMs` / `connectMs`
 * - `load_failed`: the receiver couldn't play the file (load or later)
 * - `unsupported`: the receiver can't play this file (every file is tried first: this file isn't offered again)
 * - `load_timeout`: no playback status within `loadMs` of `load`
 * - `receiver_lost`: the session was lost and the rejoin didn't bring it back
 * - `session_ended`: the session was ended elsewhere (Chrome's Cast menu, another sender, the TV)
 */
export type CastErrorCode =
	| "connect_failed"
	| "connect_timeout"
	| "load_failed"
	| "unsupported"
	| "load_timeout"
	| "receiver_lost"
	| "session_ended";

/**
 * Events. UI: cast … format. Adapter: devices … receiverGone. Host:
 * timeout. Positions are in ms. Adapter events but `devices` carry `cast`,
 * the `cast` of the `connect` or `rejoin` that made their session: one from
 * another cast is dropped.
 */
export type CastEvent =
	/** The viewer asks to cast; the local player's position, play state, rate and audio track (null: the file's default) at that moment. */
	| { readonly type: "cast"; readonly at: number; readonly playing: boolean; readonly rate: number; readonly audio?: AudioChoice | null }
	/** Stop casting (also "Cancel" while connecting). */
	| { readonly type: "stop" }
	| { readonly type: "play" }
	| { readonly type: "pause" }
	| { readonly type: "seek"; readonly at: number }
	| { readonly type: "rate"; readonly rate: number }
	/** The viewer picked another audio track (null: the file's default). */
	| { readonly type: "audio"; readonly audio: AudioChoice | null }
	/** The current file (`key`: an opaque identity, never the info-hash or the name) and whether its format can be cast. */
	| { readonly type: "format"; readonly key: string; readonly canCast: boolean }
	/** Whether any Cast device is available (no names). */
	| { readonly type: "devices"; readonly available: boolean }
	/** A device was picked; the session is starting. Optional: re-arms the connect timer with `connectMs`. */
	| { readonly type: "sessionStarting"; readonly cast: number; readonly device: DeviceLabel | null }
	/**
	 * The session is ready to load: the receiver is up and the data channel
	 * open (or, in `reconnecting`, rejoined without its media).
	 * `audioTracks`: whether the receiver can play the audio track asked for
	 * (its hello); absent: not known.
	 */
	| { readonly type: "sessionStarted"; readonly cast: number; readonly device: DeviceLabel | null; readonly audioTracks?: boolean }
	/** The session couldn't start (or rejoin). `cancelled`: the viewer closed the picker. */
	| { readonly type: "sessionFailed"; readonly cast: number; readonly reason: "cancelled" | "error" }
	/** The session ended: after `disconnect`, or elsewhere. */
	| { readonly type: "sessionEnded"; readonly cast: number }
	/**
	 * The receiver's media status (about once a second, and on every change).
	 * `rate`: the rate in force (the receiver may clamp what it was asked).
	 * `ack`: the `seq` of the last command it applied.
	 */
	| {
			readonly type: "mediaStatus";
			readonly cast: number;
			readonly state: RemoteMediaState;
			readonly at: number;
			readonly duration?: number | null;
			readonly rate?: number;
			readonly ack?: number;
	  }
	/** The receiver can't play the media (at load, or a fatal error later). */
	| { readonly type: "loadFailed"; readonly cast: number; readonly reason: "unsupported" | "error" }
	/** The receiver, or the connection to it, is lost (data channel closed, SDK reports the session dropped). */
	| { readonly type: "receiverGone"; readonly cast: number }
	/** A timer started by `startTimer` fired. */
	| { readonly type: "timeout"; readonly timer: TimerName; readonly id: number };

export type CastEventType = CastEvent["type"];
export type CastEventOf<T extends CastEventType> = Extract<CastEvent, { type: T }>;
/** The adapter's events that belong to one cast. */
export type SessionEvent = Extract<CastEvent, { cast: number }>;

const EVENT_TYPE_SET: Readonly<Record<CastEventType, true>> = {
	cast: true,
	stop: true,
	play: true,
	pause: true,
	seek: true,
	rate: true,
	audio: true,
	format: true,
	devices: true,
	sessionStarting: true,
	sessionStarted: true,
	sessionFailed: true,
	sessionEnded: true,
	mediaStatus: true,
	loadFailed: true,
	receiverGone: true,
	timeout: true,
};

export const EVENT_TYPES: readonly CastEventType[] = Object.freeze(Object.keys(EVENT_TYPE_SET) as CastEventType[]);

const SESSION_EVENT_SET: Readonly<Record<SessionEvent["type"], true>> = {
	sessionStarting: true,
	sessionStarted: true,
	sessionFailed: true,
	sessionEnded: true,
	mediaStatus: true,
	loadFailed: true,
	receiverGone: true,
};

/** The event types that carry `cast`. */
export const SESSION_EVENT_TYPES: readonly SessionEvent["type"][] = Object.freeze(Object.keys(SESSION_EVENT_SET) as SessionEvent["type"][]);

/**
 * Commands, run in order. Adapter: connect … disconnect (`cast` numbers the
 * cast, for the adapter to put on its events; `seq` numbers the commands to
 * the receiver, which echoes the last applied one as `ack`). UI:
 * pauseLocal, resumeLocal, showError. Host: startTimer (replaces a timer of
 * the same name), cancelTimer.
 */
export type CastCommand =
	/** Ask for a session (opens the device picker). */
	| { readonly type: "connect"; readonly cast: number }
	/** Load the file on the receiver at `at` ms, playing or paused, at `rate`, with the audio track `audio` (null: the file's default). */
	| { readonly type: "load"; readonly at: number; readonly play: boolean; readonly rate: number; readonly audio: AudioChoice | null; readonly seq: number }
	| { readonly type: "play"; readonly seq: number }
	| { readonly type: "pause"; readonly seq: number }
	| { readonly type: "seek"; readonly at: number; readonly seq: number }
	| { readonly type: "setRate"; readonly rate: number; readonly seq: number }
	| { readonly type: "setAudio"; readonly audio: AudioChoice | null; readonly seq: number }
	/** Try once to get the lost session back: then `sessionStarted` (media gone: reload), `mediaStatus` (media intact) or `sessionFailed`. */
	| { readonly type: "rejoin"; readonly cast: number }
	/** End the session, or give up the pending request (and end its session if it starts later). Idempotent; `sessionEnded` follows (at once if there is none). */
	| { readonly type: "disconnect" }
	/** The remote takes over: pause the page's player. */
	| { readonly type: "pauseLocal" }
	/**
	 * The page takes playback back at `at` ms, playing or paused. `file`: the
	 * file `at` belongs to: `current`, the file the page has open; or
	 * `previous`, when the cast ended because the page opened another file
	 * (`format` with a new key): then `at` and `play` are the old file's, not
	 * a place to seek the new one to.
	 */
	| { readonly type: "resumeLocal"; readonly at: number; readonly play: boolean; readonly file: "current" | "previous" }
	/** One status line in the frame, while the machine is in `error`. */
	| { readonly type: "showError"; readonly code: CastErrorCode }
	| { readonly type: "startTimer"; readonly timer: TimerName; readonly ms: number; readonly id: number }
	| { readonly type: "cancelTimer"; readonly timer: TimerName };

export interface ArmedTimer {
	readonly name: TimerName;
	readonly id: number;
}

export interface CastContext {
	readonly config: CastConfig;
	/** A Cast device is available (`devices`). */
	readonly devices: boolean;
	/** The current file (`format`), opaque; null: none given yet. */
	readonly fileKey: string | null;
	/** The current file's format can be cast (`format`). */
	readonly canCast: boolean;
	/** The receiver refused this file (`loadFailed` `unsupported`): kept until `format` names another file. */
	readonly rejected: boolean;
	/** The current cast (0: none yet); adapter events from another are dropped. */
	readonly castId: number;
	/** The device of this cast (opaque). */
	readonly device: DeviceLabel | null;
	/** A device was picked in this cast (`connecting` waits `connectMs`, not `pickMs`). */
	readonly picked: boolean;
	/** The last known position (ms): where the cast started, then each seek asked for and each playback status. */
	readonly position: number;
	/** The file's duration on the receiver (ms), once a media status gives it. */
	readonly duration: number | null;
	/** Play or pause, as asked (and as the receiver reports once it has applied what was asked). */
	readonly playing: boolean;
	/** The playback rate: as asked, or as the receiver reports it in force. */
	readonly rate: number;
	/** Rejoin attempts used in this cast. */
	readonly rejoins: number;
	/** A seek was asked for while the receiver had no media (`loading`, `reconnecting`): sent with its first status. */
	readonly pendingSeek: boolean;
	/** The rate last sent to (or reported by) the receiver (null: none in this cast). */
	readonly sentRate: number | null;
	/** The audio track asked for (null: the file's default)… */
	readonly audio: AudioChoice | null;
	/** …and the one last sent to the receiver. */
	readonly sentAudio: AudioChoice | null;
	/** The receiver can play the audio track asked for (its hello); null: not known (no session yet). */
	readonly receiverAudio: boolean | null;
	/** The `seq` of the last command sent to the receiver… */
	readonly seq: number;
	/** …of the last `seek` (0: none since the load): statuses with an older `ack` don't move `position`… */
	readonly seekSeq: number;
	/** …of the last `play`/`pause` (0: none since the load): statuses with an older `ack` don't change `playing`… */
	readonly playSeq: number;
	/** …of the last `setRate` (0: none since the load): statuses with an older `ack` don't change `rate`… */
	readonly rateSeq: number;
	/** …and of the last `load` (0: none in this cast): in `loading` and `reconnecting`, a status with an older `ack` is not of the loaded media yet. */
	readonly loadSeq: number;
	/** The armed timer (one at most). */
	readonly timer: ArmedTimer | null;
	/** The id of the last timer started. */
	readonly timerSeq: number;
	/** Why the cast ended, while in `error`. */
	readonly error: CastErrorCode | null;
}

export interface CastState {
	readonly name: StateName;
	readonly ctx: CastContext;
}

export interface CastStep {
	readonly state: CastState;
	readonly commands: readonly CastCommand[];
}

export interface CastInit {
	config?: Partial<CastConfig>;
	/** The current file's key and whether it can be cast (as a first `format` event; a key over `MAX_KEY_LENGTH` is no key). */
	key?: string;
	canCast?: boolean;
	devices?: boolean;
}

export function initialState(init: CastInit = {}): CastState {
	const devices = init.devices === true;
	return {
		name: devices ? "available" : "unavailable",
		ctx: {
			config: castConfig(init.config),
			devices,
			fileKey: typeof init.key === "string" && init.key.length <= MAX_KEY_LENGTH ? init.key : null,
			canCast: init.canCast === true,
			rejected: false,
			castId: 0,
			device: null,
			picked: false,
			position: 0,
			duration: null,
			playing: false,
			rate: 1,
			rejoins: 0,
			pendingSeek: false,
			sentRate: null,
			audio: null,
			sentAudio: null,
			receiverAudio: null,
			seq: 0,
			seekSeq: 0,
			playSeq: 0,
			rateSeq: 0,
			loadSeq: 0,
			timer: null,
			timerSeq: 0,
			error: null,
		},
	};
}

// ---------------------------------------------------------------------------
// Selectors for the UI

/** States where the receiver has playback (the page's player is paused) and the controls go to the machine. */
export const REMOTE_STATES: readonly StateName[] = Object.freeze(["connecting", "loading", "playing", "paused", "buffering", "ended", "reconnecting"] as const);

export function isRemote(state: CastState): boolean {
	return REMOTE_STATES.includes(state.name);
}

/** The Cast button works: a device is available, the file can be cast (and wasn't refused) and no cast is starting or ending. */
export function canStartCast(state: CastState): boolean {
	return state.name === "available" && state.ctx.canCast && !state.ctx.rejected;
}

// ---------------------------------------------------------------------------
// Event validation (events carry data from the SDK and the receiver)

function isPosition(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isRate(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 16;
}

function isCount(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

const MEDIA_STATES: ReadonlySet<string> = new Set<RemoteMediaState>(["loading", "playing", "paused", "buffering", "ended"]);
const TIMER_NAMES: ReadonlySet<string> = new Set<TimerName>(["connect", "load", "status", "rejoin", "disconnect", "error"]);

/** The event with its fields checked and normalised; null: malformed (ignored). */
export function validEvent(event: unknown): CastEvent | null {
	if (typeof event !== "object" || event === null) return null;
	const e = event as Record<string, unknown>;
	switch (e.type) {
		case "cast":
			if (!isPosition(e.at)) return null;
			return { type: "cast", at: Math.min(e.at, MAX_POSITION_MS), playing: e.playing === true, rate: isRate(e.rate) ? e.rate : 1, audio: audioChoice(e.audio) };
		case "audio": {
			const audio = e.audio === null ? null : audioChoice(e.audio);
			return audio !== null || e.audio === null ? { type: "audio", audio } : null;
		}
		case "stop":
		case "play":
		case "pause":
			return { type: e.type };
		case "seek":
			if (typeof e.at !== "number" || !Number.isFinite(e.at)) return null;
			return { type: "seek", at: Math.min(Math.max(0, e.at), MAX_POSITION_MS) };
		case "rate":
			return isRate(e.rate) ? { type: "rate", rate: e.rate } : null;
		case "format":
			if (typeof e.key !== "string" || e.key.length > MAX_KEY_LENGTH) return null;
			return { type: "format", key: e.key, canCast: e.canCast === true };
		case "devices":
			return { type: "devices", available: e.available === true };
		case "timeout":
			if (typeof e.timer !== "string" || !TIMER_NAMES.has(e.timer) || !Number.isSafeInteger(e.id)) return null;
			return { type: "timeout", timer: e.timer as TimerName, id: e.id as number };
	}
	// The adapter's events of one cast.
	if (!isCount(e.cast)) return null;
	const cast = e.cast;
	switch (e.type) {
		case "sessionEnded":
		case "receiverGone":
			return { type: e.type, cast };
		case "sessionStarting":
			return { type: e.type, cast, device: isLabel(e.device) ? e.device : null };
		case "sessionStarted":
			return { type: e.type, cast, device: isLabel(e.device) ? e.device : null, ...(typeof e.audioTracks === "boolean" ? { audioTracks: e.audioTracks } : {}) };
		case "sessionFailed":
			return { type: "sessionFailed", cast, reason: e.reason === "cancelled" ? "cancelled" : "error" };
		case "loadFailed":
			return { type: "loadFailed", cast, reason: e.reason === "unsupported" ? "unsupported" : "error" };
		case "mediaStatus": {
			if (typeof e.state !== "string" || !MEDIA_STATES.has(e.state) || !isPosition(e.at)) return null;
			const duration = isPosition(e.duration) && e.duration > 0 && e.duration <= MAX_POSITION_MS ? e.duration : null;
			return {
				type: "mediaStatus",
				cast,
				state: e.state as RemoteMediaState,
				at: Math.min(e.at, duration ?? MAX_POSITION_MS),
				duration,
				...(isRate(e.rate) ? { rate: e.rate } : {}),
				...(isCount(e.ack) ? { ack: e.ack } : {}),
			};
		}
		default:
			return null;
	}
}

/** An adapter event of another cast than the current one (a late answer to a cast that is over): dropped. */
export function fromOtherCast(state: CastState, event: CastEvent): boolean {
	return "cast" in event && event.cast !== state.ctx.castId;
}

// ---------------------------------------------------------------------------
// Transition helpers

type Handler<T extends CastEventType> = (s: CastState, e: CastEventOf<T>) => CastStep;

/** The pair is ignored: the state comes back unchanged, with no command. */
export const IGNORE = "ignore";
type Row = { readonly [T in CastEventType]: Handler<T> | typeof IGNORE };

const NONE: readonly CastCommand[] = Object.freeze([]);

function unchanged(s: CastState): CastStep {
	return { state: s, commands: NONE };
}

/**
 * Stay (or move to `name`, a state with the same timer): the timer keeps
 * running, with a new context and commands.
 */
function same(s: CastState, patch: Partial<CastContext>, commands: readonly CastCommand[] = NONE, name: StateName = s.name): CastStep {
	return { state: { name, ctx: { ...s.ctx, ...patch } }, commands };
}

function timerMs(ctx: CastContext, timer: TimerName): number {
	const c = ctx.config;
	switch (timer) {
		case "connect":
			return ctx.picked ? c.connectMs : c.pickMs;
		case "load":
			return c.loadMs;
		case "status":
			return c.statusMs;
		case "rejoin":
			return c.rejoinMs;
		case "disconnect":
			return c.disconnectMs;
		case "error":
			return c.errorMs;
	}
}

/**
 * Enter `name` (or re-enter the same state): cancel the armed timer unless
 * the next state uses the same one, run `commands`, then (re)start the next
 * state's timer. Commands: [cancelTimer?, ...commands, startTimer?].
 */
function go(s: CastState, name: StateName, patch: Partial<CastContext>, commands: readonly CastCommand[] = NONE): CastStep {
	let ctx: CastContext = { ...s.ctx, ...patch };
	const out: CastCommand[] = [];
	const next = TIMER_OF[name];
	if (ctx.timer && ctx.timer.name !== next) {
		out.push({ type: "cancelTimer", timer: ctx.timer.name });
		ctx = { ...ctx, timer: null };
	}
	out.push(...commands);
	if (next) {
		const id = ctx.timerSeq + 1;
		ctx = { ...ctx, timer: { name: next, id }, timerSeq: id };
		out.push({ type: "startTimer", timer: next, ms: timerMs(ctx, next), id });
	}
	return { state: { name, ctx }, commands: out };
}

function restOf(ctx: CastContext): StateName {
	return ctx.devices ? "available" : "unavailable";
}

/** Back to rest: the cast is over. */
function toRest(s: CastState, commands: readonly CastCommand[] = NONE): CastStep {
	return go(s, restOf(s.ctx), { device: null, picked: false, pendingSeek: false, error: null }, commands);
}

function resumeLocal(ctx: CastContext, file: "current" | "previous" = "current"): CastCommand {
	return { type: "resumeLocal", at: ctx.position, play: ctx.playing, file };
}

/** A fatal error or timeout: end the session, play on in the page, say why. */
function fallback(s: CastState, code: CastErrorCode, patch: Partial<CastContext> = {}): CastStep {
	return go(s, "error", { ...patch, error: code }, [{ type: "disconnect" }, resumeLocal(s.ctx), { type: "showError", code }]);
}

/** The viewer stops casting (or opens another file): the page plays on at once, the session ends meanwhile. */
function leave(s: CastState, file: "current" | "previous" = "current"): CastStep {
	return go(s, "disconnecting", {}, [{ type: "disconnect" }, resumeLocal(s.ctx, file)]);
}

/** The session is lost: one rejoin attempt per cast, then the fallback. */
function lost(s: CastState): CastStep {
	if (s.ctx.rejoins >= s.ctx.config.maxRejoins) return fallback(s, "receiver_lost");
	return go(s, "reconnecting", { rejoins: s.ctx.rejoins + 1 }, [{ type: "rejoin", cast: s.ctx.castId }]);
}

/** Does this state say the receiver plays (or wants to)? */
function plays(state: RemoteMediaState | StateName): boolean {
	return state === "playing" || state === "buffering";
}

/**
 * The playback state to show: the receiver's, unless it doesn't match the
 * play state asked for yet (a status sent before a play or pause arrived),
 * in which case the one asked for. So `ctx.playing` is always
 * `plays(name)` in the four playback states.
 */
function playbackName(reported: PlaybackState, playing: boolean): PlaybackState {
	if (plays(reported) === playing) return reported;
	return playing ? "playing" : "paused";
}

/** Seeking away from the end: waiting for data if play was asked, paused otherwise. */
function seekingName(playing: boolean): PlaybackState {
	return playing ? "buffering" : "paused";
}

/** A status reflects the command numbered `seq` (a receiver that sends no `ack` is always current). */
function current(ack: number | undefined, seq: number): boolean {
	return ack === undefined || ack >= seq;
}

function clampAt(at: number, duration: number | null): number {
	return Math.min(at, duration ?? MAX_POSITION_MS);
}

/** Only the armed timer counts: a stale or cancelled one is ignored. */
function expire(onExpire: (s: CastState) => CastStep): Handler<"timeout"> {
	return (s, e) => {
		const armed = s.ctx.timer;
		if (!armed || armed.name !== e.timer || armed.id !== e.id) return unchanged(s);
		return onExpire({ name: s.name, ctx: { ...s.ctx, timer: null } });
	};
}

// ---------------------------------------------------------------------------
// Handlers

/**
 * The current file. Another file while casting ends the cast: the page
 * plays on, and the position it gets back is the old file's
 * (`file: "previous"`). Otherwise the file is only recorded. The
 * receiver's refusal holds for the same file only.
 */
const setFormat: Handler<"format"> = (s, e) => {
	const c = s.ctx;
	const sameFile = e.key === c.fileKey;
	const patch: Partial<CastContext> = { fileKey: e.key, canCast: e.canCast, rejected: sameFile ? c.rejected : false };
	if (!sameFile && isRemote(s)) return leave(same(s, patch).state, "previous");
	return same(s, patch);
};

const setDevices: Handler<"devices"> = (s, e) =>
	s.name === "unavailable" || s.name === "available" ? go(s, e.available ? "available" : "unavailable", { devices: e.available }) : same(s, { devices: e.available });

/** A session of this cast nobody waits for any more (a pick after the request was given up): end it. */
const endStray: Handler<"sessionStarted"> = (s) => same(s, {}, [{ type: "disconnect" }]);

const startCast: Handler<"cast"> = (s, e) => {
	if (!canStartCast(s)) return unchanged(s);
	const castId = s.ctx.castId + 1;
	return go(
		s,
		"connecting",
		{
			castId,
			position: e.at,
			playing: e.playing,
			rate: e.rate,
			duration: null,
			device: null,
			picked: false,
			rejoins: 0,
			pendingSeek: false,
			sentRate: null,
			audio: e.audio ?? null,
			sentAudio: null,
			receiverAudio: null,
			seekSeq: 0,
			playSeq: 0,
			rateSeq: 0,
			loadSeq: 0,
			error: null,
		},
		[{ type: "pauseLocal" }, { type: "connect", cast: castId }],
	);
};

const stop: Handler<"stop"> = (s) => leave(s);

// Intent only (no media on the receiver yet): the load, or the first status, carries it.
const wantPlay: Handler<"play"> = (s) => same(s, { playing: true });
const wantPause: Handler<"pause"> = (s) => same(s, { playing: false });
const wantSeek: Handler<"seek"> = (s, e) => same(s, { position: clampAt(e.at, s.ctx.duration), pendingSeek: true });
const wantRate: Handler<"rate"> = (s, e) => same(s, { rate: e.rate });
const wantAudio: Handler<"audio"> = (s, e) => same(s, { audio: e.audio });

// Sent to the receiver. Play and pause show at once (the playback state follows what was asked).
const sendPlay: Handler<"play"> = (s) => {
	const seq = s.ctx.seq + 1;
	return same(s, { playing: true, seq, playSeq: seq }, [{ type: "play", seq }], playbackName(s.name as PlaybackState, true));
};
const sendPause: Handler<"pause"> = (s) => {
	const seq = s.ctx.seq + 1;
	return same(s, { playing: false, seq, playSeq: seq }, [{ type: "pause", seq }], playbackName(s.name as PlaybackState, false));
};
const sendSeek: Handler<"seek"> = (s, e) => {
	const seq = s.ctx.seq + 1;
	const at = clampAt(e.at, s.ctx.duration);
	return same(s, { position: at, seq, seekSeq: seq }, [{ type: "seek", at, seq }], s.name === "ended" ? seekingName(s.ctx.playing) : s.name);
};
const sendRate: Handler<"rate"> = (s, e) => {
	const seq = s.ctx.seq + 1;
	return same(s, { rate: e.rate, sentRate: e.rate, seq, rateSeq: seq }, [{ type: "setRate", rate: e.rate, seq }]);
};
const sendAudio: Handler<"audio"> = (s, e) => {
	if (sameAudio(e.audio, s.ctx.sentAudio)) return same(s, { audio: e.audio });
	const seq = s.ctx.seq + 1;
	return same(s, { audio: e.audio, sentAudio: e.audio, seq }, [{ type: "setAudio", audio: e.audio, seq }]);
};

const picked: Handler<"sessionStarting"> = (s, e) => go(s, "connecting", { device: e.device ?? s.ctx.device, picked: true });

/** The session is ready (or rejoined without its media): load at the last known position. */
const load: Handler<"sessionStarted"> = (s, e) => {
	const c = s.ctx;
	const seq = c.seq + 1;
	const receiverAudio = e.audioTracks ?? c.receiverAudio;
	return go(s, "loading", { device: e.device ?? c.device, picked: true, seq, seekSeq: 0, playSeq: 0, rateSeq: 0, loadSeq: seq, sentRate: c.rate, sentAudio: c.audio, receiverAudio, pendingSeek: false }, [
		{ type: "load", at: c.position, play: c.playing, rate: c.rate, audio: c.audio, seq },
	]);
};

const connectFailed: Handler<"sessionFailed"> = (s, e) => (e.reason === "cancelled" ? toRest(s, [resumeLocal(s.ctx)]) : fallback(s, "connect_failed"));

/**
 * In `loading` and `reconnecting`. A `loading` status, or one older than
 * the last `load` (`ack` < `loadSeq`: not the loaded media yet), changes
 * nothing (in `reconnecting` the media is coming back: wait for it as for a
 * load); the load timer is not restarted. The first playback status of the
 * loaded media means the receiver now plays it, so whatever was asked
 * meanwhile, or wasn't applied before a rejoin, is sent now (seek, play or
 * pause, rate).
 */
const loaded: Handler<"mediaStatus"> = (s, e) => {
	const c = s.ctx;
	const ofLoad = current(e.ack, c.loadSeq);
	const duration = ofLoad ? (e.duration ?? c.duration) : c.duration;
	if (e.state === "loading" || !ofLoad) return s.name === "loading" ? (ofLoad ? same(s, { duration }) : unchanged(s)) : go(s, "loading", { duration });
	const commands: CastCommand[] = [];
	let seq = c.seq;
	let { seekSeq, playSeq, rateSeq } = c;
	const seek = c.pendingSeek || !current(e.ack, c.seekSeq);
	if (seek) {
		seq += 1;
		seekSeq = seq;
		commands.push({ type: "seek", at: c.position, seq });
	}
	let playing = c.playing;
	if (e.state === "ended" && !seek) playing = false;
	else if (plays(e.state) !== c.playing) {
		seq += 1;
		playSeq = seq;
		commands.push(c.playing ? { type: "play", seq } : { type: "pause", seq });
	}
	let { rate, sentRate } = c;
	if (sentRate !== rate || !current(e.ack, c.rateSeq)) {
		// Asked while there was no media, or not applied before the session was lost: send it.
		seq += 1;
		rateSeq = seq;
		sentRate = rate;
		commands.push({ type: "setRate", rate, seq });
	} else if (e.rate !== undefined && current(e.ack, c.rateSeq)) {
		// The rate in force (the receiver may have clamped it).
		rate = sentRate = e.rate;
	}
	let { sentAudio } = c;
	if (!sameAudio(sentAudio, c.audio)) {
		// Another track was picked while the media loaded.
		seq += 1;
		sentAudio = c.audio;
		commands.push({ type: "setAudio", audio: c.audio, seq });
	}
	return go(
		s,
		seek && e.state === "ended" ? seekingName(playing) : playbackName(e.state, playing),
		{ position: seek ? c.position : clampAt(e.at, duration), duration, playing, rate, sentRate, sentAudio, pendingSeek: false, seq, seekSeq, playSeq, rateSeq },
		commands,
	);
};

/**
 * A status while the media plays: follow the receiver, except what it
 * hasn't applied yet. A `loading` status moves no position and doesn't
 * restart the watchdog (it isn't playback).
 */
const status: Handler<"mediaStatus"> = (s, e) => {
	const c = s.ctx;
	const duration = e.duration ?? c.duration;
	if (e.state === "loading") return same(s, { duration }, NONE, c.playing ? "buffering" : "paused");
	const playing = current(e.ack, c.playSeq) ? plays(e.state) : c.playing;
	const adoptRate = e.rate !== undefined && current(e.ack, c.rateSeq);
	// `ended` from before a seek: the receiver is leaving the end.
	const name = e.state === "ended" && !current(e.ack, c.seekSeq) ? seekingName(playing) : playbackName(e.state, playing);
	return go(s, name, {
		position: current(e.ack, c.seekSeq) ? clampAt(e.at, duration) : c.position,
		playing,
		duration,
		...(adoptRate ? { rate: e.rate, sentRate: e.rate } : {}),
	});
};

const mediaFailed: Handler<"loadFailed"> = (s, e) => (e.reason === "unsupported" ? fallback(s, "unsupported", { rejected: true }) : fallback(s, "load_failed"));

const endedElsewhere: Handler<"sessionEnded"> = (s) => fallback(s, "session_ended");
const gone: Handler<"receiverGone"> = (s) => lost(s);
const rejoinFailed = (s: CastState): CastStep => fallback(s, "receiver_lost");
const done = (s: CastState): CastStep => toRest(s);

// ---------------------------------------------------------------------------
// The transition table: every (state, event) pair

const I = IGNORE;
const row = (r: Row): Row => Object.freeze(r);

/** The media plays on the receiver: `playing`, `paused`, `buffering`, `ended`. */
const steady: Row = row({
	cast: I,
	stop,
	play: sendPlay,
	pause: sendPause,
	seek: sendSeek,
	rate: sendRate,
	audio: sendAudio,
	format: setFormat,
	devices: setDevices,
	sessionStarting: I,
	sessionStarted: I,
	sessionFailed: I,
	sessionEnded: endedElsewhere,
	mediaStatus: status,
	loadFailed: mediaFailed,
	receiverGone: gone,
	timeout: expire(lost),
});

export const TABLE: Readonly<Record<StateName, Row>> = Object.freeze({
	unavailable: row({
		cast: I,
		stop: I,
		play: I,
		pause: I,
		seek: I,
		rate: I,
		audio: I,
		format: setFormat,
		devices: setDevices,
		sessionStarting: I,
		sessionStarted: endStray,
		sessionFailed: I,
		sessionEnded: I,
		mediaStatus: I,
		loadFailed: I,
		receiverGone: I,
		timeout: I,
	}),
	available: row({
		cast: startCast,
		stop: I,
		play: I,
		pause: I,
		seek: I,
		rate: I,
		audio: I,
		format: setFormat,
		devices: setDevices,
		sessionStarting: I,
		sessionStarted: endStray,
		sessionFailed: I,
		sessionEnded: I,
		mediaStatus: I,
		loadFailed: I,
		receiverGone: I,
		timeout: I,
	}),
	connecting: row({
		cast: I,
		stop,
		play: wantPlay,
		pause: wantPause,
		seek: wantSeek,
		rate: wantRate,
		audio: wantAudio,
		format: setFormat,
		devices: setDevices,
		sessionStarting: picked,
		sessionStarted: load,
		sessionFailed: connectFailed,
		sessionEnded: (s) => fallback(s, "connect_failed"),
		mediaStatus: I,
		loadFailed: I,
		receiverGone: (s) => fallback(s, "connect_failed"),
		timeout: expire((s) => fallback(s, "connect_timeout")),
	}),
	loading: row({
		cast: I,
		stop,
		play: wantPlay,
		pause: wantPause,
		seek: wantSeek,
		rate: wantRate,
		audio: wantAudio,
		format: setFormat,
		devices: setDevices,
		sessionStarting: I,
		sessionStarted: I,
		sessionFailed: I,
		sessionEnded: endedElsewhere,
		mediaStatus: loaded,
		loadFailed: mediaFailed,
		receiverGone: gone,
		timeout: expire((s) => fallback(s, "load_timeout")),
	}),
	playing: steady,
	paused: steady,
	buffering: steady,
	ended: steady,
	reconnecting: row({
		cast: I,
		stop,
		play: wantPlay,
		pause: wantPause,
		seek: wantSeek,
		rate: wantRate,
		audio: wantAudio,
		format: setFormat,
		devices: setDevices,
		sessionStarting: I,
		sessionStarted: load,
		sessionFailed: rejoinFailed,
		sessionEnded: rejoinFailed,
		mediaStatus: loaded,
		loadFailed: mediaFailed,
		receiverGone: rejoinFailed,
		timeout: expire(rejoinFailed),
	}),
	disconnecting: row({
		cast: I,
		stop: I,
		play: I,
		pause: I,
		seek: I,
		rate: I,
		audio: I,
		format: setFormat,
		devices: setDevices,
		sessionStarting: I,
		sessionStarted: endStray,
		sessionFailed: done,
		sessionEnded: done,
		mediaStatus: I,
		loadFailed: I,
		receiverGone: done,
		timeout: expire(done),
	}),
	error: row({
		cast: I,
		stop: I,
		play: I,
		pause: I,
		seek: I,
		rate: I,
		audio: I,
		format: setFormat,
		devices: setDevices,
		sessionStarting: I,
		sessionStarted: endStray,
		sessionFailed: I,
		sessionEnded: I,
		mediaStatus: I,
		loadFailed: I,
		receiverGone: I,
		timeout: expire(done),
	}),
});

/** Is (state, event type) ignored outright? (Adapter events of another cast are dropped too: `fromOtherCast`.) */
export function ignores(state: StateName, type: CastEventType): boolean {
	return TABLE[state][type] === IGNORE;
}

/**
 * The next state and the commands to run, in order. Malformed events,
 * adapter events of another cast and ignored pairs: the same state, no
 * command.
 */
export function step(state: CastState, event: CastEvent): CastStep {
	const e = validEvent(event);
	if (!e || fromOtherCast(state, e)) return unchanged(state);
	const handler = TABLE[state.name][e.type];
	if (handler === IGNORE) return unchanged(state);
	return (handler as (s: CastState, e: CastEvent) => CastStep)(state, e);
}
