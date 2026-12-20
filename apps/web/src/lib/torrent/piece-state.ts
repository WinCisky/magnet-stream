export const PieceState = {
	Pending: 0,
	NoSource: 1,
	Downloading: 2,
	Verifying: 3,
	Verified: 4,
	Failed: 5,
} as const;
export type PieceState = (typeof PieceState)[keyof typeof PieceState];
