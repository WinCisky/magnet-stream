import { describe, expect, it } from "vitest";
import { isThirdParty, receiverProblems, scriptSources, sitePageCastProblems } from "./cast-pages.mjs";

const RECEIVER = '<body><video data-cast class="x"></video><p data-status>Starting…</p><script type="module" src="/_astro/receiver.abc.js"></script></body>';

describe("cast page checks", () => {
	it("reads script sources in every quoting", () => {
		expect(scriptSources(`<script src="/a.js"></script><script src='/b.js'></script><script src=/c.js></script><script>inline()</script>`)).toEqual(["/a.js", "/b.js", "/c.js"]);
	});

	it("knows absolute and protocol-relative URLs are another host", () => {
		for (const src of ["https://www.gstatic.com/x.js", "http://evil/x.js", "//www.gstatic.com/x.js", "HTTPS://X/y"]) expect(isThirdParty(src), src).toBe(true);
		for (const src of ["/_astro/a.js", "_astro/a.js", "./a.js"]) expect(isThirdParty(src), src).toBe(false);
	});

	it("accepts the built receiver", () => {
		expect(receiverProblems(RECEIVER)).toEqual([]);
	});

	it("catches a static third-party script on the receiver, however it is written", () => {
		for (const tag of [
			'<script src="https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js"></script>',
			"<script src='https://www.gstatic.com/caf.js'></script>",
			'<script src="//www.gstatic.com/caf.js"></script>',
			"<script async src=//cdn.example/x.js></script>",
		]) {
			expect(receiverProblems(RECEIVER + tag), tag).toContain("receiver/index.html has a static third-party script (CAF must be loaded by its module)");
		}
	});

	it("catches a receiver without its video, status line or module", () => {
		expect(receiverProblems("<body><p data-status></p></body>")).toHaveLength(2);
	});

	it("catches the Cast SDK on the site's page", () => {
		expect(sitePageCastProblems('<script type="module" src="/_astro/index.js"></script>')).toEqual([]);
		expect(sitePageCastProblems("<script src='//www.gstatic.com/cv/js/sender/v1/cast_sender.js'></script>")).toHaveLength(2);
	});
});
