import { storedPieces } from "./library";
import type { PageSession } from "./page-session";

export interface PieceStore {
	readonly kind: "opfs" | "memory";
	list(): Promise<number[]>;
	put(piece: number, data: Uint8Array): Promise<void>;
	get(piece: number): Promise<Uint8Array | undefined>;
}

export class MemoryPieceStore implements PieceStore {
	readonly kind: "opfs" | "memory" = "memory";
	private readonly pieces = new Map<number, Uint8Array>();

	async list(): Promise<number[]> {
		return [...this.pieces.keys()];
	}

	async put(piece: number, data: Uint8Array): Promise<void> {
		this.pieces.set(piece, data);
	}

	async get(piece: number): Promise<Uint8Array | undefined> {
		return this.pieces.get(piece);
	}
}

export class SessionPieceStore implements PieceStore {
	readonly kind = "opfs";
	private readonly memory = new MemoryPieceStore();

	constructor(
		private readonly session: Pick<PageSession, "readPiece">,
		private readonly infoHash: string,
	) {}

	async list(): Promise<number[]> {
		const [saved, kept] = await Promise.all([storedPieces(this.infoHash), this.memory.list()]);
		return [...new Set([...saved, ...kept])];
	}

	put(piece: number, data: Uint8Array): Promise<void> {
		return this.memory.put(piece, data);
	}

	async get(piece: number): Promise<Uint8Array | undefined> {
		return (await this.memory.get(piece)) ?? this.session.readPiece(piece);
	}
}

export function readableWhileStoring(store: PieceStore): PieceStore {
	const storing = new Map<number, Uint8Array>();
	return {
		kind: store.kind,
		list: () => store.list(),
		get: async (piece) => storing.get(piece) ?? store.get(piece),
		put: async (piece, data) => {
			storing.set(piece, data);
			try {
				await store.put(piece, data);
			} finally {
				if (storing.get(piece) === data) storing.delete(piece);
			}
		},
	};
}
