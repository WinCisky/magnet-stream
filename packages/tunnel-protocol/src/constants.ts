export const PROTOCOL_VERSION = 1;
export const SUBPROTOCOL = `magnet-tunnel.v${PROTOCOL_VERSION}`;

export const HEADER_LENGTH = 7;

export const FrameType = {
	OPEN: 0x01,
	OPENED: 0x02,
	FAILED: 0x03,
	DATA: 0x04,
	CLOSE: 0x05,
	ACCEPT: 0x06,
	PING: 0x07,
	ANNOUNCE: 0x08,
	ANNOUNCED: 0x09,
	WITHDRAW: 0x0a,
} as const;
export type FrameTypeCode = (typeof FrameType)[keyof typeof FrameType];

export const SESSION_CONN = 0;
export const CLIENT_CONN_MIN = 0x0001;
export const CLIENT_CONN_MAX = 0x7fff;
export const GATEWAY_CONN_MIN = 0x8000;
export const GATEWAY_CONN_MAX = 0xffff;

export const MAX_CONNECTIONS_PER_SOCKET = 6;

export const FailReason = {
	REFUSED: 1,
	TIMEOUT: 2,
	NOT_BITTORRENT: 3,
	INFOHASH_MISMATCH: 4,
	FORBIDDEN_ADDRESS: 5,
	TOO_MANY_CONNECTIONS: 6,
	CONN_IN_USE: 7,
	REMOTE_CLOSED: 8,
	INTERNAL_ERROR: 9,
	UNSUPPORTED_TRANSPORT: 10,
} as const;
export type FailReasonCode = (typeof FailReason)[keyof typeof FailReason];

export const Transport = {
	TCP: 0,
	UTP: 1,
} as const;
export type TransportCode = (typeof Transport)[keyof typeof Transport];

export const CloseReason = {
	NORMAL: 0,
	REMOTE_CLOSED: 1,
	REMOTE_ERROR: 2,
	PROTOCOL_ERROR: 3,
	SESSION_ENDING: 4,
	INTERNAL_ERROR: 5,
	IDLE: 6,
	SESSION_TIMEOUT: 7,
	WRITE_OVERFLOW: 8,
} as const;
export type CloseReasonCode = (typeof CloseReason)[keyof typeof CloseReason];

export const AnnounceStatus = {
	ACTIVE: 0,
	STOPPED: 1,
	UNSUPPORTED: 2,
	LIMIT_REACHED: 3,
	INTERNAL_ERROR: 4,
} as const;
export type AnnounceStatusCode = (typeof AnnounceStatus)[keyof typeof AnnounceStatus];

export const MAX_ANNOUNCE_TRACKERS = 16;
export const MAX_TRACKER_URL_LENGTH = 512;

export const INFO_HASH_LENGTH = 20;
export const PEER_ID_LENGTH = 20;
export const RESERVED_LENGTH = 8;
export const MAX_PING_PAYLOAD = 8;

export const DEFAULT_MAX_PAYLOAD = 1 << 20;
export const DEFAULT_MAX_FRAMES = 1024;
