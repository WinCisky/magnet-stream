import { canStartCast, deviceName, isRemote, type CastErrorCode, type CastState } from "./machine.ts";

export type CastButton = "hidden" | "idle" | "connecting" | "casting";

export interface CastLine {
	text: string;
	tail: string | null;
	name?: string;
	kind: "progress" | "error" | "info";
}

export interface CastFrame {
	title: string;
	detail: string | null;
	spinner: boolean;
}

export interface CastView {
	button: CastButton;
	label: string;
	line: CastLine | null;
	frame: CastFrame | null;
	menu: { heading: string; action: "Cancel" | "Stop casting" } | null;
	remote: boolean;
	audioNote: string | null;
}

export const AUDIO_NOTE = "Audio language is set by the file on the TV";

export const VOLUME_NOTE = "Volume is set on the TV";

export function castErrorText(code: CastErrorCode, device: string | null): string {
	const subject = device ?? "The Chromecast";
	const object = device ?? "the Chromecast";
	switch (code) {
		case "connect_failed":
			return `Couldn't connect to ${object}: playing here`;
		case "connect_timeout":
			return `${subject} didn't answer: playing here`;
		case "load_failed":
			return `${subject} couldn't play this video: playing here`;
		case "unsupported":
			return `This video can't play on ${object}: playing here`;
		case "load_timeout":
			return `${subject} took too long to start: playing here`;
		case "receiver_lost":
			return `Lost the connection to ${object}: playing here`;
		case "session_ended":
			return "Casting ended: playing here";
	}
}

const HERE = ": playing here";

const DETAIL: Partial<Record<CastState["name"], { detail: string; spinner: boolean }>> = {
	loading: { detail: "Loading…", spinner: true },
	paused: { detail: "Paused", spinner: false },
	buffering: { detail: "Waiting for data…", spinner: true },
	ended: { detail: "Ended", spinner: false },
	reconnecting: { detail: "Reconnecting…", spinner: true },
};

export function castView(state: CastState): CastView {
	const name = deviceName(state.ctx.device);
	const hidden: CastView = { button: "hidden", label: "Cast", line: null, frame: null, menu: null, remote: false, audioNote: null };
	switch (state.name) {
		case "unavailable":
		case "disconnecting":
			return hidden;
		case "available":
			return canStartCast(state) ? { ...hidden, button: "idle", label: "Cast to a device" } : hidden;
		case "error": {
			const code = state.ctx.error;
			if (!code) return hidden;
			const text = castErrorText(code, name).slice(0, -HERE.length);
			const line: CastLine = { text, tail: HERE, kind: code === "session_ended" ? "info" : "error" };
			if (name && text.includes(name)) line.name = name;
			return { ...hidden, line };
		}
		case "connecting": {
			const text = name ? `Connecting to ${name}…` : "Connecting…";
			return {
				button: "connecting",
				label: name ? `Connecting to ${name}: cast menu` : "Connecting: cast menu",
				line: { text, tail: null, kind: "progress" },
				frame: null,
				menu: { heading: text, action: "Cancel" },
				remote: true,
				audioNote: null,
			};
		}
		default: {
			const title = `Playing on ${name ?? "the Chromecast"}`;
			const detail = DETAIL[state.name] ?? null;
			return {
				button: "casting",
				label: `${title}: cast menu`,
				line: null,
				frame: { title, detail: detail?.detail ?? null, spinner: detail?.spinner ?? false },
				menu: { heading: title, action: "Stop casting" },
				remote: isRemote(state),
				audioNote: state.ctx.receiverAudio === false ? AUDIO_NOTE : null,
			};
		}
	}
}

export function lineParts(line: CastLine): { lead: string; name: string; rest: string } {
	const tail = line.tail ?? "";
	const at = line.name ? line.text.indexOf(line.name) : -1;
	if (!line.name || at < 0) return { lead: "", name: line.text, rest: tail };
	return { lead: line.text.slice(0, at), name: line.name, rest: line.text.slice(at + line.name.length) + tail };
}
