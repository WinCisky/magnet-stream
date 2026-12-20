export interface HandshakeInfo {
	reserved: Uint8Array;
	peerId: Uint8Array;
}

export interface TransportHandlers {
	data(bytes: Uint8Array): void;
	close(error?: Error): void;
}

export interface Transport {
	readonly remote: HandshakeInfo;
	readonly local: { reserved: Uint8Array };
	readonly closed: boolean;
	send(bytes: Uint8Array): void;
	sendUrgent?(bytes: Uint8Array): void;
	sendLazy?(bytes: Uint8Array): void;
	close(): void;
	attach(handlers: TransportHandlers): void;
}

export abstract class BufferedTransport implements Transport {
	abstract readonly remote: HandshakeInfo;
	abstract readonly local: { reserved: Uint8Array };
	private handlers: TransportHandlers | undefined;
	private early: Uint8Array[] = [];
	private ended: { error?: Error } | undefined;
	private notified = false;

	get closed(): boolean {
		return this.ended !== undefined;
	}

	abstract send(bytes: Uint8Array): void;
	abstract close(): void;

	attach(handlers: TransportHandlers): void {
		if (this.handlers) throw new Error("transport already attached");
		this.handlers = handlers;
		const early = this.early;
		this.early = [];
		for (const chunk of early) handlers.data(chunk);
		this.notifyClose();
	}

	protected deliver(bytes: Uint8Array): void {
		if (this.ended) return;
		if (this.handlers) this.handlers.data(bytes);
		else this.early.push(bytes);
	}

	protected finish(error?: Error): void {
		if (this.ended) return;
		this.ended = { error };
		this.notifyClose();
	}

	private notifyClose(): void {
		if (!this.ended || !this.handlers || this.notified) return;
		this.notified = true;
		this.handlers.close(this.ended.error);
	}
}
