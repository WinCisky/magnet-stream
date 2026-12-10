// The remote WebTorrent peer of the WebRTC e2e (tools/e2e/src/webrtc-session.ts),
// loaded into a second page of the browser: a seed's signalling on a
// WebSocket tracker. It announces (no offers of its own), answers each offer
// the tracker relays with an RTCPeerConnection (no ICE server: host
// candidates), and pipes each data channel to a WebSocket of the test
// bridge, behind which a fake seed speaks the peer-wire protocol.

/**
 * @param {{ tracker: string; bridge: string; infoHash: string }} args
 *   infoHash: the 20 bytes as a binary string (one char per byte).
 * @returns {Promise<void>} once the announce is sent
 */
window.remoteSeed = function remoteSeed(args) {
	const peerId = "-WW0100-" + Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
	const ws = new WebSocket(args.tracker);

	/** @param {RTCDataChannel} channel */
	const pipe = (channel) => {
		channel.binaryType = "arraybuffer";
		const up = new WebSocket(args.bridge);
		up.binaryType = "arraybuffer";
		/** @type {ArrayBuffer[]} */
		const early = [];
		up.onopen = () => early.splice(0).forEach((b) => up.send(b));
		channel.onmessage = (e) => (up.readyState === WebSocket.OPEN ? up.send(e.data) : early.push(e.data));
		/** @type {Uint8Array[]} */
		const queue = [];
		const flush = () => {
			while (queue.length > 0 && channel.readyState === "open" && channel.bufferedAmount < 1024 * 1024) channel.send(queue.shift());
		};
		channel.bufferedAmountLowThreshold = 256 * 1024;
		channel.onbufferedamountlow = flush;
		channel.onopen = flush;
		up.onmessage = (e) => {
			const bytes = new Uint8Array(e.data);
			for (let at = 0; at < bytes.length; at += 16 * 1024) queue.push(bytes.subarray(at, at + 16 * 1024));
			flush();
		};
		channel.onclose = () => up.close();
		up.onclose = () => channel.close();
	};

	ws.onmessage = async (event) => {
		const m = JSON.parse(String(event.data));
		if (!m.offer || !m.offer_id || !m.peer_id) return;
		const pc = new RTCPeerConnection({ iceServers: [] });
		pc.ondatachannel = (e) => pipe(e.channel);
		await pc.setRemoteDescription(m.offer);
		await pc.setLocalDescription(await pc.createAnswer());
		if (pc.iceGatheringState !== "complete") {
			await new Promise((resolve) => {
				pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && resolve(undefined);
				setTimeout(resolve, 5_000);
			});
		}
		ws.send(
			JSON.stringify({
				action: "announce",
				info_hash: args.infoHash,
				peer_id: peerId,
				to_peer_id: m.peer_id,
				offer_id: m.offer_id,
				answer: { type: "answer", sdp: pc.localDescription.sdp },
			}),
		);
	};

	return new Promise((resolve, reject) => {
		ws.onerror = () => reject(new Error("tracker unreachable"));
		ws.onopen = () => {
			ws.send(JSON.stringify({ action: "announce", info_hash: args.infoHash, peer_id: peerId, numwant: 0, offers: [], left: 0, uploaded: 0, downloaded: 0, event: "started" }));
			resolve();
		};
	});
};
