import { audioChoice, sameAudio, type AudioChoice } from "./audio.ts";

export const PICK_TIMEOUT_MS = 60_000;
export const CONNECT_TIMEOUT_MS = 30_000;
export const LOAD_TIMEOUT_MS = 30_000;
export const STATUS_TIMEOUT_MS = 10_000;
export const REJOIN_TIMEOUT_MS = 15_000;
export const DISCONNECT_TIMEOUT_MS = 5_000;
export const ERROR_TIMEOUT_MS = 5_000;
export const MAX_REJOINS = 1;
export const MAX_POSITION_MS = 10_000_000_000;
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

function sane(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

const MAX_TIMEOUT_MS = 3_600_000;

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

const names = new WeakMap<object, string>();
const MAX_NAME = 64;
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f-\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|\u034f/gu;

export interface DeviceLabel {
	readonly kind: "device";
}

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

export function deviceName(label: DeviceLabel | null | undefined): string | null {
	return label ? (names.get(label) ?? null) : null;
}

function isLabel(value: unknown): value is DeviceLabel {
	return typeof value === "object" && value !== null && names.has(value);
}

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

export type RemoteMediaState = "loading" | "playing" | "paused" | "buffering" | "ended";

export type PlaybackState = Exclude<RemoteMediaState, "loading">;

export type CastErrorCode =
	| "connect_failed"
	| "connect_timeout"
	| "load_failed"
	| "unsupported"
	| "load_timeout"
	| "receiver_lost"
	| "session_ended";

export type CastEvent =
	| { readonly type: "cast"; readonly at: number; readonly playing: boolean; readonly rate: number; readonly audio?: AudioChoice | null }
	| { readonly type: "stop" }
	| { readonly type: "play" }
	| { readonly type: "pause" }
	| { readonly type: "seek"; readonly at: number }
	| { readonly type: "rate"; readonly rate: number }
	| { readonly type: "audio"; readonly audio: AudioChoice | null }
	| { readonly type: "format"; readonly key: string; readonly canCast: boolean }
	| { readonly type: "devices"; readonly available: boolean }
	| { readonly type: "sessionStarting"; readonly cast: number; readonly device: DeviceLabel | null }
	| { readonly type: "sessionStarted"; readonly cast: number; readonly device: DeviceLabel | null; readonly audioTracks?: boolean }
	| { readonly type: "sessionFailed"; readonly cast: number; readonly reason: "cancelled" | "error" }
	| { readonly type: "sessionEnded"; readonly cast: number }
	| {
			readonly type: "mediaStatus";
			readonly cast: number;
			readonly state: RemoteMediaState;
			readonly at: number;
			readonly duration?: number | null;
			readonly rate?: number;
			readonly ack?: number;
	  }
	| { readonly type: "loadFailed"; readonly cast: number; readonly reason: "unsupported" | "error" }
	| { readonly type: "receiverGone"; readonly cast: number }
	| { readonly type: "timeout"; readonly timer: TimerName; readonly id: number };

export type CastEventType = CastEvent["type"];
export type CastEventOf<T extends CastEventType> = Extract<CastEvent, { type: T }>;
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

export const SESSION_EVENT_TYPES: readonly SessionEvent["type"][] = Object.freeze(Object.keys(SESSION_EVENT_SET) as SessionEvent["type"][]);

export type CastCommand =
	| { readonly type: "connect"; readonly cast: number }
	| { readonly type: "load"; readonly at: number; readonly play: boolean; readonly rate: number; readonly audio: AudioChoice | null; readonly seq: number }
	| { readonly type: "play"; readonly seq: number }
	| { readonly type: "pause"; readonly seq: number }
	| { readonly type: "seek"; readonly at: number; readonly seq: number }
	| { readonly type: "setRate"; readonly rate: number; readonly seq: number }
	| { readonly type: "setAudio"; readonly audio: AudioChoice | null; readonly seq: number }
	| { readonly type: "rejoin"; readonly cast: number }
	| { readonly type: "disconnect" }
	| { readonly type: "pauseLocal" }
	| { readonly type: "resumeLocal"; readonly at: number; readonly play: boolean; readonly file: "current" | "previous" }
	| { readonly type: "showError"; readonly code: CastErrorCode }
	| { readonly type: "startTimer"; readonly timer: TimerName; readonly ms: number; readonly id: number }
	| { readonly type: "cancelTimer"; readonly timer: TimerName };

export interface ArmedTimer {
	readonly name: TimerName;
	readonly id: number;
}

export interface CastContext {
	readonly config: CastConfig;
	readonly devices: boolean;
	readonly fileKey: string | null;
	readonly canCast: boolean;
	readonly rejected: boolean;
	readonly castId: number;
	readonly device: DeviceLabel | null;
	readonly picked: boolean;
	readonly position: number;
	readonly duration: number | null;
	readonly playing: boolean;
	readonly rate: number;
	readonly rejoins: number;
	readonly pendingSeek: boolean;
	readonly sentRate: number | null;
	readonly audio: AudioChoice | null;
	readonly sentAudio: AudioChoice | null;
	readonly receiverAudio: boolean | null;
	readonly seq: number;
	readonly seekSeq: number;
	readonly playSeq: number;
	readonly rateSeq: number;
	readonly loadSeq: number;
	readonly timer: ArmedTimer | null;
	readonly timerSeq: number;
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

export const REMOTE_STATES: readonly StateName[] = Object.freeze(["connecting", "loading", "playing", "paused", "buffering", "ended", "reconnecting"] as const);

export function isRemote(state: CastState): boolean {
	return REMOTE_STATES.includes(state.name);
}

export function canStartCast(state: CastState): boolean {
	return state.name === "available" && state.ctx.canCast && !state.ctx.rejected;
}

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

export function fromOtherCast(state: CastState, event: CastEvent): boolean {
	return "cast" in event && event.cast !== state.ctx.castId;
}

type Handler<T extends CastEventType> = (s: CastState, e: CastEventOf<T>) => CastStep;

export const IGNORE = "ignore";
type Row = { readonly [T in CastEventType]: Handler<T> | typeof IGNORE };

const NONE: readonly CastCommand[] = Object.freeze([]);

function unchanged(s: CastState): CastStep {
	return { state: s, commands: NONE };
}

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

function toRest(s: CastState, commands: readonly CastCommand[] = NONE): CastStep {
	return go(s, restOf(s.ctx), { device: null, picked: false, pendingSeek: false, error: null }, commands);
}

function resumeLocal(ctx: CastContext, file: "current" | "previous" = "current"): CastCommand {
	return { type: "resumeLocal", at: ctx.position, play: ctx.playing, file };
}

function fallback(s: CastState, code: CastErrorCode, patch: Partial<CastContext> = {}): CastStep {
	return go(s, "error", { ...patch, error: code }, [{ type: "disconnect" }, resumeLocal(s.ctx), { type: "showError", code }]);
}

function leave(s: CastState, file: "current" | "previous" = "current"): CastStep {
	return go(s, "disconnecting", {}, [{ type: "disconnect" }, resumeLocal(s.ctx, file)]);
}

function lost(s: CastState): CastStep {
	if (s.ctx.rejoins >= s.ctx.config.maxRejoins) return fallback(s, "receiver_lost");
	return go(s, "reconnecting", { rejoins: s.ctx.rejoins + 1 }, [{ type: "rejoin", cast: s.ctx.castId }]);
}

function plays(state: RemoteMediaState | StateName): boolean {
	return state === "playing" || state === "buffering";
}

function playbackName(reported: PlaybackState, playing: boolean): PlaybackState {
	if (plays(reported) === playing) return reported;
	return playing ? "playing" : "paused";
}

function seekingName(playing: boolean): PlaybackState {
	return playing ? "buffering" : "paused";
}

function current(ack: number | undefined, seq: number): boolean {
	return ack === undefined || ack >= seq;
}

function clampAt(at: number, duration: number | null): number {
	return Math.min(at, duration ?? MAX_POSITION_MS);
}

function expire(onExpire: (s: CastState) => CastStep): Handler<"timeout"> {
	return (s, e) => {
		const armed = s.ctx.timer;
		if (!armed || armed.name !== e.timer || armed.id !== e.id) return unchanged(s);
		return onExpire({ name: s.name, ctx: { ...s.ctx, timer: null } });
	};
}

const setFormat: Handler<"format"> = (s, e) => {
	const c = s.ctx;
	const sameFile = e.key === c.fileKey;
	const patch: Partial<CastContext> = { fileKey: e.key, canCast: e.canCast, rejected: sameFile ? c.rejected : false };
	if (!sameFile && isRemote(s)) return leave(same(s, patch).state, "previous");
	return same(s, patch);
};

const setDevices: Handler<"devices"> = (s, e) =>
	s.name === "unavailable" || s.name === "available" ? go(s, e.available ? "available" : "unavailable", { devices: e.available }) : same(s, { devices: e.available });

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

const wantPlay: Handler<"play"> = (s) => same(s, { playing: true });
const wantPause: Handler<"pause"> = (s) => same(s, { playing: false });
const wantSeek: Handler<"seek"> = (s, e) => same(s, { position: clampAt(e.at, s.ctx.duration), pendingSeek: true });
const wantRate: Handler<"rate"> = (s, e) => same(s, { rate: e.rate });
const wantAudio: Handler<"audio"> = (s, e) => same(s, { audio: e.audio });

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

const load: Handler<"sessionStarted"> = (s, e) => {
	const c = s.ctx;
	const seq = c.seq + 1;
	const receiverAudio = e.audioTracks ?? c.receiverAudio;
	return go(s, "loading", { device: e.device ?? c.device, picked: true, seq, seekSeq: 0, playSeq: 0, rateSeq: 0, loadSeq: seq, sentRate: c.rate, sentAudio: c.audio, receiverAudio, pendingSeek: false }, [
		{ type: "load", at: c.position, play: c.playing, rate: c.rate, audio: c.audio, seq },
	]);
};

const connectFailed: Handler<"sessionFailed"> = (s, e) => (e.reason === "cancelled" ? toRest(s, [resumeLocal(s.ctx)]) : fallback(s, "connect_failed"));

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
		seq += 1;
		rateSeq = seq;
		sentRate = rate;
		commands.push({ type: "setRate", rate, seq });
	} else if (e.rate !== undefined && current(e.ack, c.rateSeq)) {
		rate = sentRate = e.rate;
	}
	let { sentAudio } = c;
	if (!sameAudio(sentAudio, c.audio)) {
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

const status: Handler<"mediaStatus"> = (s, e) => {
	const c = s.ctx;
	const duration = e.duration ?? c.duration;
	if (e.state === "loading") return same(s, { duration }, NONE, c.playing ? "buffering" : "paused");
	const playing = current(e.ack, c.playSeq) ? plays(e.state) : c.playing;
	const adoptRate = e.rate !== undefined && current(e.ack, c.rateSeq);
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

const I = IGNORE;
const row = (r: Row): Row => Object.freeze(r);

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

export function ignores(state: StateName, type: CastEventType): boolean {
	return TABLE[state][type] === IGNORE;
}

export function step(state: CastState, event: CastEvent): CastStep {
	const e = validEvent(event);
	if (!e || fromOtherCast(state, e)) return unchanged(state);
	const handler = TABLE[state.name][e.type];
	if (handler === IGNORE) return unchanged(state);
	return (handler as (s: CastState, e: CastEvent) => CastStep)(state, e);
}
