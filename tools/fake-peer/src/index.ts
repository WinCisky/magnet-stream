// @magnet-stream/fake-peer: deterministic test torrents and a scriptable
// BitTorrent peer (TCP, loopback by default), and a BEP 19 web seed (HTTP).
// Test tooling only.

export * from "./torrent.ts";
export * from "./peer.ts";
export * from "./webseed.ts";
export { bencode, bdecode, type BValue, type BDecoded } from "./bencode.ts";
