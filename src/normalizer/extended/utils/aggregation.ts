import type { AggregationLevel } from '@/normalizer/types';

function formatTick(tick: number): string {
	if (tick >= 1) return tick.toFixed(0);
	const decimals = Math.max(0, -Math.floor(Math.log10(tick)));
	return tick.toFixed(decimals);
}

/**
 * Compute aggregation levels matching Extended's UI.
 *
 * Extended uses: 1×, 5×, 10×, 100×, 1000× of the base tick.
 * Base tick = 10^(floor(log10(midPrice)) - 4), giving ~5 sig figs.
 *
 * Memoized: levels only change when the price crosses an order of magnitude.
 * Returning stable references is critical here — the orderbook hook depends on
 * the active level's identity, and on Extended every resubscribe opens a new
 * socket, so a fresh array per price tick causes constant reconnect churn.
 */
const FALLBACK_LEVELS: AggregationLevel[] = [
	{ label: '0.01', tickSize: 0.01, nSigFigs: null, mantissa: null },
];
let cachedBaseTick = 0;
let cachedLevels: AggregationLevel[] = [];

export function getAggregationLevels(midPrice: number): AggregationLevel[] {
	if (midPrice <= 0) return FALLBACK_LEVELS;

	const baseTick = 10 ** (Math.floor(Math.log10(midPrice)) - 4);
	if (baseTick === cachedBaseTick && cachedLevels.length > 0) {
		return cachedLevels;
	}
	cachedBaseTick = baseTick;

	const multipliers = [1, 5, 10, 100, 1000];

	cachedLevels = multipliers.map((mult) => {
		const tickSize = baseTick * mult;
		return {
			label: formatTick(tickSize),
			tickSize,
			nSigFigs: null,
			mantissa: null,
		};
	});
	return cachedLevels;
}
