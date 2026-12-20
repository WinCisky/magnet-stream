import { normalizeSubtitle } from "./quirks";

export function nativeSubtitle(ext: string): boolean {
	return ext === "srt" || ext === "vtt";
}

export function toWebVtt(bytes: Uint8Array, ext: string): string | null {
	if (!nativeSubtitle(ext)) return null;
	const text = new TextDecoder().decode(normalizeSubtitle(bytes));
	if (ext === "vtt") return /^WEBVTT/.test(text) ? text : `WEBVTT\n\n${text}`;
	const cues = text.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
	return `WEBVTT\n\n${cues}`;
}
