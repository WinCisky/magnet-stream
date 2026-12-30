import type { CastFormat } from "./protocol.ts";

export type CastVerdict = { cast: true; format: CastFormat } | { cast: false; reason: string };

const BY_EXTENSION: Record<string, CastFormat> = {
	mp4: "mp4",
	m4v: "mp4",
	webm: "webm",
	mkv: "mkv",
	mov: "mov",
	avi: "avi",
	divx: "avi",
	ts: "ts",
	m2ts: "ts",
	mts: "ts",
	ogv: "ogv",
	ogm: "ogv",
	mpg: "mpg",
	mpeg: "mpg",
	vob: "mpg",
	wmv: "wmv",
	asf: "wmv",
	flv: "flv",
};

export function castFormatOf(ext: string): CastFormat | null {
	const e = String(ext).toLowerCase();
	return Object.hasOwn(BY_EXTENSION, e) ? BY_EXTENSION[e] : null;
}

export function canCast(file: { ext: string; size?: number }): CastVerdict {
	if (file.size !== undefined && !(Number.isSafeInteger(file.size) && file.size > 0)) return { cast: false, reason: "empty file" };
	return { cast: true, format: castFormatOf(file.ext) ?? "other" };
}
