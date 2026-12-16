import { useCallback } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { activeTokenAtom } from '@/atoms/active-token';
import { activeNormalizerAtom } from '@/atoms/dex';
import { assetMetaAtom } from '@/atoms/asset-meta';
import { pricesAtom } from '@/atoms/prices';
import { allAssetCtxsAtom } from '@/atoms/all-asset-ctxs';

/**
 * Chart can init once asset meta is loaded and *some* price source exists.
 * REST asset ctxs (mark prices) land before the WS connects, so don't block
 * on the WS prices stream — HL's allMids sends no snapshot on subscribe and
 * its first message can take ~10s.
 *
 * Derived boolean atom: only re-renders when readiness flips, not per tick.
 */
const chartReadyAtom = atom(
	(get) =>
		get(assetMetaAtom).size > 0 &&
		(get(allAssetCtxsAtom).size > 0 ||
			Object.keys(get(pricesAtom)).length > 0),
);

export function useChartData() {
	const token = useAtomValue(activeTokenAtom);
	const normalizer = useAtomValue(activeNormalizerAtom);
	const assetMetaReady = useAtomValue(chartReadyAtom);
	const store = useStore();

	// Stable reference — store.get always reads latest values
	// Falls back to allAssetCtxs mark price when WS price not yet available
	const getPrice = useCallback(
		(coin: string) => {
			const currentPrices = store.get(pricesAtom);
			const wsPrice = parseFloat(currentPrices[coin] ?? '0');
			if (wsPrice > 0) return wsPrice;

			const ctx = store.get(allAssetCtxsAtom).get(coin);
			return ctx ? parseFloat(ctx.markPrice) : 0;
		},
		// biome-ignore lint: store is stable across renders, empty deps intentional
		[],
	);

	return {
		token,
		normalizer,
		assetMetaReady,
		getPrice,
	};
}
