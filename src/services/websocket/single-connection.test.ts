import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelDescriptor, ProtocolHooks } from '@/normalizer/normalizer';

// ── Fake browser environment ─────────────────────────────────────────
// Installed in vi.hoisted so it exists before single-connection.ts is
// imported (the module checks `typeof window` at load time).

const env = vi.hoisted(() => {
	class FakeWebSocket {
		static readonly CONNECTING = 0;
		static readonly OPEN = 1;
		static readonly CLOSING = 2;
		static readonly CLOSED = 3;
		static instances: FakeWebSocket[] = [];

		readyState = FakeWebSocket.CONNECTING;
		sent: unknown[] = [];
		onopen: (() => void) | null = null;
		onmessage: ((event: { data: string }) => void) | null = null;
		onclose: ((event: { code: number }) => void) | null = null;
		onerror: ((event: unknown) => void) | null = null;

		readonly url: string;

		constructor(url: string) {
			this.url = url;
			FakeWebSocket.instances.push(this);
		}

		send(data: string) {
			this.sent.push(JSON.parse(data));
		}

		/** Client-initiated close; the browser still reports it via onclose. */
		close(code = 1000) {
			this.readyState = FakeWebSocket.CLOSED;
			this.onclose?.({ code });
		}

		// ── Test controls (the "server" side) ──

		serverOpen() {
			this.readyState = FakeWebSocket.OPEN;
			this.onopen?.();
		}

		serverMessage(data: unknown) {
			this.onmessage?.({ data: JSON.stringify(data) });
		}

		/** Connection dropped by the network or the server. */
		drop(code = 1006) {
			this.readyState = FakeWebSocket.CLOSED;
			this.onclose?.({ code });
		}
	}

	const fakeDocument = Object.assign(new EventTarget(), {
		visibilityState: 'visible' as 'visible' | 'hidden',
	});

	vi.stubGlobal('window', new EventTarget());
	vi.stubGlobal('document', fakeDocument);
	vi.stubGlobal('navigator', { onLine: true });
	vi.stubGlobal('WebSocket', FakeWebSocket);

	return { FakeWebSocket, fakeDocument };
});

import { TradingWebSocket } from './single-connection';

type FakeSocket = InstanceType<typeof env.FakeWebSocket>;

// ── Fake protocol ────────────────────────────────────────────────────
// Plain JSON, shaped loosely like HyperLiquid's. The client must work with
// any ProtocolHooks implementation, so the details here don't matter.

const protocol: ProtocolHooks = {
	channelKey: (descriptor) => `${descriptor.type}:${descriptor.coin ?? ''}`,
	formatSubscribe: (descriptor) => ({
		method: 'subscribe',
		subscription: descriptor,
	}),
	formatUnsubscribe: (descriptor) => ({
		method: 'unsubscribe',
		subscription: descriptor,
	}),
	parseMessage: (raw) => {
		const msg = raw as { channel?: string; data?: unknown };
		return msg.channel ? { channel: msg.channel, payload: msg.data } : null;
	},
	deserialize: (data) => JSON.parse(data as string),
	formatPing: () => ({ method: 'ping' }),
	isPong: (msg) => (msg as { channel?: string }).channel === 'pong',
};

const positions: ChannelDescriptor = { type: 'positions' };
const orders: ChannelDescriptor = { type: 'orders' };

const subscribeMessages = (socket: FakeSocket) =>
	socket.sent.filter(
		(msg) => (msg as { method?: string }).method === 'subscribe',
	);

// ── Helpers ──────────────────────────────────────────────────────────

let client: TradingWebSocket;

const sockets = () => env.FakeWebSocket.instances;
const latestSocket = () => sockets()[sockets().length - 1];

/** Connect and complete the handshake. */
const connectOpen = () => {
	client.connect();
	latestSocket().serverOpen();
	return latestSocket();
};

/** Drop the live socket and let the backoff timer open a new one. */
const dropAndReconnect = (code = 1006) => {
	latestSocket().drop(code);
	vi.runOnlyPendingTimers();
	latestSocket().serverOpen();
	return latestSocket();
};

beforeEach(() => {
	vi.useFakeTimers();
	// Remove jitter so backoff delays are deterministic: 1s, 2s, 4s, ...
	vi.spyOn(Math, 'random').mockReturnValue(0);
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	env.FakeWebSocket.instances = [];
	env.fakeDocument.visibilityState = 'visible';
	client = new TradingWebSocket({ url: 'wss://test', protocol });
});

