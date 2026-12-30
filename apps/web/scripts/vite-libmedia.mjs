import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { audioFrameSplitter, readAviPacket, seekAvi } from "./avi-demuxer.mjs";
import { codecOfFourcc } from "./codec-tags.mjs";
import {
	completePacket,
	completeTrack,
	hasRecoveryPoint,
	indexPcmChunk,
	isAc3Core,
	isBluRay,
	isMpegAudioHeader,
	movPcmFormat,
	pictureTimes,
	readMovSoundBox,
	readSoundHeader,
	readWaveFormat,
	splitTrueHd,
	tsStreamType,
	tsSubtitlePids,
	tsTrack,
	vc1Headers,
} from "./demuxer-fixes.mjs";
import { ffmpegFormat, isFfmpegFormat, openDemuxer } from "./ffmpeg-format.mjs";
import { libmediaDir } from "./libmedia-dir.mjs";
import { inflateBlock } from "./matroska-zlib.mjs";
import { htmlToAss } from "./subtitle-markup.mjs";

const ESM_DIR = fileURLToPath(new URL("dist/esm/", libmediaDir()));
const ENTRY = "@libmedia/avplayer/dist/esm/avplayer.js";
const CHUNK = /^\d+\.avplayer\.js$/;
const SOURCE = /^(\d+\.)?avplayer\.js$/;

/** What the FFmpeg demuxer asks the page's `getWasm` for: libmedia's demuxers can only ask for decoders. */
export const DEMUXER = 0x64656d78;

const TEXT_EVENT =
	"text2AssEvent(e,t,s){return{type:1,ReadOrder:0,Layer:0,Start:t,End:s,Style:\"Default\",Name:\"\",MarginL:0,MarginR:0,MarginV:0,Text:{raw:e,combined:e,parsed:[{tags:[],text:e,drawing:[]}]}}}webvtt2AssEvent(e,t,s){for(let t=0;t<B.length;t++)e=e.replace(B[t].reg,B[t].value);return this.text2AssEvent(e,t,s)}";
const TEXT_EVENT_FIXED = `text2AssEvent(e,t,s){return{type:1,ReadOrder:0,Layer:0,Start:t,End:s,Style:"Default",Name:"",MarginL:0,MarginR:0,MarginV:0,Text:(0,u.r)((${htmlToAss.toString()})(e))}}webvtt2AssEvent(e,t,s){return this.text2AssEvent(e,t,s)}`;

const COMPRESSED_BLOCK =
	"3===e.compression.algo?(o=e.compression.settings.data,s+=o.length,f=o.length):T.h2(`not support compression stream, algo: ${e.compression.algo}`,F,935)";
const COMPRESSED_BLOCK_FIXED = `3===e.compression.algo?(o=e.compression.settings.data,s+=o.length,f=o.length):0===e.compression.algo?(o=await(${inflateBlock.toString()})(this.blockReader.readBuffer(k[a])),s=o.length,f=o.length,k[a]=0):T.h2(\`not support compression stream, algo: \${e.compression.algo}\`,F,935)`;

const AVI_SOURCE = "packages/avformat/src/formats/IAviFormat.ts";
const AVI_MEMORY =
	"{int32:(p)=>i.f[15](p),int64:(p)=>i.f[17](p),setInt32:(p,v)=>c.M[15](p,v),setInt64:(p,v)=>c.M[17](p,v),data:(p)=>(0,l.s3)(i.f[20](p+24),i.f[15](p+28)),setData:(p,d)=>{const m=(0,h.sY)(d.length+64);(0,l.lW)(m,d.length,d);(0,l.sO)(m+d.length,0,64);(0,f.NX)(p,m,d.length)}}";

/** Our demuxer takes the place of libmedia's for IVF, a format no torrent is in: 5 is that format's number. */
const FFMPEG_MEMORY =
	"{copyOf:(b)=>{const p=(0,c.sY)(b.length+64);(0,s.lW)(p,b.length,b);(0,s.sO)(p+b.length,0,64);return p},write(p,b,o){(0,n.NX)(p,this.copyOf(b),b.length);d.M[17](p+8,o.pts);d.M[17](p+16,o.dts);d.M[15](p+32,o.stream);d.M[15](p+36,o.flags);d.M[17](p+48,o.duration);d.M[17](p+56,o.pos);d.M[15](p+72,o.num);d.M[15](p+76,o.den)}}";
