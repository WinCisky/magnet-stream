/** The part `k/n` of a list. Every n-th item: neighbours take about the same time, so the parts do too. */
export function takeShard<T>(items: readonly T[], shard: string): T[] {
	const [, k, n] = /^([1-9]\d?)\/([1-9]\d?)$/.exec(shard)?.map(Number) ?? [];
	if (!k || !n || k > n) throw new Error(`--shard takes k/n with k from 1 to n, not ${shard}`);
	return items.filter((_, i) => i % n === k - 1);
}
