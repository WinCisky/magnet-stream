export interface Language {
	/** ISO 639-2, but PTB for the Portuguese of Brazil and LAT for the Spanish of Latin America, as releases say. */
	code: string;
	name: string;
	/** ISO 3166 code of the country whose flag stands for it. */
	flag: string;
}

/** What a release's title says about the file. Nothing is guessed: what it doesn't say is missing. */
export interface ReleaseInfo {
	/** Lines of the picture: 2160, 1080, … */
	resolution?: number;
	codec?: string;
	source?: string;
	/** Format and channels: "AAC 5.1". */
	audio?: string;
	hdr: string[];
	/** Of the sound: those named for subtitles are left out. */
	languages: Language[];
	/** The title says there are several languages, whether or not it names them. */
	multi: boolean;
}

const lang = (code: string, name: string, flag: string, words: string, capitals = ""): [Language, string[], string[]] => [{ code, name, flag }, words.split(" "), capitals ? capitals.split(" ") : []];

/** Language, the words for it, and those that count in capitals only because they are also words or names. */
const LANGUAGES: [Language, string[], string[]][] = [
	lang("ENG", "English", "US", "english eng"),
	lang("ITA", "Italian", "IT", "italian italiano ita"),
	lang("FRA", "French", "FR", "french français francais truefrench fre fra vff vf2 vfq vfi", "VF"),
	lang("GER", "German", "DE", "german deutsch ger deu"),
	lang("SPA", "Spanish", "ES", "spanish español espanol castellano spa esp"),
	lang("LAT", "Spanish (Latin America)", "MX", "latino", "LAT"),
	lang("POR", "Portuguese", "PT", "portuguese português portugues por"),
	lang("PTB", "Portuguese (Brazil)", "BR", "ptbr brazilian dublado"),
	lang("RUS", "Russian", "RU", "russian rus"),
	lang("UKR", "Ukrainian", "UA", "ukrainian ukr"),
	lang("POL", "Polish", "PL", "polish pldub lektor", "POL PL"),
	lang("CZE", "Czech", "CZ", "czech cze", "CZ"),
	lang("SLK", "Slovak", "SK", "slovak", "SLK"),
	lang("HUN", "Hungarian", "HU", "hungarian", "HUN"),
	lang("RUM", "Romanian", "RO", "romanian", "RUM RON"),
	lang("GRE", "Greek", "GR", "greek", "GRE"),
	lang("TUR", "Turkish", "TR", "turkish", "TUR"),
	lang("DUT", "Dutch", "NL", "dutch", "DUT NLD"),
	lang("SWE", "Swedish", "SE", "swedish", "SWE"),
	lang("NOR", "Norwegian", "NO", "norwegian", "NOR"),
	lang("DAN", "Danish", "DK", "danish", "DAN"),
	lang("FIN", "Finnish", "FI", "finnish", "FIN"),
	lang("BUL", "Bulgarian", "BG", "bulgarian", "BUL"),
	lang("SRP", "Serbian", "RS", "serbian", "SRP"),
	lang("HRV", "Croatian", "HR", "croatian", "HRV"),
	lang("HIN", "Hindi", "IN", "hindi hin"),
	lang("TAM", "Tamil", "IN", "tamil tam"),
	lang("TEL", "Telugu", "IN", "telugu tel"),
	lang("MAL", "Malayalam", "IN", "malayalam mal"),
	lang("KAN", "Kannada", "IN", "kannada kan"),
	lang("BEN", "Bengali", "IN", "bengali"),
	lang("MAR", "Marathi", "IN", "marathi"),
	lang("PAN", "Punjabi", "IN", "punjabi"),
	lang("JPN", "Japanese", "JP", "japanese jpn", "JAP"),
	lang("KOR", "Korean", "KR", "korean kor"),
	lang("CHI", "Chinese", "CN", "chinese mandarin", "CHI CHN"),
	lang("YUE", "Cantonese", "HK", "cantonese"),
	lang("THA", "Thai", "TH", "thai", "THA"),
	lang("VIE", "Vietnamese", "VN", "vietnamese", "VIE"),
	lang("IND", "Indonesian", "ID", "indonesian"),
	lang("ARA", "Arabic", "SA", "arabic", "ARA"),
	lang("HEB", "Hebrew", "IL", "hebrew", "HEB"),
	lang("PER", "Persian", "IR", "persian farsi"),
];

const WORDS = new Map(LANGUAGES.flatMap(([language, words]) => words.map((word) => [word, language])));
const CAPITALS = new Map(LANGUAGES.flatMap(([language, , capitals]) => capitals.map((word) => [word, language])));

/** The names by code, for the filter. */
export const LANGUAGE_NAMES: ReadonlyMap<string, string> = new Map(LANGUAGES.map(([{ code, name }]) => [code, name]));

