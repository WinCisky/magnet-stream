import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { libmediaDir } from "./libmedia-dir.mjs";
import { inflateBlock } from "./matroska-zlib.mjs";
import { htmlToAss } from "./subtitle-markup.mjs";

const ESM_DIR = fileURLToPath(new URL("dist/esm/", libmediaDir()));
const ENTRY = "@libmedia/avplayer/dist/esm/avplayer.js";
const CHUNK = /^\d+\.avplayer\.js$/;

const TEXT_EVENT =
	"text2AssEvent(e,t,s){return{type:1,ReadOrder:0,Layer:0,Start:t,End:s,Style:\"Default\",Name:\"\",MarginL:0,MarginR:0,MarginV:0,Text:{raw:e,combined:e,parsed:[{tags:[],text:e,drawing:[]}]}}}webvtt2AssEvent(e,t,s){for(let t=0;t<B.length;t++)e=e.replace(B[t].reg,B[t].value);return this.text2AssEvent(e,t,s)}";
const TEXT_EVENT_FIXED = `text2AssEvent(e,t,s){return{type:1,ReadOrder:0,Layer:0,Start:t,End:s,Style:"Default",Name:"",MarginL:0,MarginR:0,MarginV:0,Text:(0,u.r)((${htmlToAss.toString()})(e))}}webvtt2AssEvent(e,t,s){return this.text2AssEvent(e,t,s)}`;

const COMPRESSED_BLOCK =
	"3===e.compression.algo?(o=e.compression.settings.data,s+=o.length,f=o.length):T.h2(`not support compression stream, algo: ${e.compression.algo}`,F,935)";
const COMPRESSED_BLOCK_FIXED = `3===e.compression.algo?(o=e.compression.settings.data,s+=o.length,f=o.length):0===e.compression.algo?(o=await(${inflateBlock.toString()})(this.blockReader.readBuffer(k[a])),s=o.length,f=o.length,k[a]=0):T.h2(\`not support compression stream, algo: \${e.compression.algo}\`,F,935)`;

const PATCHES = [
	{ what: "subtitle renderer", marker: "text2AssEvent(", from: TEXT_EVENT, to: TEXT_EVENT_FIXED },
	{ what: "Matroska demuxer", marker: "not support compression stream", from: COMPRESSED_BLOCK, to: COMPRESSED_BLOCK_FIXED },
];

export function patchChunk(code) {
	for (const { what, marker, from, to } of PATCHES) {
		if (!code.includes(marker)) continue;
		if (!code.includes(from)) throw new Error(`libmedia's ${what} changed: update the patch in scripts/vite-libmedia.mjs`);
		code = code.replace(from, () => to);
	}
	return code;
}

export function libmediaChunks() {
	return {
		name: "libmedia-chunks",
		config: () => ({ optimizeDeps: { exclude: ["@libmedia/avplayer"] } }),
		transform(code, id) {
			const path = id.split("?")[0].replaceAll("\\", "/");
			if (!path.includes("@libmedia/avplayer/dist/esm/") || !CHUNK.test(posix.basename(path))) return;
			const patched = patchChunk(code);
			return patched === code ? undefined : { code: patched, map: null };
		},
		generateBundle(_options, bundle) {
			const host = Object.values(bundle).find(
				(c) => c.type === "chunk" && c.moduleIds.some((id) => id.replaceAll("\\", "/").endsWith(ENTRY)),
			);
			if (!host) return;
			const dir = posix.dirname(host.fileName);
			for (const name of readdirSync(ESM_DIR)) {
				if (!CHUNK.test(name)) continue;
				const source = patchChunk(readFileSync(ESM_DIR + name, "utf8"));
				this.emitFile({ type: "asset", fileName: posix.join(dir, name), source });
			}
		},
	};
}
