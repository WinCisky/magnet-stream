// What check-dist.mjs checks of the built pages for casting (docs/operations.md
// › Chromecast), as pure functions so they can be tested (cast-pages.test.mjs).

/** The `src` of every <script> tag (double, single or no quotes). */
export function scriptSources(html) {
	const sources = [];
	for (const tag of html.matchAll(/<script\b[^>]*>/gi)) {
		const m = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag[0]);
		if (m) sources.push((m[1] ?? m[2] ?? m[3]).trim());
	}
	return sources;
}

/** A source on another host: an absolute URL or a protocol-relative `//host/…` one. */
export function isThirdParty(src) {
	return /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(src);
}

/** Problems of the Cast receiver page (dist/receiver/index.html). */
export function receiverProblems(html) {
	const problems = [];
	if (!/<video\b[^>]*\bdata-cast\b/i.test(html) || !/\bdata-status\b/.test(html)) problems.push("receiver/index.html lacks its <video data-cast> or status line");
	const sources = scriptSources(html);
	if (!sources.some((src) => src.startsWith("/_astro/"))) problems.push("receiver/index.html does not load its module from /_astro/");
	if (sources.some(isThirdParty)) problems.push("receiver/index.html has a static third-party script (CAF must be loaded by its module)");
	return problems;
}

/** Problems of the site's page (dist/index.html): no Cast script there, the sender SDK loads lazily. */
export function sitePageCastProblems(html) {
	const problems = [];
	if (/gstatic\.com/i.test(html)) problems.push("index.html references gstatic.com (the Cast SDK must load lazily)");
	if (scriptSources(html).some(isThirdParty)) problems.push("index.html has a static third-party script");
	return problems;
}