// Every pattern below reads words separated by one space, with one at each end: "WEB-DL.DDP5.1.H.264" is " WEB DL DDP5 1 H 264 ".
type Rule = [label: string, sure: RegExp, afterName?: RegExp];

/** The worst first: a cinema recording often names what it was mixed with. `afterName` is also a word of names, so it counts after them only. */
const SOURCES: Rule[] = [
	["CAM", / (hd ?cam|cam ?rip|hd ?ts|hd ?tc|telesync|telecine|hqcam) /i, / (CAM|Cam|TS|TC) /],
	["Screener", / ((dvd|bd|web) ?scr|screener) /i, / SCR /i],
	["Remux", / (bd|uhd)?remux /i],
	["BluRay", / (blu ?ray|b[dr] ?rip|bd ?mux|bdr|bd ?(25|50)) /i],
	["WEB", / web ?(dl|rip|mux|dl ?rip|dl ?mux) /i, / WEB /i],
	["TV", / (hd ?tv ?(rip|mux)?|pdtv|dsr|sat ?rip|tv ?rip|dvb ?rip|dtt ?rip) /i],
	["HDRip", / (hd ?rip|micro ?hd) /i],
	["DVD", / dvd ?(rip|r|5|9|mux|full) /i, / DVD /i],
	["VHS", / vhs ?rip /i],
];

const CODECS: Rule[] = [
	["AV1", / av1 /i],
	["HEVC", / (hevc|[xh] ?265) /i],
	["H.264", / (avc|[xh] ?264) /i],
	["XviD", / xvid /i],
	["DivX", / divx /i],
	["VP9", / vp9 /i],
	["VC-1", / vc ?1 /i],
	["MPEG-2", / mpeg ?2 /i],
];

const AUDIO: Rule[] = [
	["Atmos", / (ddp?a?\d? ?\d? )?atmos /i],
	["TrueHD", / true ?hd(?= |\d)/i],
	["DTS:X", / dts ?x /i],
	["DTS-HD", / dts ?(hd|ma)(?= |\d)/i],
	["DTS", / dts(?= |\d)/i],
	["E-AC3", / (ddpa?|dd\+|e ?ac ?3)(?= |\d)/i],
	["AC3", / ac ?3(?= |\d)/i, / dd ?(?=[257] [01] )/i],
	["FLAC", / flac(?= |\d)/i],
	["AAC", / aac(?= |\d)/i],
	["Opus", / opus(?=\d)/i, / opus /i],
	["PCM", / l?pcm(?= |\d)/i],
	["MP3", / mp3 /i],
];

const EXPLICIT = / (4320|2160|1440|1080|720|576|540|480|360)[pi](?:\d\d|hd)? /i;
const SIZE = / (\d{3,4})x(\d{3,4}) /i;
const SEASON = / (s\d{1,2} ?(e\d{1,4})?(?: ?e?\d{1,4})?|\d{1,2}x\d{2,3}|season \d+|stagione \d+|temporada \d+|saison \d+|staffel \d+) /i;
const FILE_EXTENSION = /\.(mkv|mp4|m4v|avi|ts|m2ts|wmv|mov|webm|mpe?g|iso|torrent)$/i;

export function readTitle(title: string): ReleaseInfo {
	const text = title.replace(FILE_EXTENSION, "");
	const words = ` ${text.replace(/(?<!\bdd|hdr10)\+/gi, " ").match(/[\p{L}\p{M}\p{N}+]+/gu)?.join(" ") ?? ""} `;
	const after = tagsStart(words);
	const tags = words.slice(after.any);
	const label = (rules: Rule[]) => rules.find(([, sure, afterName]) => sure.test(words) || afterName?.test(tags))?.[0];
	const { languages, multi } = readLanguages(text, words, after);
	return {
		resolution: resolution(words, tags),
		codec: label(CODECS),
		source: label(SOURCES),
		audio: [label(AUDIO), channels(tags)].filter(Boolean).join(" ") || undefined,
		hdr: readHdr(words, tags),
		languages,
		multi,
	};
}

/**
 * Where the name ends and the tags begin, or a name would be read as tags: "The Italian Job", "Cam".
 * `any`: after the year, the season or the first sure tag. `sure`: where every word is a tag; the title of an
 * episode sits between its number and there.
 */
function tagsStart(words: string): { any: number; sure: number } {
	const at = (pattern: RegExp) => {
		const found = pattern.exec(words);
		return found ? found.index : words.length;
	};
	const quality = Math.min(at(EXPLICIT), at(SIZE), ...[...SOURCES, ...CODECS].map(([, sure]) => at(sure)));
	const season = at(SEASON);
	const year = yearAt(words);
	return { any: Math.min(quality, season, year), sure: season < words.length ? quality : Math.min(quality, year) };
}

