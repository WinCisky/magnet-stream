declare class URL {
	constructor(url: string, base?: string);
	readonly href: string;
	readonly protocol: string;
	readonly host: string;
	readonly hostname: string;
	readonly username: string;
	readonly password: string;
	hash: string;
}

declare class URLSearchParams {
	constructor(init?: string);
	get(name: string): string | null;
	getAll(name: string): string[];
}
