const VIDEO_EXTENSIONS = new Set([
	"mp4",
	"mkv",
	"webm",
	"avi",
	"divx",
	"mov",
	"m4v",
	"wmv",
	"asf",
	"flv",
	"ts",
	"m2ts",
	"mts",
	"mpg",
	"mpeg",
	"vob",
	"ogv",
	"ogm",
	"rm",
	"rmvb",
	"mxf",
	"3gp",
]);

export function isVideoFile(path: string): boolean {
	const ext = path.split(".").pop()?.toLowerCase();
	return !!ext && VIDEO_EXTENSIONS.has(ext);
}

export function formatBytes(bytes: number): string {
	if (bytes === 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
	const value = bytes / 1024 ** exponent;
	return `${exponent === 0 ? value : value.toFixed(2)} ${units[exponent]}`;
}

export function partialPercent(savedBytes: number, size: number): string {
	const percent = size > 0 ? (100 * savedBytes) / size : 0;
	return percent < 1 ? "<1 %" : `${Math.min(99, Math.floor(percent))} %`;
}

export function nameParts(name: string): string[] {
	return name.match(/[^._\-/\s]*(?:[._\-/\s]+|$)/g)?.filter(Boolean) ?? [name];
}

export const UNKNOWN = "—";

const FIXED_UNITS = ["KB", "MB", "GB", "TB"];

export function formatBytesFixed(bytes: number): string {
	if (!Number.isFinite(bytes)) return UNKNOWN;
	let value = Math.max(0, bytes) / 1024;
	let unit = 0;
	while (unit < FIXED_UNITS.length - 1 && Math.round(value * 10) / 10 >= 1000) {
		value /= 1024;
		unit++;
	}
	return `${value.toFixed(1)}\u00a0${FIXED_UNITS[unit]}`;
}

export function formatRateFixed(bytesPerSecond: number): string {
	return Number.isFinite(bytesPerSecond) ? `${formatBytesFixed(bytesPerSecond)}/s` : UNKNOWN;
}

export function formatPercentFixed(percent: number, complete = false): string {
	if (complete) return "100.0";
	const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
	return (Math.min(999, Math.floor(clamped * 10 + 1e-9)) / 10).toFixed(1);
}

export function formatEtaFixed(seconds: number): string {
	if (!Number.isFinite(seconds)) return UNKNOWN;
	const s = Math.min(Math.round(Math.max(0, seconds)), 99 * 3600 + 59 * 60 + 59);
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const rest = String(s % 60).padStart(2, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
}
