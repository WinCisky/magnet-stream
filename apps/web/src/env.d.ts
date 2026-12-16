interface ImportMetaEnv {
	/** magnet-seeders base URL (defaults to production). */
	readonly PUBLIC_SEEDERS_URL?: string;
	/** Cloudflare tunnel gateway base URL (defaults to production). */
	readonly PUBLIC_WORKER_URL?: string;
	/** VPS tunnel gateway base URL (defaults to PUBLIC_SEEDERS_URL; `off`: none, no escalation). */
	readonly PUBLIC_VPS_GATEWAY_URL?: string;
	/** Primary tunnel gateway: `cloudflare` (default) or `vps`; the other is the fallback. */
	readonly PUBLIC_DEFAULT_GATEWAY?: string;
	/** Escalation to the VPS gateway after this many seconds of few peers or a rate under the bitrate (default 90). */
	readonly PUBLIC_ESCALATION_AFTER_SECONDS?: string;
	/** The page says the rate is under the bitrate after this many seconds (default 30). */
	readonly PUBLIC_SLOW_NOTICE_SECONDS?: string;
	/** "Few peers": fewer than this many delivering (default 2). */
	readonly PUBLIC_ESCALATION_MIN_PEERS?: string;
	readonly PUBLIC_ESCALATION_WITHDRAW_SECONDS?: string;
	/** Hard cap on one file-list lookup, seconds (default 120). */
	readonly PUBLIC_LOOKUP_CAP_SECONDS?: string;
	/** WebRTC peers' ICE servers: unset, one public STUN server; `none`; `off` (no WebRTC); or stun:/stuns: URLs, comma-separated. */
	readonly PUBLIC_WEBRTC_ICE_SERVERS?: string;
	/** The Cast App ID of our receiver (8 hex digits, not secret); unset or malformed: no Cast. */
	readonly PUBLIC_CAST_APP_ID?: string;
	/** Tests only (`e2e:cast`): `1` takes the Cast adapter from the page (cast/test-hook.ts). Never set for a deploy. */
	readonly PUBLIC_CAST_TEST_HOOK?: string;
}

/** When this build was made (set in astro.config.mjs); diagnostics report it. */
declare const __MW_BUILD__: string | undefined;

/** Vite bundles the session worker into a blob so COEP does not block the script. */
declare module "*?worker&inline" {
	const worker: new () => Worker;
	export default worker;
}
