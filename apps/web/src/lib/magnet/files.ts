const VIDEO_EXTENSIONS = new Set([
	"mp4",
	"mkv",
	"webm",
	"avi",
	"mov",
	"m4v",
	"wmv",
	"flv",
	"ts",
	"mpg",
	"mpeg",
	"ogv",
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

/** "37 %" for a partly saved file: "<1 %" and "99 %" rather than rounding to 0 or 100. */
export function partialPercent(savedBytes: number, size: number): string {
	const percent = size > 0 ? (100 * savedBytes) / size : 0;
	return percent < 1 ? "<1 %" : `${Math.min(99, Math.floor(percent))} %`;
}

/**
 * A file name cut after its separators ("Show.S01E01.1080p.mkv" →
 * "Show." "S01E01." …), so long names wrap there instead of mid-word.
 */
export function nameParts(name: string): string[] {
	return name.match(/[^._\-/\s]*(?:[._\-/\s]+|$)/g)?.filter(Boolean) ?? [name];
}

// Stable text for the progress block (design §5.4, "no layout shift"): fixed
// decimals and units, so that with `tabular-nums` a number's width only
// changes when its digit count does (9.9 to 10.0).

/** A value not known yet. */
export const UNKNOWN = "—";

const FIXED_UNITS = ["KB", "MB", "GB", "TB"];

/**
 * A size with one decimal and a unit from KB up: "0.5 KB", "123.4 MB",
 * "1.4 GB" (units of 1024; the unit steps up before the number reaches
 * 1000, so it has at most three integer digits); `—` when not finite.
 */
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

/** A rate in the same fixed format: "2.1 MB/s". */
export function formatRateFixed(bytesPerSecond: number): string {
	return Number.isFinite(bytesPerSecond) ? `${formatBytesFixed(bytesPerSecond)}/s` : UNKNOWN;
}

/**
 * A percentage with one decimal, truncated (never rounded up to 100.0 before
 * the work is done: unless `complete`, it stops at 99.9): "8.5", "42.3", "100.0".
 */
export function formatPercentFixed(percent: number, complete = false): string {
	if (complete) return "100.0";
	const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0));
	return (Math.min(999, Math.floor(clamped * 10 + 1e-9)) / 10).toFixed(1);
}

/**
 * A remaining time as "m:ss" ("9:59", "12:03"); from one hour "h:mm:ss".
 * Capped at 99:59:59; `—` when not a finite number.
 */
export function formatEtaFixed(seconds: number): string {
	if (!Number.isFinite(seconds)) return UNKNOWN;
	const s = Math.min(Math.round(Math.max(0, seconds)), 99 * 3600 + 59 * 60 + 59);
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const rest = String(s % 60).padStart(2, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
}