const FFMPEG_CODES = `{type:5,resource:${DEMUXER},NONE:m.Dh,END:-1048576,INVALID:h.LR,UNSUPPORTED:h.E$}`;

/** `from` must match wherever `marker` is; a RegExp names the minifier's variables, which differ between chunks. */
export const PATCHES = [
	{
		what: "format probe",
		marker: "/^DKIF/.test(",
		from: /if\(\/\^DKIF\/\.test\((\w)\)\)return 5;(.{1,900}?return 14\}\}\})return (\w)\}/,
		to: (_, _magic, rest, format) => `if((${isFfmpegFormat})(await e.peekBuffer(4)))return 5;${rest}return ${format}<0?5:${format}}`,
	},
	{
		// WMA's tables depend on the bit rate the file declares.
		what: "stream analysis",
		marker: ".codecpar.bitrate=BigInt(Math.floor(8*",
		from: /(\w)\.codecpar\.bitrate=(BigInt\(Math\.floor\(8\*\w\[\w\.index\]\/\w\)\))/,
		to: (_, stream, measured) =>
			`${stream}.codecpar.bitrate=[86023,86024].includes(${stream}.codecpar.codecId)&&${stream}.codecpar.bitrate||${measured}`,
	},
	{
		// Broadcasts have no other key frames: a seek waited for one for good.
		what: "H.264 key frames",
		marker: "return 5===t||6===t&&6===e[1]",
		from: "return 5===t||6===t&&6===e[1]",
		to: () => `return 5===t||6===t&&(${hasRecoveryPoint})(e)`,
	},
	{
		what: "H.264 key frames",
		marker: "return 5===t||6===t&&6===e[1]",
		from: /if\(6===i&&6===n\.r8\(r\.f\[20\]\(e\+24\)\+\(s\+t\)\+1\)\)return!0;/,
		to: () =>
			`if(6===i){const p=r.f[20](e+24)+s,z=4===t?n.Sg(p):3===t?n.ht(p):2===t?n.yd(p):n.r8(p);if((${hasRecoveryPoint})((0,d.s3)(p+t,Math.max(0,Math.min(z,r.f[15](e+28)-s-t)))))return!0}`,
	},
	{
		what: "IVF demuxer",
		marker: "the file format is not ivf",
		from: /class A extends o\.A\{.*getAnalyzeStreamsCount\(\)\{return 1\}\}/,
		to: () => `const A=(${ffmpegFormat})(o.A,${openDemuxer},${FFMPEG_MEMORY},${FFMPEG_CODES});`,
	},
	// Subtitles stored as pictures go to the player's own renderer (src/lib/player/image-subtitles.ts), which the player puts on the container.
	{
		what: "subtitle decoder",
		marker: "text2AssEvent(",
		from: "createDecoder(){this.decoder&&this.decoder.close(),this.decoder=new c.A({",
		to: () =>
			"createDecoder(){this.decoder&&this.decoder.close();const p=this.options.codecpar,z=n.f[15](p+16);if(this.images=this.options.container.imageSubtitles?.(n.f[15](p+4),z>0?(0,w.s3)(n.f[20](p+12),z).slice():new Uint8Array)??null){const i=this.images;this.decoder={decode:e=>(i.push((0,w.s3)(n.f[20](e+24),n.f[15](e+28)).slice(),Number(n.f[17](e+8)),Number(n.f[17](e+48))),0),flush(){},close(){i.close()}};return}this.decoder=new c.A({",
	},
	{
		// It also stopped its clock once the file was read: the last subtitle stayed to the end.
		what: "subtitle clock",
		marker: "text2AssEvent(",
		from: "!this.queue.length&&this.ended&&this.loop.stop(),this.queue.length<6&&!this.ended&&this.pull();const e=this.options.getCurrentTime()-this.delay;",
		to: () =>
			"(this.images?this.images.pending<200:this.queue.length<6)&&!this.ended&&this.pull();const e=this.options.getCurrentTime()-this.delay;this.images?.draw(Number(e),this.hidden);",
	},
	// Off, it stopped taking packets, and then took 20 a second of all it had missed: turned on late in a film, subtitles came a minute after.
	// It takes them all along now, so there is nothing to throw away when it's turned on.
	{
		what: "subtitle switch",
		marker: "setSubtitleEnable(e){",
		from: /const e=this\.externalSubtitleTasks\.find\(\(e=>e\.streamId===this\.selectedSubtitleStream\.id\)\);e&&\w+\.DemuxerThread\.seek\(e\.taskId,this\.currentTime,8\),this\.subtitleRender\.reset\(\),(this\.subtitleRender\.start\(\)\}else this\.subtitleRender\.stop\(\))/,
		to: (_, start) => start,
	},
	{ what: "subtitle switch", marker: "text2AssEvent(", from: "stop(){this.loop.stop(),this.render.clearAll()}", to: () => "stop(){this.hidden=!0,this.render.clearAll()}" },
	{ what: "subtitle switch", marker: "text2AssEvent(", from: "this.loop.start(),this.ended=!1}", to: () => "this.loop.start(),this.hidden=!1,this.ended=!1}" },
	{ what: "subtitle switch", marker: "text2AssEvent(", from: "t.End>e&&this.render.render(t)", to: () => "t.End>e&&!this.hidden&&this.render.render(t)" },
	{
		// Text takes a packet every 50 ms; one picture can be in ten.
		what: "subtitle packets",
		marker: "text2AssEvent(",
		from: "else this.avpacketPool?this.avpacketPool.release(t):(0,g.Qe)(t);this.pulling=!1}",
		to: () => "else this.avpacketPool?this.avpacketPool.release(t):(0,g.Qe)(t);this.pulling=!1,this.loop&&!this.ended&&this.images?.pending<200&&this.pull()}",
	},
	{ what: "subtitle renderer", marker: "text2AssEvent(", from: "reset(){this.queue.length=0,this.render.clearAll()}", to: () => "reset(){this.queue.length=0,this.render.clearAll(),this.images?.reset()}" },
	{ what: "subtitle renderer", marker: "text2AssEvent(", from: TEXT_EVENT, to: () => TEXT_EVENT_FIXED },
	{
		// A file may leave out what is Matroska's default, zlib.
		what: "Matroska compression",
		marker: "not support compression stream",
		from: /(\w)\.compression&&\(0,\w\.A\)\(\1\.compression\.algo\)&&/,
		to: (_, encoding) => `${encoding}.compression&&(${encoding}.compression.algo??=0,!0)&&`,
	},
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
	// Where the decoder's own data starts: after a 26-byte RealMedia header, or after Windows' sound header.
	{
		what: "Matroska codec data",
		marker: "V_MS/VFW/FOURCC",
		from: 'let o=0;if("V_MS/VFW/FOURCC"===t.codecId',
		to: () =>
			`(${completeTrack})(t,d.codecpar,this.context.info);let o=t.codecId.startsWith("V_REAL/")?26:"A_MS/ACM"===t.codecId?(${readWaveFormat})(d.codecpar,t.codecPrivate?.data,u.gi):0;if("V_MS/VFW/FOURCC"===t.codecId`,
	},
	{
		what: "Matroska packets",
		marker: "not support compression stream",
		from: "(0,y.NX)(i,m,s),0!==B.codecpar.codecType?",
		to: () =>
			`(0,y.NX)(i,m,s),(86041===B.codecpar.codecId||147===B.codecpar.codecId)&&(e=>{const t=(0,I.sY)(e.length+64);(0,r.lW)(t,e.length,e),(0,r.sO)(t+e.length,0,64),(0,y.NX)(i,t,e.length)})((${completePacket})(B.codecpar.codecId,(0,r.s3)(m,s).slice(),R.codecPrivate?.data)),0!==B.codecpar.codecType?`,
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
			const entries = {
				...{ mp4v: 12, s263: 4, jpeg: 7, mjpa: 7, cvid: 43, FFV1: 33, SVQ1: 22, SVQ3: 23, AVdn: 99, CFHD: 212 },
				...{ apch: 147, apcn: 147, apcs: 147, apco: 147, ap4h: 147, ap4x: 147 },
				...{ "dvc ": 24, dvcp: 24, dvpp: 24, dv5n: 24, dv5p: 24 },
				...{ dtsc: 86020, dtsh: 86020, dtsl: 86020, dtse: 86020, alac: 86032, ".mp3": 86017, QDM2: 86035 },
			};
			return Object.entries(entries).map(([type, id]) => `[(0,${tag}.A)("${type}")]:${id},`).join("");
		},
	},
	{
		// A seek threw away what it had read at the new place while the picture got ready: the lines that came next.
		what: "subtitles after a seek",
		marker: "async doSeek(e,t){",
		from: /(async doSeek\(e,t\)\{.{1,900}?else )(a=await \w+\.DemuxerThread\.seek\(this\.taskId,e,8,t\));/,
		to: (_, before, seek) => `${before}{this.subtitleRender?.pause(),${seek},this.subtitleRender?.reset()}`,
	},
	{
		what: "subtitles after a seek",
		marker: "async replayTo(e){",
		from: /(async replayTo\(e\)\{.{1,700}?else )(t=await \w+\.DemuxerThread\.seek\(this\.taskId,e,8\));/,
		to: (_, before, seek) => `${before}{this.subtitleRender?.pause(),${seek},this.subtitleRender?.reset()}`,
	},
	{
		what: "subtitles after a seek",
		marker: "async doSeek(e,t){",
		from: /this\.subtitleRender&&\(this\.subtitleRender\.reset\(\),this\.subtitleRender\.start\(\)\)(?=\}async (?:seek\(e\)|handleEnded\(\)))/g,
		to: () =>
			"this.subtitleRender&&(this.externalSubtitleTasks.some((e=>e.streamId===this.selectedSubtitleStream?.id))&&this.subtitleRender.reset(),this.subtitleRender.start())",
	},
	{
		what: "MP4 DVD subtitles",
		marker: "read stsd error, size: ",
		from: 'A===(0,i.A)("c608")&&(a.codecpar.codecId=94218),',
		to: () =>
			'A===(0,i.A)("c608")?a.codecpar.codecId=94218:A===(0,i.A)("mp4s")&&await(async()=>{for(;Number(b-e.getPos())>=8;){const t=await e.readUint32(),r=await e.readUint32();t>8&&r===(0,i.A)("esds")?await(0,l.A)(e,a,{type:r,size:t-8},U):await e.skip(Math.max(0,Math.min(t-8,Number(b-e.getPos()))))}})(),',
	},
	{
		what: "MP4 object type table",
		marker: "103:86018,104:86018",
		from: "64:86018,102:86018,",
		to: () => "224:94208,165:86019,166:86056,169:86020,96:2,97:2,98:2,99:2,100:2,101:2,106:2,108:7,64:86018,102:86018,",
	},
	// QuickTime sound. libmedia knows PCM only by MP4's `pcmC` box.
	{
		what: "MOV sample entry",
		marker: "stsd entry invalid box size 0, skip",
		from: "y.format=A,",
		to: () => "y.format=A,147===a.codecpar.codecId&&(a.codecpar.codecTag=((255&A)<<24|(A>>>8&255)<<16|(A>>>16&255)<<8|A>>>24)>>>0),",
	},
	// A list of boxes can end with four zero bytes: too short for a box.
	{
		what: "MOV sample entry boxes",
		marker: "stsd entry invalid box size 0, skip",
		from: /;e\.getPos\(\)<b;\)\{/g,
		to: (loop) => `${loop}if(b-e.getPos()<BigInt(8)){await e.skip(Number(b-e.getPos()));break}`,
	},
	{
		what: "MOV boxes",
		marker: "the file format is not mp4",
		from: /for\(;e\.getPos\(\)<o;\)(?=\{const o=await e\.readUint32\(\),c=await e\.readUint32\(\);if\(o<8\))/,
		to: () => "for(;e.getPos()<o&&(o-e.getPos()>=BigInt(8)||(await e.skip(Number(o-e.getPos())),!1));)",
	},
	{
		what: "MOV sound rate",
		marker: "stsd entry invalid box size 0, skip",
		from: "a.codecpar.sampleRate=Number(await e.readUint64())",
		to: () => "a.codecpar.sampleRate=Math.round(new Float64Array(new BigUint64Array([await e.readUint64()]).buffer)[0])",
	},
	{
		what: "MOV first box",
		marker: "the file format is not mp4",
		from: ":(!t||c<t)&&await e.ioReader.skip(c-8);",
		to: () => ":await e.ioReader.seek(e.ioReader.getPos()-BigInt(8));",
	},
	{
		what: "MOV key frames",
		marker: "multiple edit list entries, a/v desync might occur",
		from: "(u&&u.has(y+1)||",
		to: () => "(!u||u.has(y+1)||",
	},
	{
		what: "MOV sound flags",
		marker: "stsd entry invalid box size 0, skip",
		from: "a.codecpar.bitsPerCodedSample=await e.readUint32(),await e.skip(4),",
		to: () => "a.codecpar.bitsPerCodedSample=await e.readUint32(),y.lpcmFlags=await e.readUint32(),",
	},
	{
		what: "MOV sound boxes",
		marker: "stsd entry invalid box size 0, skip",
		from: "U.parsers&&U.parsers[r]?await U.parsers[r](e,null,",
		to: () => `0x656e6461===r||0x616c6163===r?await(${readMovSoundBox})(e,a,r,t-8):U.parsers&&U.parsers[r]?await U.parsers[r](e,null,`,
	},
	{
		what: "MOV sound entry",
		marker: "stsd entry invalid box size 0, skip",
		from: /("stsd audio invalid box size 0, skip",\w+,\d+\),await e\.skip\(Number\(b-e\.getPos\(\)\)\)\)\})\}else 3===/,
		to: (_, loop) => `${loop}(${movPcmFormat})(a.codecpar,y)}else 3===`,
	},
	{
		what: "MOV `wave` box",
		marker: "wave invalid box size 0, skip",
		from: ":await e.skip(Math.min(t-8,Number(d-e.getPos()))):(r.R8(",
		to: () => `:0x656e6461===c||0x616c6163===c?await(${readMovSoundBox})(e,a,c,t-8):await e.skip(Math.min(t-8,Number(d-e.getPos()))):(r.R8(`,
	},
	{
		what: "MOV decoder data",
		marker: "the file format is not mp4",
		from: "if(!this.context.fragment&&this.context.foundMdat&&await e.ioReader.seek(f),",
		to: () =>
			"if(e.streams.forEach((e=>{const a=e.privData?.alac;if(!a||e.codecpar.extradata)return;const t=(0,h.sY)(a.length+64);(0,m.lW)(t,a.length,a),(0,m.sO)(t+a.length,0,64),e.codecpar.extradata=t,e.codecpar.extradataSize=a.length})),!this.context.fragment&&this.context.foundMdat&&await e.ioReader.seek(f),",
	},
	// PCM has a sample every few bytes: one entry for all of them, and an index of short packets.
	{
		what: "MOV sample sizes",
		marker: "read stsz error, size: ",
		from: "for(let a=0;a<f;a++)0===d?c.push(await e.readUint32()):c[a]=d",
		to: () => "if(0!==d)c.push(d),c.constant=!0;else for(let a=0;a<f;a++)c.push(await e.readUint32())",
	},
	{
		what: "MOV sample index",
		marker: "multiple edit list entries, a/v desync might occur",
		from: /o\.isPcm\)\{const e=\{dts:b,.*?x\.push\(e\)\}else for\(/,
		to: () => `o.isPcm)b=(${indexPcmChunk})(x,{pos:I,dts:b,samples:A,bytes:o.pcmBytes||d[0],delta:g[0]});else for(`,
	},
	{ what: "MOV sample index", marker: "multiple edit list entries, a/v desync might occur", from: "size:d[y],", to: () => "size:d.constant?d[0]:d[y]," },
	{
		what: "RIFF video codec table",
		marker: '("RV40")]:69,',
		from: /\[\(0,(\w)\.A\)\("RV40"\)\]:69,/,
		to: (_, tag) =>
			Object.entries({ RV40: 69, RV30: 68, WMV3: 71, WVC1: 70, cvid: 43, FFV1: 33, FLV1: 21, VP60: 91, VP61: 91, VP62: 91, VP6F: 92, VP6A: 106 }).map(([fourcc, id]) => `[(0,${tag}.A)("${fourcc}")]:${id},`).join(""),
	},
	// Sorenson's H.263 has a decoder of its own; VP6 starts with a byte for the decoder.
	{ what: "FLV video codec table", marker: "9:12,2:4,", from: "9:12,2:4,3:86,", to: () => "9:12,2:21,3:86," },
	{
		what: "FLV VP6 packets",
		marker: "the file format is not flv",
		from: "}else await this.readAVPacketData(e,a,t,c);c=0}else i=!0}",
		to: () =>
			"}else c>1&&(92===a.codecpar.codecId||106===a.codecpar.codecId)&&(c--,a.codecpar.extradata?await e.ioReader.skip(1):await this.readCodecConfigurationRecord(e,a,t,1)),await this.readAVPacketData(e,a,t,c);c=0}else i=!0}",
	},
	{
		what: "MPEG-TS stream types",
		marker: "/mpegts/function/parsePMT.ts",
		from: "c.skip(m);",
		to: () => `const bluRay=(${isBluRay})(m>0?c.readBuffer(m):[]);`,
	},
	{
		what: "MPEG-TS stream types",
		marker: "/mpegts/function/parsePMT.ts",
		from: "if(g.pid2StreamType.set(t,e),a>0){",
		to: () => `const type=e;if(g.pid2StreamType.set(t,(${tsStreamType})(type,[],bluRay)),a>0){`,
	},
	{
		what: "MPEG-TS stream types",
		marker: "/mpegts/function/parsePMT.ts",
		from: "g.pid2ESDescriptor.set(t,e)}",
		to: () => `g.pid2ESDescriptor.set(t,e),g.pid2StreamType.set(t,(${tsStreamType})(type,e,bluRay))}`,
	},
	{ what: "MPEG-TS codec table", marker: "129:[1,86019]", from: "130:[1,86020]}", to: () => "130:[1,86020],131:[1,86060],4224:[1,65560],234:[0,70],144:[3,94214],4225:[3,94209]}" },
	{
		what: "MPEG-TS track setup",
		marker: "a.pmt.pid2StreamType.get(e);if(6===h)",
		from: "const h=a.pmt.pid2StreamType.get(e);if(6===h)",
		to: () =>
			`const{language:L,pages:q}=(${tsTrack})(a.pmt.pid2ESDescriptor.get(e));L&&(t.metadata.language=L),q&&(t.codecpar.extradata=(0,o.sY)(q.length+64),(0,p.lW)(t.codecpar.extradata,q.length,q),(0,p.sO)(t.codecpar.extradata+q.length,0,64),t.codecpar.extradataSize=q.length);const h=a.pmt.pid2StreamType.get(e);if(6===h)`,
	},
	{
		what: "MPEG-TS subtitle tracks",
		marker: "packages/avformat/src/formats/IMpegtsFormat.ts",
		from: "return this.context.hasPAT&&this.context.hasPMT?(",
		to: () =>
			`if(this.context.hasPMT)for(const t of(${tsSubtitlePids})(this.context.pmt))(0,g.A)(t,e.createStream(),this.context);return this.context.hasPAT&&this.context.hasPMT?(`,
	},
	{
		what: "MPEG-TS TrueHD packets",
		marker: "packages/avformat/src/formats/IMpegtsFormat.ts",
		from: "if(s)return s;if((0,f.A)(a),27===",
		to: () =>
			`if(s)return s;if((0,f.A)(a),86060===r.codecpar.codecId){const a=(${isAc3Core})(n.data)?[]:(${splitTrueHd})(i.trueHd??={},n);if(!a.length)return this.context.ioEnd?this.readAVPacket_(e,t):-1048575;for(const t of a.slice(1)){const a=(0,I._5)();this.handlePES(e,a,t,r),e.interval.packetBuffer.push(a)}n=a[0]}if(27===`,
	},
	{
		what: "MPEG-TS seek",
		marker: "packages/avformat/src/formats/IMpegtsFormat.ts",
		from: "t.pendingPES=null,t.filter&&",
		to: () => "t.pendingPES=null,t.trueHd=null,t.filter&&",
	},
	{
		what: "MPEG-TS codec headers",
		marker: "packages/avformat/src/formats/IMpegtsFormat.ts",
		from: "const e=this.context.pmt.pid2StreamType.get(s.pid);if(3===e||4===e){",
		to: () =>
			`const e=this.context.pmt.pid2StreamType.get(s.pid);if(70===r.codecpar.codecId){const e=(${vc1Headers})(a.payload);e&&(n.M[15](t+36,1|i.f[15](t+36)),r.codecpar.extradata||(r.codecpar.extradata=(0,x.sY)(e.bytes.length+64),(0,A.lW)(r.codecpar.extradata,e.bytes.length,e.bytes),(0,A.sO)(r.codecpar.extradata+e.bytes.length,0,64),r.codecpar.extradataSize=e.bytes.length,r.codecpar.width=e.width,r.codecpar.height=e.height))}else if(86060===r.codecpar.codecId||65560===r.codecpar.codecId)(${readSoundHeader})(r.codecpar,a.payload);else if(3===e||4===e){`,
	},
	// DVD PCM: every packet starts with the format, which the decoder reads; a packet joined to another loses its own.
	{ what: "MPEG-PS PCM tracks", marker: "the file format is not mpegps", from: "case 160:n=1,i=65537;break;", to: () => "" },
	{
		what: "MPEG-PS PCM tracks",
		marker: "the file format is not mpegps",
		from: "else if(s>=176&&s<=191)n=1,i=86060;",
		to: () => "else if(s>=160&&s<=175)n=1,i=65555;else if(s>=176&&s<=191)n=1,i=86060;",
	},
	// Six packets make one: they last 7 ms, and the player, which counts packets, ran out of sound after a seek.
	{
		what: "MPEG-PS PCM packets",
		marker: "the file format is not mpegps",
		from: "t>=128&&t<=207?this.context.pes.payload.subarray(4)",
		to: () =>
			"t>=160&&t<=175?(this.context.slices.get(t)?.buffers.length%6>0&&(this.context.pes.dts=this.context.pes.pts=k.Dh),this.context.pes.payload.subarray(this.context.pes.dts===k.Dh?7:4)):t>=128&&t<=207?this.context.pes.payload.subarray(4)",
	},
	{
		what: "MPEG-PS PCM headers",
		marker: "the file format is not mpegps",
		from: "}else if(2===s.codecpar.codecId)L.m(a)",
		to: () => `}else if(65555===s.codecpar.codecId)(${readSoundHeader})(s.codecpar,r);else if(2===s.codecpar.codecId)L.m(a)`,
	},
	{
		what: "MPEG-PS picture times",
		marker: "the file format is not mpegps",
		from: /const a=\(this\.context\.pes\.dts-r\.dts\)\/BigInt\(Math\.floor\(i\.length\)\),n=.{1,80};for\(let c=0;c<i\.length;c\+\+\)if\(r\.buffers\.length=0,r\.buffers\.push\(i\[c\]\),r\.dts\+=.{1,30},r\.pts\+=.{1,30},0===c\)/,
		to: () =>
			`const a=(${pictureTimes})(i,r,this.context.pes);for(let c=0;c<a.length;c++)if(r.buffers.length=0,r.buffers.push(a[c].data),r.dts=a[c].dts,r.pts=a[c].pts,0===c)`,
	},
	// A seek reads at several places before it settles: what it had half read at one is not the start of the next.
	{
		what: "MPEG-PS seek",
		marker: "the file format is not mpegps",
		from: "async syncPSPacket(e){",
		to: (start) =>
			`${start}this.context.slices.clear();this.context.paddingPES=null;for(const{privData:t}of e.streams)t.paddingPES=null,t.filter&&t.filter.reset();`,
	},
	{
		what: "MPEG-PS seek",
		marker: "the file format is not mpegps",
		from: "const t=e.privData;t.filter&&t.filter.reset()})),2&s",
		to: () => "const t=e.privData;t.paddingPES=null,t.filter&&t.filter.reset()})),this.context.paddingPES=null,2&s",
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
		from: /const (\w)=s\[t\]<<4\|s\[t\+1\]>>4&14;if\(4094!==\1\)\{/,
		to: (code) =>
			`if(t+4>s.length){this.cache=s.subarray(t),this.lastDts=a;break}${code.replace(/\)\{$/, `||!(${isMpegAudioHeader})(s,t)){`)}`,
	},
	{
		what: "MPEG audio filter",
		marker: "found syncWord not 0xFFE",
		from: "return this.lastDts=BigInt(0),0}receiveAVPacket",
		to: () => "return this.cache||(this.lastDts=BigInt(0)),0}receiveAVPacket",
	},
	{
		what: "MPEG audio filter",
		marker: "found syncWord not 0xFFE",
		from: /return \w\.z3\(`found syncWord not 0xFFE.{1,100}Mp32RawFilter\.ts",112\),\w\.LR/,
		to: () => "return this.lastDts=BigInt(0),0",
	},
	{
		what: "MPEG audio filter",
		marker: "found syncWord not 0xFFE",
		from: /if\(\w\.buffer=s\.subarray\(t,t\+(\w)\),/,
		to: (code, size) => `if(t+${size}+1<s.length&&4094!==(s[t+${size}]<<4|s[t+${size}+1]>>4&14)){t++;continue}${code}`,
	},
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
			if (!path.includes("@libmedia/avplayer/dist/esm/") || !SOURCE.test(posix.basename(path))) return;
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
