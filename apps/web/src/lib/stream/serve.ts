import { MAX_READ } from "./protocol.ts";
import { parseStreamPath, planResponse, type StreamTarget } from "./http.ts";

export interface FileLink {
	size: number;
	name: string;
	read(offset: number, length: number): Promise<Uint8Array>;
	close(): void;
}

export type FindFile = (target: StreamTarget) => Promise<FileLink | null>;

const CHUNK = 256 * 1024;

const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
	new Response(text, {
		status,
		headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...extra },
	});

export async function serveStream(request: Request, scopePath: string, find: FindFile): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") return plain(405, "Method not allowed", { Allow: "GET, HEAD" });
	const url = new URL(request.url);
	const target = parseStreamPath(url.pathname, scopePath);
	if (!target) return plain(404, "Not found");
	let link: FileLink | null;
	try {
		link = await find(target);
	} catch {
		link = null;
	}
	if (!link) return plain(404, "Not found");
	const plan = planResponse({ range: request.headers.get("Range"), size: link.size, name: link.name, download: url.searchParams.has("download") });
	if (request.method === "HEAD" || plan.start >= plan.end) {
		link.close();
		return new Response(null, { status: plan.status, headers: plan.headers });
	}
	return new Response(body(link, plan.start, plan.end), { status: plan.status, headers: plan.headers });
}

function body(link: FileLink, start: number, end: number): ReadableStream<Uint8Array> {
	let at = start;
	let done = false;
	const finish = () => {
		if (done) return;
		done = true;
		link.close();
	};
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (at >= end) {
					finish();
					controller.close();
					return;
				}
				let bytes: Uint8Array;
				try {
					bytes = await link.read(at, Math.min(CHUNK, MAX_READ, end - at));
				} catch (e) {
					finish();
					controller.error(e);
					return;
				}
				if (bytes.length === 0 || bytes.length > end - at) {
					finish();
					controller.error(new Error("stream ended early"));
					return;
				}
				at += bytes.length;
				controller.enqueue(bytes);
				if (at >= end) {
					finish();
					controller.close();
				}
			},
			cancel() {
				finish();
			},
		},
		{ highWaterMark: 0 },
	);
}
