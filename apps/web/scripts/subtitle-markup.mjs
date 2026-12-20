export function htmlToAss(text) {
	return (
		text
			.replace(/<\s*(\/?)\s*([ibus])(?:[\s.][^>]*)?>/gi, (_, close, tag) => `{\\${tag.toLowerCase()}${close ? 0 : 1}}`)
			.replace(/<\s*br\s*\/?\s*>/gi, "\n")
			.replace(/<\s*\/?\s*[a-z][^>]*>/gi, "")
			.replace(/&nbsp;/gi, "\\h")
			.replace(/&lrm;|&rlm;/gi, "")
			.replace(/&lt;/gi, "<")
			.replace(/&gt;/gi, ">")
			.replace(/&quot;/gi, '"')
			.replace(/&#39;|&apos;/gi, "'")
			.replace(/&amp;/gi, "&")
			.replace(/\r?\n/g, "\\N")
	);
}
