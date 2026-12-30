import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { audioFrameSplitter, readAviPacket, seekAvi } from "./avi-demuxer.mjs";
import { codecOfFourcc } from "./codec-tags.mjs";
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

const AVI_SOURCE = "packages/avformat/src/formats/IAviFormat.ts";
const AVI_MEMORY =
	"{int32:(p)=>i.f[15](p),int64:(p)=>i.f[17](p),setInt32:(p,v)=>c.M[15](p,v),setInt64:(p,v)=>c.M[17](p,v),data:(p)=>(0,l.s3)(i.f[20](p+24),i.f[15](p+28)),setData:(p,d)=>{const m=(0,h.sY)(d.length+64);(0,l.lW)(m,d.length,d);(0,l.sO)(m+d.length,0,64);(0,f.NX)(p,m,d.length)}}";

/** `from` must match wherever `marker` is; a RegExp names the minifier's variables, which differ between chunks. */
export const PATCHES = [
	{ what: "subtitle renderer", marker: "text2AssEvent(", from: TEXT_EVENT, to: () => TEXT_EVENT_FIXED },
	{ what: "Matroska demuxer", marker: "not support compression stream", from: COMPRESSED_BLOCK, to: () => COMPRESSED_BLOCK_FIXED },
	{
		what: "AVI packet reader",
		marker: AVI_SOURCE,
		from: "async readAVPacket(e,a){try{return await this.readAVPacket_(e,a)}",
		to: () => `async readAVPacket(e,a){try{return await(${readAviPacket})(this,e,a,${audioFrameSplitter},${AVI_MEMORY})}`,
	},
	{
		what: "AVI seek",
		marker: AVI_SOURCE,
		from: /async seek\(e,a,t,r\)\{const i=e\.ioReader\.getPos\(\);.*?:BigInt\(p\.NU\)\}(?=getAnalyzeStreamsCount)/,
		to: () => `async seek(e,a,t,r){return(${seekAvi})(this,e,a,t,r,m.k,p.NU)}`,
	},
	{
		what: "AVI video FourCC lookup",
		marker: AVI_SOURCE,
		from: "a.codecpar.codecId=s.nz[a.codecpar.codecTag];",
		to: () => `a.codecpar.codecId=(${codecOfFourcc})(s.nz,a.codecpar.codecTag);`,
	},
	{
		what: "Matroska FourCC lookup",
		marker: "V_MS/VFW/FOURCC",
		from: "d.codecpar.codecId=u.nz[d.codecpar.codecTag]||0,0===d.codecpar.codecId&&(d.codecpar.codecId,A.pj[d.codecpar.codecTag])",
		to: () => `d.codecpar.codecId=(${codecOfFourcc})(u.nz,d.codecpar.codecTag)||A.pj[d.codecpar.codecTag]||0`,
	},
	// RealVideo: the decoder's own data starts after a 26-byte RealMedia header.
	{
		what: "Matroska RealVideo headers",
		marker: "V_MS/VFW/FOURCC",
		from: 'let o=0;if("V_MS/VFW/FOURCC"===t.codecId',
		to: () => 'let o=t.codecId.startsWith("V_REAL/")?26:0;if("V_MS/VFW/FOURCC"===t.codecId',
	},
	// The PCM format comes from the bit depth; the track's (optional) codec name was read instead of its codec id.
	{
		what: "Matroska PCM formats",
		marker: "A_PCM/FLOAT/IEEE\"===",
		from: /"(A_PCM\/[A-Z/]+)"===t\.codecName/g,
		to: (_, id) => `"${id}"===t.codecId`,
	},
	// The mp3 decoder also decodes layers 1 and 2, and mpeg2video also MPEG-1: the TS and PS demuxers already say so.
	{
		what: "Matroska codec table",
		marker: '"A_MPEG/L2":',
		from: '"A_MPEG/L2":86016,"A_MPEG/L1":86058,',
		to: () => '"A_MPEG/L2":86017,"A_MPEG/L1":86017,',
	},
	{ what: "Matroska codec table", marker: "V_MPEG1:", from: "V_MPEG1:1,", to: () => "V_MPEG1:2," },
	{ what: "RIFF audio codec table", marker: "85:86017,87:", from: "80:86016,85:86017,", to: () => "80:86017,85:86017," },
	// WAVEFORMATEXTENSIBLE: the format tag is the start of the sub-format GUID just read, not the four bytes after it.
	{
		what: "WAVEFORMATEXTENSIBLE reader",
		marker: "unknown subformat: ",
		from: /(\w+)\.slice\(4\)===(\w+)\.IC\|\|\1\.slice\(4\)===\2\.mO\|\|\1\.slice\(4\)===\2\.dd\?\((\w+)\.codecpar\.codecTag=await \w+\.readUint32\(\)/,
		to: (_, guid, ids, stream) =>
			`[${ids}.IC,${ids}.mO,${ids}.dd].includes(${guid}.slice(8))?(${stream}.codecpar.codecTag=parseInt(${guid}.slice(2,4)+${guid}.slice(0,2),16)`,
	},
	{
		what: "MP4 sample entry table",
		marker: ".A.mp4v]:12",
		from: /\[(\w+)\.A\.mp4v\]:12,/,
		to: (_, tag) => {
			const entries = { mp4v: 12, dtsc: 86020, dtsh: 86020, dtsl: 86020, dtse: 86020, s263: 4, jpeg: 7, mjpa: 7 };
			return Object.entries(entries).map(([type, id]) => `[(0,${tag}.A)("${type}")]:${id},`).join("");
		},
	},
	{
		what: "MP4 object type table",
		marker: "103:86018,104:86018",
		from: "64:86018,102:86018,",
		to: () => "165:86019,166:86056,169:86020,96:2,97:2,98:2,99:2,100:2,101:2,106:2,108:7,64:86018,102:86018,",
	},
	{
		what: "RIFF video codec table",
		marker: '("RV40")]:69,',
		from: /\[\(0,(\w)\.A\)\("RV40"\)\]:69,/,
		to: (_, tag) =>
			Object.entries({ RV40: 69, RV30: 68, WMV3: 71, WVC1: 70 }).map(([fourcc, id]) => `[(0,${tag}.A)("${fourcc}")]:${id},`).join(""),
	},
	// The DTS sync word is 7ffe8001.
	{ what: "MPEG-PS DTS sync", marker: "128===e[r+2]", from: "128===e[r+2]&&129===e[r+3]", to: () => "128===e[r+2]&&1===e[r+3]" },
	{ what: "MPEG-PS DTS sync", marker: "128===e[r+2]", from: "129!==e[r+a+i.frameSize+3]", to: () => "1!==e[r+a+i.frameSize+3]" },
	// The DTS header is 10 bytes long: with less, its reader throws and the file doesn't open.
	{ what: "DTS filter", marker: "parse dts header failed", from: "if(t>s.length-6)", to: () => "if(t>s.length-10)" },
	// MPEG audio filter: reads each frame's own header, and times frames by their samples (it used their bytes).
	{
		what: "MPEG audio filter",
		marker: "found syncWord not 0xFFE",
		from: /(\w)=s\[1\]>>>3&3,(\w)=\(12&s\[2\]\)>>>2,/,
		to: (_, version, rate) => `${version}=s[t+1]>>>3&3,${rate}=(12&s[t+2])>>>2,`,
	},
	{
		what: "MPEG audio filter",
		marker: "found syncWord not 0xFFE",
		from: /(this\.lastDts=a;break\}const \w=\(0,\w\.k\)\(BigInt\(Math\.floor\()\w(\/\w\*\w\.SF\)\))/,
		to: (_, before, after) =>
			`${before}(3===this.frameHeader.layer?384:1===this.frameHeader.layer&&3!==this.frameHeader.version?576:1152)${after}`,
	},
];

export function patchChunk(source) {
	let code = source;
	for (const { what, marker, from, to } of PATCHES) {
		if (!source.includes(marker)) continue;
		const patched = code.replace(from, to);
		if (patched === code) throw new Error(`libmedia's ${what} changed: update the patch in scripts/vite-libmedia.mjs`);
		code = patched;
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