/** The first year that isn't the name itself ("2012") or in the future ("Blade Runner 2049"). */
function yearAt(words: string): number {
	const latest = new Date().getFullYear() + 1;
	for (const found of words.matchAll(/ (19\d\d|20\d\d)(?= )/g)) if (found.index > 0 && Number(found[1]) <= latest) return found.index;
	return words.length;
}

function resolution(words: string, tags: string): number | undefined {
	const explicit = EXPLICIT.exec(words) ?? / (2160|1080|720) /.exec(tags.replace(/^ \S+/, ""));
	if (explicit) return Number(explicit[1]);
	const size = SIZE.exec(words);
	if (size) {
		const [width, height] = [Number(size[1]), Number(size[2])];
		// By the width first: a film wider than the screen has fewer lines than its name says.
		return width >= 3800 ? 2160 : width >= 2500 ? 1440 : width >= 1900 ? 1080 : width >= 1200 ? 720 : height >= 560 ? 576 : 480;
	}
	return / (4k|uhd|2160) /i.test(words) ? 2160 : / (fhd|full ?hd) /i.test(words) ? 1080 : undefined;
}

function channels(tags: string): string | undefined {
	const found = /(?: |ddp?a?|dd\+|ac3|aac|hd|ma|dts|flac|opus|pcm)([57]) (1)(?= |ch )/i.exec(tags) ?? /(?:ddp?|dd\+|ac ?3|aac|hd|ma|dts|flac|opus|pcm) ?(2) ([01]) /i.exec(tags);
	if (found) return `${found[1]}.${found[2]}`;
	const count = / ([268]) ?ch /i.exec(tags)?.[1];
	return count && { 2: "2.0", 6: "5.1", 8: "7.1" }[count];
}

function readHdr(words: string, tags: string): string[] {
	const hdr = / hdr10(\+|p| ?plus)(?= )/i.test(words) ? "HDR10+" : / hdr ?10 /i.test(words) ? "HDR10" : / hdr /i.test(words) ? "HDR" : / hlg /i.test(words) ? "HLG" : undefined;
	const dolby = / (dolby ?vision|dovi) /i.test(words) || / DV /.test(tags);
	return [...(dolby ? ["DV"] : []), ...(hdr ? [hdr] : [])];
}

const SUBTITLES = /^(\p{L}{0,6}sub(s|bed|titles?|titled)?|sottotitoli|legendado|srt|vostfr|vost)$/iu;
/** Among the languages of subtitles: "sub NUita.eng", "sub forced ita". */
const SUBTITLE_KIND = /^(nu|forced|full|sdh|cc)(ita|eng)?$/i;

function readLanguages(text: string, words: string, after: { any: number; sure: number }): { languages: Language[]; multi: boolean } {
	const found = new Set<Language>();
	let multi = false;
	const languageOf = (word: string | undefined, capitalsOnly = false) => {
		if (!word) return undefined;
		// The title of an episode is written "Italian"; a tag there is "ITA" or "iTALiAN".
		if (capitalsOnly && /^\p{Lu}?[\p{Ll}\p{M}]+$/u.test(word)) return undefined;
		return CAPITALS.get(word) ?? WORDS.get(word.toLowerCase());
	};
	const read = (tags: string[], capitalsOnly: boolean) => {
		let last: Language | undefined;
		for (let i = 0; i < tags.length; i++) {
			const before = last;
			last = undefined;
			if (/^pt$/i.test(tags[i]) && /^br$/i.test(tags[i + 1] ?? "")) tags.splice(i, 2, "PTBR");
			if (SUBTITLES.test(tags[i])) {
				// "SUB ITA ENG": what follows is of the subtitles. "ITA ENG SUBS": only the one before is.
				const start = i;
				while (languageOf(tags[i + 1]) || SUBTITLE_KIND.test(tags[i + 1] ?? "")) i++;
				if (i === start && before) found.delete(before);
				continue;
			}
			const language = languageOf(tags[i], capitalsOnly);
			if (language && !found.has(language)) found.add((last = language));
			else if (/^(multi\d?|multiple|multilang(uage)?|dual)$/i.test(tags[i]) && !SUBTITLES.test(tags[i + 1] ?? "")) multi = true;
		}
	};
	const split = (part: string) => part.split(" ").filter(Boolean);
	// Before the tags only a bracket with nothing else in it counts: "[ITA] Film (2021)".
	for (const [, inside] of text.matchAll(/[[(]([^\][()]{2,40})[\])]/g)) {
		const tags = inside.match(/[\p{L}\p{M}]+/gu) ?? [];
		if (tags.length > 0 && tags.every((tag) => languageOf(tag))) read(tags, false);
	}
	if (after.any < after.sure) read(split(words.slice(after.any, after.sure)), true);
	read(split(words.slice(after.sure)), false);
	return { languages: [...found], multi };
}
