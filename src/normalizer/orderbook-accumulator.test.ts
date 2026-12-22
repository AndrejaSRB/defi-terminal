import { describe, expect, it } from 'vitest';
import { type AccLevel, OrderBookAccumulator } from './orderbook-accumulator';
import type { OrderBook } from './types';

// Minimal wire format standing in for a DEX's snapshot/delta messages.
// Real normalizers translate their own format into applySnapshot/applyDelta.
type WireLevel = [price: string, size: number];
interface WireMessage {
	type: 'snapshot' | 'delta';
	bids: WireLevel[];
	asks: WireLevel[];
}

const toLevels = (levels: WireLevel[]): AccLevel[] =>
	levels.map(([price, size]) => ({ price, size }));

const feed = (raw: unknown, acc: OrderBookAccumulator) => {
	const msg = raw as WireMessage;
	if (msg.type === 'snapshot') {
		acc.applySnapshot(toLevels(msg.bids), toLevels(msg.asks));
	} else {
		acc.applyDelta(toLevels(msg.bids), toLevels(msg.asks));
	}
};

/** Mirrors how the orderbook hook processes a live WS message. */
const onWsMessage = (acc: OrderBookAccumulator, raw: WireMessage) => {
	if (acc.bufferIfNeeded(raw)) return;
	feed(raw, acc);
};

const restSnapshot = (
	bids: [number, number][],
	asks: [number, number][],
): OrderBook => ({
	bids: bids.map(([price, size]) => ({ price, size })),
	asks: asks.map(([price, size]) => ({ price, size })),
	timestamp: 0,
});

const sides = (acc: OrderBookAccumulator) => {
	const { bids, asks } = acc.getBook();
	return {
		bids: bids.map((level) => [level.price, level.size]),
		asks: asks.map((level) => [level.price, level.size]),
	};
};

describe('OrderBookAccumulator', () => {
	describe('snapshot + delta reconciliation', () => {
		it('buffers deltas that arrive before the REST snapshot, then replays them on top of it', () => {
			const acc = new OrderBookAccumulator();

			// WS is subscribed first, so deltas can arrive while REST is in flight
			onWsMessage(acc, { type: 'delta', bids: [['100', 5]], asks: [] });
			onWsMessage(acc, { type: 'delta', bids: [], asks: [['102', 0]] });

			// Nothing is applied until the snapshot seeds the book
			expect(acc.getBook().bids).toEqual([]);

			acc.seed(
				restSnapshot(
					[
						[100, 1],
						[99, 2],
					],
					[
						[101, 3],
						[102, 4],
					],
				),
				feed,
			);

			expect(sides(acc)).toEqual({
				bids: [
					[100, 5], // delta overwrote the snapshot size
					[99, 2],
				],
				asks: [[101, 3]], // delta removed 102
			});
		});

		it('replays buffered deltas in arrival order', () => {
			const acc = new OrderBookAccumulator();

			onWsMessage(acc, { type: 'delta', bids: [['100', 7]], asks: [] });
			onWsMessage(acc, { type: 'delta', bids: [['100', 0]], asks: [] });
			onWsMessage(acc, { type: 'delta', bids: [['100', 9]], asks: [] });

			acc.seed(restSnapshot([[100, 1]], []), feed);

			expect(sides(acc).bids).toEqual([[100, 9]]);
		});

		it('applies messages live once seeded, without buffering', () => {
			const acc = new OrderBookAccumulator();
			acc.seed(restSnapshot([[100, 1]], [[101, 1]]), feed);

			onWsMessage(acc, { type: 'delta', bids: [['99', 3]], asks: [] });

			expect(sides(acc).bids).toEqual([
				[100, 1],
				[99, 3],
			]);
		});

		it('clears the buffer after seeding so deltas are not replayed twice', () => {
			const acc = new OrderBookAccumulator();
			onWsMessage(acc, { type: 'delta', bids: [['100', 5]], asks: [] });
			acc.seed(restSnapshot([], []), feed);

			expect(acc.bufferIfNeeded({})).toBe(false);
			expect(sides(acc).bids).toEqual([[100, 5]]);

			// A later re-seed (fresh REST snapshot) must not replay stale deltas
			acc.seed(restSnapshot([[100, 1]], []), feed);
			expect(sides(acc).bids).toEqual([[100, 1]]);
		});
	});

	describe('applyDelta', () => {
		it('removes a price level when its size is zero', () => {
			const acc = new OrderBookAccumulator();
			acc.applySnapshot(
				[
					{ price: '100', size: 1 },
					{ price: '99', size: 1 },
				],
				[],
			);

			acc.applyDelta([{ price: '100', size: 0 }], []);

			expect(sides(acc).bids).toEqual([[99, 1]]);
		});

		it('ignores removal of a level that does not exist', () => {
			const acc = new OrderBookAccumulator();
			acc.applyDelta([], [{ price: '105', size: 0 }]);

			expect(sides(acc).asks).toEqual([]);
		});
	});

	describe('applySnapshot', () => {
		it('replaces the whole book instead of merging', () => {
			const acc = new OrderBookAccumulator();
			acc.applySnapshot(
				[{ price: '100', size: 1 }],
				[{ price: '101', size: 1 }],
			);

			acc.applySnapshot([{ price: '90', size: 2 }], []);

			expect(sides(acc)).toEqual({ bids: [[90, 2]], asks: [] });
		});
	});

	describe('getBook', () => {
		it('sorts bids descending and asks ascending', () => {
			const acc = new OrderBookAccumulator();
			acc.applySnapshot(
				[
					{ price: '98', size: 1 },
					{ price: '100', size: 1 },
					{ price: '99', size: 1 },
				],
				[
					{ price: '103', size: 1 },
					{ price: '101', size: 1 },
					{ price: '102', size: 1 },
				],
			);

			const { bids, asks } = acc.getBook();
			expect(bids.map((level) => level.price)).toEqual([100, 99, 98]);
			expect(asks.map((level) => level.price)).toEqual([101, 102, 103]);
		});

		it('sorts numerically, not lexically', () => {
			const acc = new OrderBookAccumulator();
			acc.applySnapshot(
				[
					{ price: '9.5', size: 1 },
					{ price: '10', size: 1 },
				],
				[],
			);

			expect(acc.getBook().bids.map((level) => level.price)).toEqual([10, 9.5]);
		});
	});
});
