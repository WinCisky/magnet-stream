import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakePeer, type FakePeer, type FakeTorrent, type PeerBehaviour } from "@magnet-stream/fake-peer";

export function freePort(host = "127.0.0.1"): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.once("error", reject);
		server.listen(0, host, () => {
			const { port } = server.address() as net.AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

export async function reservePorts(n: number, host = "127.0.0.1"): Promise<number[]> {
	const ports = new Set<number>();
	while (ports.size < n) ports.add(await freePort(host));
	return [...ports];
}

export async function closedPort(host = "127.0.0.1"): Promise<number> {
	return freePort(host);
}

export interface Swarm {
	peers: FakePeer[];
	close(): Promise<void>;
}

export async function startSwarm(torrent: FakeTorrent, behaviours: PeerBehaviour[]): Promise<Swarm> {
	const peers: FakePeer[] = [];
	try {
		for (const b of behaviours) peers.push(await startFakePeer({ torrent, ...b }));
	} catch (e) {
		await Promise.all(peers.map((p) => p.close()));
		throw e;
	}
	return { peers, close: async () => void (await Promise.all(peers.map((p) => p.close()))) };
}

export interface WranglerDev {
	url: string;
	port: number;
	output(): string;
	stop(): Promise<void>;
}

export interface WranglerDevOptions {
	cwd?: string;
	port?: number;
	vars?: Record<string, string>;
	healthPath?: string;
	timeoutMs?: number;
}

export const GATEWAY_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../apps/gateway");

export async function startWranglerDev(opts: WranglerDevOptions = {}): Promise<WranglerDev> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await startWranglerDevOnce(opts);
		} catch (e) {
			const taken = e instanceof Error && /address already in use/i.test(e.message);
			if (!taken || opts.port !== undefined || attempt >= 3) throw e;
		}
	}
}