afterEach(() => {
	client.destroy();
	vi.useRealTimers();
});

// ── Tests ────────────────────────────────────────────────────────────

describe('TradingWebSocket reconnect reconciliation', () => {
	it('does not fire onReconnect on the first connection', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });

		connectOpen();

		expect(onReconnect).not.toHaveBeenCalled();
	});

	it('fires onReconnect exactly once after an unexpected drop', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		connectOpen();

		dropAndReconnect();

		expect(onReconnect).toHaveBeenCalledTimes(1);
		expect(client.getState()).toBe('connected');
	});

	it('resubscribes every active channel before running reconciliation', () => {
		let subscribedWhenReconciling: unknown[] = [];
		client.subscribe(positions, () => {}, {
			onReconnect: () => {
				subscribedWhenReconciling = subscribeMessages(latestSocket());
			},
		});
		client.subscribe(orders, () => {});
		connectOpen();

		const socket = dropAndReconnect();

		// Both channels resubscribed on the new socket...
		expect(subscribeMessages(socket)).toEqual([
			{ method: 'subscribe', subscription: positions },
			{ method: 'subscribe', subscription: orders },
		]);
		// ...and that had already happened when the REST refetch started,
		// so no WS update can fall into the gap between them.
		expect(subscribedWhenReconciling).toHaveLength(2);
	});

	it('fires onReconnect again on each subsequent reconnect', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		connectOpen();

		dropAndReconnect();
		dropAndReconnect();
		dropAndReconnect();

		expect(onReconnect).toHaveBeenCalledTimes(3);
	});

	it('fires once even when several connection attempts fail first', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		connectOpen();

		latestSocket().drop();
		vi.runOnlyPendingTimers();
		latestSocket().drop(); // attempt 1 fails before opening
		vi.runOnlyPendingTimers();
		latestSocket().drop(); // attempt 2 fails before opening
		vi.runOnlyPendingTimers();
		latestSocket().serverOpen();

		expect(onReconnect).toHaveBeenCalledTimes(1);
	});

	it('does not fire for channels that were unsubscribed', () => {
		const onReconnect = vi.fn();
		const unsubscribe = client.subscribe(positions, () => {}, {
			onReconnect,
		});
		connectOpen();
		unsubscribe();

		const socket = dropAndReconnect();

		expect(onReconnect).not.toHaveBeenCalled();
		expect(subscribeMessages(socket)).toEqual([]);
	});

	it('keeps running other callbacks when one throws', () => {
		const healthy = vi.fn();
		client.subscribe(positions, () => {}, {
			onReconnect: () => {
				throw new Error('REST refetch failed');
			},
		});
		client.subscribe(orders, () => {}, { onReconnect: healthy });
		connectOpen();

		dropAndReconnect();

		expect(healthy).toHaveBeenCalledTimes(1);
		expect(client.getState()).toBe('connected');
	});

	it('does not fire after a manual disconnect + connect', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		connectOpen();

		client.disconnect();
		connectOpen();

		expect(onReconnect).not.toHaveBeenCalled();
	});

	it('does not reconnect after a normal close (1000)', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		connectOpen();

		latestSocket().drop(1000);
		vi.runAllTimers();

		expect(sockets()).toHaveLength(1);
		expect(client.getState()).toBe('disconnected');
		expect(onReconnect).not.toHaveBeenCalled();
	});

	it('does not reconnect after a policy violation (1008)', () => {
		connectOpen();

		latestSocket().drop(1008);
		vi.runAllTimers();

		expect(sockets()).toHaveLength(1);
		expect(client.getState()).toBe('disconnected');
	});

	it('reconnects and reconciles after a missed pong', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		const first = connectOpen();

		vi.advanceTimersByTime(10_000); // heartbeat sends a ping
		expect(first.sent).toContainEqual({ method: 'ping' });

		vi.advanceTimersByTime(5_000); // no pong, so the client closes the socket
		expect(first.readyState).toBe(env.FakeWebSocket.CLOSED);
		expect(client.getState()).toBe('reconnecting');

		vi.runOnlyPendingTimers();
		latestSocket().serverOpen();

		expect(onReconnect).toHaveBeenCalledTimes(1);
	});

	it('keeps the connection when the pong arrives in time', () => {
		const first = connectOpen();

		vi.advanceTimersByTime(10_000);
		first.serverMessage({ channel: 'pong' });
		vi.advanceTimersByTime(5_000);

		expect(sockets()).toHaveLength(1);
		expect(client.getState()).toBe('connected');
	});

	it('reconnects and reconciles when the network comes back online', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		connectOpen();

		window.dispatchEvent(new Event('offline'));
		expect(client.getState()).toBe('disconnected');

		window.dispatchEvent(new Event('online'));
		latestSocket().serverOpen();

		expect(sockets()).toHaveLength(2);
		expect(onReconnect).toHaveBeenCalledTimes(1);
	});

	it('reconnects and reconciles when a tab returns after being hidden too long', () => {
		const onReconnect = vi.fn();
		client.subscribe(positions, () => {}, { onReconnect });
		const first = connectOpen();

		env.fakeDocument.visibilityState = 'hidden';
		document.dispatchEvent(new Event('visibilitychange'));
		// Browsers often kill background sockets silently
		first.readyState = env.FakeWebSocket.CLOSED;
		vi.advanceTimersByTime(31_000);

		env.fakeDocument.visibilityState = 'visible';
		document.dispatchEvent(new Event('visibilitychange'));
		latestSocket().serverOpen();

		expect(sockets()).toHaveLength(2);
		expect(onReconnect).toHaveBeenCalledTimes(1);
	});
});

