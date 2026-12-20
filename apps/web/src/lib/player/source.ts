export interface ByteSource {
	size(signal?: AbortSignal): Promise<number>;
	read(offset: number, into: Uint8Array, signal?: AbortSignal): Promise<number>;
	available?(offset: number, limit?: number): number;
}

export interface SubtitleSource {
	name: string;
	label: string;
	language: string | null;
	load(signal: AbortSignal): Promise<Uint8Array>;
}