async function startWranglerDevOnce(opts: WranglerDevOptions): Promise<WranglerDev> {
	const port = opts.port ?? (await freePort());
	const state = mkdtempSync(join(tmpdir(), "wrangler-dev-"));
	const args = ["wrangler", "dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort()), "--persist-to", state];
	for (const [k, v] of Object.entries(opts.vars ?? {})) args.push("--var", `${k}:${v}`);
	let log = "";
	const child: ChildProcess = spawn("npx", args, {
		cwd: opts.cwd ?? GATEWAY_DIR,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" },
	});
	const killOnExit = () => {
		try {
			if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
		} catch {}
	};
	process.once("exit", killOnExit);
	child.stdout?.on("data", (d) => (log += d));
	child.stderr?.on("data", (d) => (log += d));
	const url = `http://127.0.0.1:${port}`;
	const stop = async () => {
		const cleanup = () => {
			process.off("exit", killOnExit);
			rmSync(state, { recursive: true, force: true });
		};
		if (child.exitCode !== null || child.pid === undefined) return cleanup();
		const exited = new Promise<void>((r) => child.once("exit", () => r()));
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {}
		await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {}
		cleanup();
	};
	const until = Date.now() + (opts.timeoutMs ?? 90_000);
	while (Date.now() < until) {
		if (child.exitCode !== null) {
			await stop();
			throw new Error(`wrangler dev exited (${child.exitCode}):\n${log}`);
		}
		try {
			if ((await fetch(`${url}${opts.healthPath ?? "/health"}`)).ok) return { url, port, output: () => log, stop };
		} catch {}
		await new Promise((r) => setTimeout(r, 300));
	}
	await stop();
	throw new Error(`wrangler dev did not come up:\n${log}`);
}

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

let vpsBinary: string | undefined;

function vpsGatewayBinary(): string {
	if (process.env.VPS_GATEWAY_BIN) return process.env.VPS_GATEWAY_BIN;
	if (vpsBinary) return vpsBinary;
	const build = spawnSync("cargo", ["build", "--quiet", "-p", "magnet-seeders"], { cwd: REPO_ROOT, stdio: "inherit" });
	if (build.status !== 0) throw new Error(`cargo build failed (${build.status ?? build.signal})`);
	vpsBinary = join(REPO_ROOT, "target", "debug", "magnet-seeders");
	return vpsBinary;
}

export interface VpsGatewayOptions {
	port?: number;
	vars?: Record<string, string>;
	timeoutMs?: number;
}

export const HERMETIC_VPS_VARS: Readonly<Record<string, string>> = {
	DHT_PORT: "0",
	DHT_BOOTSTRAP: "none",
	TUNNEL_ANNOUNCE_DHT: "0",
	DEFAULT_TRACKERS: "",
};

export function isLoopbackHost(host: string): boolean {
	const h = host.replace(/^\[|\]$/g, "").toLowerCase();
	return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function assertLoopbackUrl(url: string): void {
	let host: string;
	try {
		host = new URL(url).hostname;
	} catch {
		throw new Error(`not a URL: ${url}`);
	}
	if (!isLoopbackHost(host)) throw new Error(`the test harness reaches loopback only, not ${host}`);
}

function checkHermetic(env: Record<string, string | undefined>): void {
	if (env.DHT_BOOTSTRAP?.trim().toLowerCase() !== "none") {
		for (const node of (env.DHT_BOOTSTRAP ?? "").split(",").map((n) => n.trim())) {
			const host = node.slice(0, node.lastIndexOf(":"));
			if (!node || !isLoopbackHost(host)) throw new Error(`DHT_BOOTSTRAP must be "none" or loopback nodes in tests, got ${JSON.stringify(env.DHT_BOOTSTRAP)}`);
		}
	}
	for (const tracker of (env.DEFAULT_TRACKERS ?? "").split(",").map((t) => t.trim())) if (tracker) assertLoopbackUrl(tracker);
}

export interface VpsGateway extends WranglerDev {
	crash(): Promise<void>;
	restart(): Promise<void>;
}

export async function startVpsGateway(opts: VpsGatewayOptions = {}): Promise<VpsGateway> {
	const port = opts.port ?? (await freePort());
	let log = "";
	const env: Record<string, string | undefined> = {
		PATH: process.env.PATH,
		RUST_LOG: "info",
		NO_COLOR: "1",
		BIND_ADDR: `127.0.0.1:${port}`,
		TUNNEL_ANNOUNCES_PER_IP: "64",
		TUNNEL_ANNOUNCE_ROUNDS_PER_IP_PER_MINUTE: "120",
		...HERMETIC_VPS_VARS,
		...opts.vars,
	};
	checkHermetic(env);
	const bin = vpsGatewayBinary();
	const url = `http://127.0.0.1:${port}`;
	let child: ChildProcess | undefined;
	const killOnExit = () => {
		try {
			child?.kill("SIGKILL");
		} catch {}
	};
	const running = () => child !== undefined && child.exitCode === null && child.signalCode === null;
	const exited = (c: ChildProcess) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", () => r())));
	const stop = async () => {
		process.off("exit", killOnExit);
		const c = child;
		if (!c || !running()) return;
		c.kill("SIGTERM");
		await Promise.race([exited(c), new Promise((r) => setTimeout(r, 5_000))]);
		if (c.exitCode === null && c.signalCode === null) {
			c.kill("SIGKILL");
			await exited(c);
		}
	};
	const crash = async () => {
		process.off("exit", killOnExit);
		const c = child;
		if (!c || !running()) return;
		c.kill("SIGKILL");
		await exited(c);
	};
	const launch = async () => {
		if (running()) throw new Error("the VPS gateway is running");
		const c = spawn(bin, [], { stdio: ["ignore", "pipe", "pipe"], env: env as NodeJS.ProcessEnv });
		child = c;
		process.once("exit", killOnExit);
		c.stdout?.on("data", (d) => (log += d));
		c.stderr?.on("data", (d) => (log += d));
		const until = Date.now() + (opts.timeoutMs ?? 60_000);
		while (Date.now() < until) {
			if (c.exitCode !== null) {
				await stop();
				throw new Error(`VPS gateway exited (${c.exitCode}):\n${log}`);
			}
			try {
				if ((await fetch(`${url}/health`)).ok) return;
			} catch {}
			await new Promise((r) => setTimeout(r, 200));
		}
		await stop();
		throw new Error(`VPS gateway did not come up:\n${log}`);
	};
	await launch();
	return { url, port, output: () => log, stop, crash, restart: launch };
}

export type GatewayKind = "cloudflare" | "vps";

export function gatewayKind(): GatewayKind {
	const kind = process.env.E2E_GATEWAY ?? "cloudflare";
	if (kind !== "cloudflare" && kind !== "vps") throw new Error(`E2E_GATEWAY must be cloudflare or vps, not ${kind}`);
	return kind;
}

export function startGateway(opts: { vars?: Record<string, string> } = {}): Promise<WranglerDev> {
	return gatewayKind() === "vps" ? startVpsGateway(opts) : startWranglerDev(opts);
}

export { startPeersStub, type PeersStub, type StubLine, type StubLines } from "./peers-stub.ts";
export { startFakeTracker, type FakeTracker, type FakeTrackerOptions, type TrackerAnnounce } from "./tracker.ts";
export { startFewSeedersStack, type FewSeedersStack, type FewSeedersStackOptions } from "./few-seeders.ts";
export { startWsServer, type WsConnection, type WsServer, type WsServerOptions } from "./ws-server.ts";
export { startFakeWsTracker, startWsTcpBridge, type FakeWsTracker, type FakeWsTrackerOptions, type WsTcpBridge, type WsTrackerAnnounce } from "./ws-tracker.ts";
export { FAKE_RESULTS, startFakePlugin, type FakePlugin, type FakePluginOptions, type PluginFault, type PluginRequest, type PluginRoute } from "./search-plugin.ts";
