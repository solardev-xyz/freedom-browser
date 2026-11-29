/**
 * The subscribe WebSockets the subscription registry opens for the core's
 * `shell.swarm_subscribe` (messaging-service.js `openSubscriptionSocket`).
 */

jest.mock('../service-registry', () => ({ getAntApiUrl: () => 'http://127.0.0.1:1633' }));
jest.mock('electron-log', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const { openSubscriptionSocket } = require('./messaging-service');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('openSubscriptionSocket', () => {
  let sockets;

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.closeCalls = [];
      sockets.push(this);
    }
    close(code) {
      this.closeCalls.push(code);
      this.readyState = 3;
    }
    emitOpen() {
      this.readyState = 1;
      this.onopen?.();
    }
    emitMessage(payload) {
      const bytes = Buffer.from(payload);
      this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    }
    emitClose(code, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
  }

  beforeEach(() => {
    jest.useFakeTimers();
    sockets = [];
    global.WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    jest.useRealTimers();
    delete global.WebSocket;
  });

  test('builds the gsoc and pss subscribe URLs', () => {
    openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn() }).cancel();
    openSubscriptionSocket({ kind: 'pss', key: 'cd'.repeat(32) }, { onMessage: jest.fn() }).cancel();

    expect(sockets[0].url).toBe(`ws://127.0.0.1:1633/gsoc/subscribe/${'ab'.repeat(32)}`);
    expect(sockets[1].url).toBe(`ws://127.0.0.1:1633/pss/subscribe/${'cd'.repeat(32)}`);
  });

  test('establishes after the socket stays open through the grace window', async () => {
    const handle = openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn() });

    sockets[0].emitOpen();
    jest.advanceTimersByTime(600);
    await expect(handle.established).resolves.toBeUndefined();
    handle.cancel();
  });

  test('rejects with node_subscription_limit on a 1013 refusal close', async () => {
    const handle = openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn() });

    sockets[0].emitOpen();
    sockets[0].emitClose(1013, 'no lurker slot available');

    await expect(handle.established).rejects.toMatchObject({ reason: 'node_subscription_limit' });
    // Refusal is terminal — no reconnect attempt
    jest.advanceTimersByTime(60000);
    expect(sockets).toHaveLength(1);
  });

  test('delivers every frame, including byte-identical repeats', async () => {
    const onMessage = jest.fn();
    const handle = openSubscriptionSocket({ kind: 'pss', key: 'cd'.repeat(32) }, { onMessage });

    sockets[0].emitOpen();
    jest.advanceTimersByTime(600);
    // A repeated 'ok' in a chat and an empty presence ping are legitimate
    // messages: on the wire they are indistinguishable from a redelivery,
    // so suppressing them would silently swallow real traffic.
    sockets[0].emitMessage('hello');
    sockets[0].emitMessage('hello');
    sockets[0].emitMessage('');
    sockets[0].emitMessage('');
    sockets[0].emitMessage('world');

    expect(onMessage).toHaveBeenCalledTimes(5);
    expect(onMessage.mock.calls.map(([payload]) => payload.toString('utf-8'))).toEqual([
      'hello',
      'hello',
      '',
      '',
      'world',
    ]);
    handle.cancel();
  });

  test('reconnects with backoff after an abnormal close, once established', async () => {
    const handle = openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn() });

    sockets[0].emitOpen();
    jest.advanceTimersByTime(600);
    await handle.established;

    sockets[0].emitClose(1006);
    expect(sockets).toHaveLength(1);
    jest.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);

    // Second failure backs off longer
    sockets[1].emitClose(1006);
    jest.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    jest.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(3);
    handle.cancel();
  });

  test('cancel closes the socket and stops reconnecting', async () => {
    const handle = openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn() });

    sockets[0].emitOpen();
    jest.advanceTimersByTime(600);
    await handle.established;

    handle.cancel();
    expect(sockets[0].closeCalls).toEqual([1000]);
    sockets[0].emitClose(1000);
    jest.advanceTimersByTime(60000);
    expect(sockets).toHaveLength(1);
  });

  test('cancel before establishment rejects the established promise', async () => {
    const handle = openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn() });
    handle.cancel();
    await expect(handle.established).rejects.toMatchObject({ reason: 'cancelled' });
  });

  test('dials the node URL it is given, the one the route test passed (question 4)', () => {
    openSubscriptionSocket({ kind: 'pss', key: 'cd'.repeat(32), url: 'https://ant.example/' }, { onMessage: jest.fn() }).cancel();
    expect(sockets[0].url).toBe(`wss://ant.example/pss/subscribe/${'cd'.repeat(32)}`);
  });

  test('each reconnect waits for beforeReconnect: a yes dials again, a no stops it for good', async () => {
    let answer = true;
    const beforeReconnect = jest.fn(async () => answer);
    const handle = openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn(), beforeReconnect });

    sockets[0].emitOpen();
    jest.advanceTimersByTime(600);
    await handle.established;
    sockets[0].emitClose(1006);
    await jest.advanceTimersByTimeAsync(1000);
    expect(beforeReconnect).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);

    answer = false;
    sockets[1].emitClose(1006);
    await jest.advanceTimersByTimeAsync(60000);
    expect(beforeReconnect).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
  });

  test("a 'later' dials nothing now and asks again after the next backoff", async () => {
    const answers = ['later', 'later', true];
    const beforeReconnect = jest.fn(async () => answers.shift());
    const handle = openSubscriptionSocket({ kind: 'gsoc', key: 'ab'.repeat(32) }, { onMessage: jest.fn(), beforeReconnect });

    sockets[0].emitOpen();
    jest.advanceTimersByTime(600);
    await handle.established;
    sockets[0].emitClose(1006);
    await jest.advanceTimersByTimeAsync(1000);
    expect(beforeReconnect).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(2000);
    expect(beforeReconnect).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(4000);
    expect(beforeReconnect).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveLength(2);

    // Cancelled while it waits: no more asks, no dial.
    sockets[1].emitClose(1006);
    answers.push('later');
    await jest.advanceTimersByTimeAsync(1000);
    handle.cancel();
    await jest.advanceTimersByTimeAsync(60000);
    expect(sockets).toHaveLength(2);
  });

  test('a no before establishment rejects the established promise, and a failed ask is a no', async () => {
    const handle = openSubscriptionSocket(
      { kind: 'gsoc', key: 'ab'.repeat(32) },
      { onMessage: jest.fn(), beforeReconnect: async () => false }
    );
    sockets[0].emitClose(1006);
    await jest.advanceTimersByTimeAsync(1000);
    await expect(handle.established).rejects.toMatchObject({ reason: 'cancelled' });
    expect(sockets).toHaveLength(1);

    const failing = openSubscriptionSocket(
      { kind: 'gsoc', key: 'ef'.repeat(32) },
      {
        onMessage: jest.fn(),
        beforeReconnect: async () => {
          throw new Error('no route');
        },
      }
    );
    sockets[1].emitClose(1006);
    await jest.advanceTimersByTimeAsync(60000);
    await expect(failing.established).rejects.toMatchObject({ reason: 'cancelled' });
    expect(sockets).toHaveLength(2);
  });
});
