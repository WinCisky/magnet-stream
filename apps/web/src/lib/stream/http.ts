export const STREAM_PREFIX = "stream/";

const INFO_HASH = /^[0-9a-f]{40}$/;
const FILE_INDEX = /^(0|[1-9][0-9]{0,5})$/;

export interface StreamTarget {
	infoHash: string;
	file: number;
}

export function parseStreamPath(pathname: string, scopePath = "/"): StreamTarget | null {
	const prefix = `${scopePath.replace(/\/?$/, "/")}${STREAM_PREFIX}`;
	if (!pathname.startsWith(prefix)) return null;
	const parts = pathname.slice(prefix.length).split("/");
	if (parts.length !== 2) return null;
	const [infoHash, file] = parts;
	if (!INFO_HASH.test(infoHash) || !FILE_INDEX.test(file)) return null;
	return { infoHash, file: Number(file) };
}

export function streamPath(infoHash: string, file: number, scopePath = "/"): string {
	if (!INFO_HASH.test(infoHash) || !Number.isSafeInteger(file) || !FILE_INDEX.test(String(file))) {
		throw new RangeError("invalid stream target");
	}
	return `${scopePath.replace(/\/?$/, "/")}${STREAM_PREFIX}${infoHash}/${file}`;
}

export type RangeRequest =
	| { kind: "full" }
	| { kind: "partial"; start: number; end: number }
	| { kind: "unsatisfiable" };

const SINGLE_RANGE = /^bytes[ \t]*=[ \t]*([0-9]*)[ \t]*-[ \t]*([0-9]*)[ \t]*$/i;

export function parseRange(header: string | null | undefined, size: number): RangeRequest {
	if (!header || header.length > 200) return { kind: "full" };
	const m = SINGLE_RANGE.exec(header.trim());
	if (!m) return { kind: "full" };
	const [, first, last] = m;
	if (first === "" && last === "") return { kind: "full" };
	if (first === "") {
		const n = Number(last);
		if (n === 0 || size === 0) return { kind: "unsatisfiable" };
		return { kind: "partial", start: Math.max(0, size - n), end: size };
	}
	const start = Number(first);
	if (last !== "" && Number(last) < start) return { kind: "full" };
	if (start >= size) return { kind: "unsatisfiable" };
	const end = last === "" ? size : Math.min(size, Number(last) + 1);
	return { kind: "partial", start, end };
}

const TYPES: Record<string, string> = {
	mp4: "video/mp4",
	m4v: "video/mp4",
	webm: "video/webm",
	mkv: "video/x-matroska",
	mov: "video/quicktime",
	avi: "video/x-msvideo",
	divx: "video/x-msvideo",
	ts: "video/mp2t",
	m2ts: "video/mp2t",
	mts: "video/mp2t",
	ogv: "video/ogg",
	mpg: "video/mpeg",
	mpeg: "video/mpeg",
	vob: "video/mpeg",
	wmv: "video/x-ms-wmv",
	asf: "video/x-ms-asf",
	rm: "application/vnd.rn-realmedia",
	rmvb: "application/vnd.rn-realmedia-vbr",
	ogm: "video/ogg",
	mxf: "application/mxf",
	flv: "video/x-flv",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	flac: "audio/flac",
	ogg: "audio/ogg",
	opus: "audio/ogg",
	wav: "audio/wav",
};

export function contentTypeFor(name: string): string {
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	return Object.hasOwn(TYPES, ext) ? TYPES[ext] : "application/octet-stream";
}

const MAX_NAME = 180;

export function sanitizeName(name: string): string {
	const base = String(name).split(/[/\\]/).at(-1) ?? "";
	const clean = [...base.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()].slice(0, MAX_NAME).join("");
	return clean === "" || clean === "." || clean === ".." ? "video" : clean;
}

export function contentDisposition(name: string, attachment: boolean): string {
	const safe = sanitizeName(name);
	const ascii = safe.replace(/[^\x20-\x7e]/g, "_").replace(/["\\%;]/g, "_");
	const utf8 = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	return `${attachment ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

export interface ResponsePlan {
	status: 200 | 206 | 416;
	headers: Record<string, string>;
	start: number;
	end: number;
}

export function planResponse({ range, size, name, download }: { range: string | null; size: number; name: string; download: boolean }): ResponsePlan {
	const headers: Record<string, string> = {
		"Accept-Ranges": "bytes",
		"Content-Type": contentTypeFor(sanitizeName(name)),
		"Content-Disposition": contentDisposition(name, download),
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "no-store",
		"Cross-Origin-Resource-Policy": "same-origin",
	};
	const asked = parseRange(range, size);
	if (asked.kind === "unsatisfiable") {
		return { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": "0" }, start: 0, end: 0 };
	}
	if (asked.kind === "partial") {
		const { start, end } = asked;
		return {
			status: 206,
			headers: { ...headers, "Content-Range": `bytes ${start}-${end - 1}/${size}`, "Content-Length": String(end - start) },
			start,
			end,
		};
	}
	return { status: 200, headers: { ...headers, "Content-Length": String(size) }, start: 0, end: size };
}
