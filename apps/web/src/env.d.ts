interface ImportMetaEnv {
	readonly PUBLIC_SEEDERS_URL?: string;
	readonly PUBLIC_WORKER_URL?: string;
	readonly PUBLIC_VPS_GATEWAY_URL?: string;
	readonly PUBLIC_DEFAULT_GATEWAY?: string;
	readonly PUBLIC_ESCALATION_AFTER_SECONDS?: string;
	readonly PUBLIC_SLOW_NOTICE_SECONDS?: string;
	readonly PUBLIC_ESCALATION_MIN_PEERS?: string;
	readonly PUBLIC_ESCALATION_WITHDRAW_SECONDS?: string;
	readonly PUBLIC_LOOKUP_CAP_SECONDS?: string;
	readonly PUBLIC_WEBRTC_ICE_SERVERS?: string;
	readonly PUBLIC_CAST_APP_ID?: string;
	readonly PUBLIC_CAST_TEST_HOOK?: string;
}

declare const __MW_BUILD__: string | undefined;

declare module "*?worker&inline" {
	const worker: new () => Worker;
	export default worker;
}