describe('TradingWebSocket backoff', () => {
	it('waits with exponential backoff between attempts', () => {
		connectOpen();
		latestSocket().drop();

		// Attempt 1 after 1s
		vi.advanceTimersByTime(999);
		expect(sockets()).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(sockets()).toHaveLength(2);

		// Attempt 2 after 2s
		latestSocket().drop();
		vi.advanceTimersByTime(1_999);
		expect(sockets()).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(sockets()).toHaveLength(3);

		// Attempt 3 after 4s
		latestSocket().drop();
		vi.advanceTimersByTime(3_999);
		expect(sockets()).toHaveLength(3);
		vi.advanceTimersByTime(1);
		expect(sockets()).toHaveLength(4);
	});

	it('caps the delay at 30s', () => {
		client.destroy();
		client = new TradingWebSocket({
			url: 'wss://test',
			protocol,
			maxReconnectAttempts: 20,
		});
		connectOpen();

		// Burn through attempts until 2^n * 1s exceeds the cap
		for (let attempt = 0; attempt < 6; attempt++) {
			latestSocket().drop();
			vi.runOnlyPendingTimers();
		}
		const before = sockets().length;

		latestSocket().drop();
		vi.advanceTimersByTime(30_000);

		expect(sockets()).toHaveLength(before + 1);
	});

	it('resets the backoff after a successful connection', () => {
		connectOpen();
		latestSocket().drop();
		vi.runOnlyPendingTimers();
		latestSocket().drop();
		vi.runOnlyPendingTimers();
		latestSocket().serverOpen(); // success after two attempts

		latestSocket().drop();
		const before = sockets().length;
		vi.advanceTimersByTime(1_000); // back to the 1s first delay

		expect(sockets()).toHaveLength(before + 1);
	});

	it('gives up after 10 failed attempts', () => {
		connectOpen();
		latestSocket().drop();

		for (let attempt = 0; attempt < 10; attempt++) {
			vi.runOnlyPendingTimers();
			latestSocket().drop();
		}
		vi.runAllTimers();

		expect(sockets()).toHaveLength(11); // initial connection + 10 retries
		expect(client.getState()).toBe('disconnected');
	});
});

describe('TradingWebSocket send queue', () => {
	it('queues messages while disconnected and flushes them after resubscribing', () => {
		client.subscribe(positions, () => {});
		connectOpen();
		latestSocket().drop();

		client.send({ action: 'first' });
		client.send({ action: 'second' });

		vi.runOnlyPendingTimers();
		const socket = latestSocket();
		socket.serverOpen();

		expect(socket.sent).toEqual([
			{ method: 'subscribe', subscription: positions },
			{ action: 'first' },
			{ action: 'second' },
		]);
	});
});

describe('TradingWebSocket message routing', () => {
	it('delivers live data to subscribers after a reconnect', () => {
		const onData = vi.fn();
		client.subscribe(positions, onData);
		connectOpen();

		const socket = dropAndReconnect();
		socket.serverMessage({ channel: 'positions:', data: { size: 2 } });

		expect(onData).toHaveBeenCalledWith({ size: 2 });
	});
});
