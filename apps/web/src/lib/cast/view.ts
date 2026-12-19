// What the player shows for each state of the Cast machine (U4-05,
// docs/design.md §6.3): pure, so every state's UI is checked by a unit test.
//
// - The Cast button: hidden while no device is around, while the file can't
//   be cast (or the receiver refused it), and while a cast ends (`disconnecting`,
//   `error`): it never shows as a dead button. Idle in `available`; pulsing
//   while connecting; "casting" while the receiver has playback, when it
//   opens the cast menu ("Cancel" / "Stop casting").
// - One status line in the frame: "Connecting to <device>…" while
//   connecting, and for 5 s (the machine's `error` state) why the cast
//   ended, always with "playing here": local playback has taken over.
// - While the receiver has playback: a dark frame with "Playing on <device>"
//   centred, and a second line for what the receiver is doing.
//
// - The audio menu while casting: when the receiver said it can't pick an
//   audio track (its hello: the TV's browser lacks `audioTracks`), one note
//   in the menu, "Audio language is set by the file on the TV", and its
//   items disabled: the TV plays the file's default track whatever is
//   picked here.
//
// - Mute and the volume slider while casting (`remote`): shown, aria-disabled,
//   with the tooltip VOLUME_NOTE; the `m` key does nothing (the player).
//
// The device's name comes from the machine's opaque label (`deviceName`),
// for display only: it is never logged nor put in diagnostics.

import { canStartCast, deviceName, isRemote, type CastErrorCode, type CastState } from "./machine.ts";

export type CastButton = "hidden" | "idle" | "connecting" | "casting";

export interface CastLine {
	/** What happened; it is cut (…) when it doesn't fit… */
	text: string;
	/** …while this always shows after it: ": playing here" (local playback took over), or null. */
	tail: string | null;
	/**
	 * The device's name as `text` writes it, on a failure line that names
	 * one: only the name is cut when the line doesn't fit, never what
	 * happened (`lineParts`).
	 */
	name?: string;
	/** `progress`: with a spinner; `error`: with the alert icon; `info`: plain (the cast ended elsewhere). */
	kind: "progress" | "error" | "info";
}

export interface CastFrame {
	/** "Playing on Living Room TV". */
	title: string;
	/** What the receiver does now ("Paused", "Reconnecting…"); null while it plays. */
	detail: string | null;
	/** The detail is work in progress (a spinner next to it). */
	spinner: boolean;
}

export interface CastView {
	button: CastButton;
	/** The button's accessible name. */
	label: string;
	/** The status line in the frame, or none. */
	line: CastLine | null;
	/** The dark frame while the receiver has playback, or none. */
	frame: CastFrame | null;
	/** The cast menu (the button while connecting or casting): its heading and its one action. */
	menu: { heading: string; action: "Cancel" | "Stop casting" } | null;
	/** The page's controls drive the receiver. */
	remote: boolean;
	/** The audio menu's note while the receiver can't pick the track (its items are disabled then); null: none. */
	audioNote: string | null;
}

/** The audio menu's note while casting to a receiver that plays only the file's default track. */
export const AUDIO_NOTE = "Audio language is set by the file on the TV";

/** The tooltip on the page's mute and volume while casting (they stay, off: the TV has its own volume, design §6.3). */
export const VOLUME_NOTE = "Volume is set on the TV";

/** Why a cast ended, as the one status line says it (local playback has taken over). */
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
			// loading, playing, paused, buffering, ended, reconnecting: the receiver has playback.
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

/**
 * A status line in three parts (design §6.3, S-08): what comes before the
 * device's name, the name (the one part cut with "…" when the line doesn't
 * fit), and what comes after it with the tail (": playing here"). A line
 * without a name puts its whole text in the part that is cut, so a long one
 * is still cut before the tail.
 */
export function lineParts(line: CastLine): { lead: string; name: string; rest: string } {
	const tail = line.tail ?? "";
	const at = line.name ? line.text.indexOf(line.name) : -1;
	if (!line.name || at < 0) return { lead: "", name: line.text, rest: tail };
	return { lead: line.text.slice(0, at), name: line.name, rest: line.text.slice(at + line.name.length) + tail };
}
