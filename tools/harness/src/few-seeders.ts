import { assertLoopbackUrl, freePort, startVpsGateway, startWranglerDev, type VpsGateway, type WranglerDev } from "./index.ts";
import { startFakeTracker, type FakeTracker } from "./tracker.ts";

export interface FewSeedersStackOptions {
	origin?: string;
	trackerInterval?: number;
	vpsVars?: Record<string, string>;
}

export interface FewSeedersStack {
	primary: WranglerDev;
	vps: VpsGateway;
	tracker: FakeTracker;
	inboundPort: number;
	vpsAnnounces(infoHashHex?: string): FakeTracker["announces"];
	close(): Promise<void>;
}

export async function startFewSeedersStack(opts: FewSeedersStackOptions = {}): Promise<FewSeedersStack> {
	const common: Record<string, string> = { ALLOW_PRIVATE_PEERS: "1", ...(opts.origin ? { ALLOWED_ORIGINS: opts.origin } : {}) };
	const closers: (() => Promise<void>)[] = [];
	const close = async () => {
		for (const c of closers.reverse()) await c().catch(() => {});
	};
	try {
		const tracker = await startFakeTracker({ interval: opts.trackerInterval });
		assertLoopbackUrl(tracker.url);
		closers.push(() => tracker.close());
		const inboundPort = await freePort();
		const vps = await startVpsGateway({ vars: { ...common, TUNNEL_INBOUND_ADDR: `127.0.0.1:${inboundPort}`, ...opts.vpsVars } });
		closers.push(() => vps.stop());
		const primary = await startWranglerDev({ vars: common });
		closers.push(() => primary.stop());
		return {
			primary,
			vps,
			tracker,
			inboundPort,
			vpsAnnounces: (ih) => tracker.announces.filter((a) => a.port === inboundPort && (ih === undefined || a.infoHash === ih)),
			close,
		};
	} catch (e) {
		await close();
		throw e;
	}
}
