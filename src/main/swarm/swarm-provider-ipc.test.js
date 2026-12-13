/**
 * The wiring of window.swarm's subscriptions in main (swarm-provider-ipc.js),
 * which the core's `shell.swarm_subscribe` (core/swarm-shell.js) opens
 * through: the registry is configured with messaging-service.js's socket,
 * the per-origin cap and the delivery to the subscribing document, and a
 * revoked messaging grant or a changed route ends what it should.
 *
 * The delivery: each message goes to its own document as the page-world
 * provider reads it, in the order it came and one at a time; what waits is
 * bounded (PAGE_DELIVERY_LIMITS), and one past either bound, or a delivery
 * the document can't take, ends the subscription. A history subscription's
 * backlog, which the registry hands over in one turn once it is
 * established, waits ahead of the live messages on a bound of its own
 * (PAGE_BACKLOG_LIMITS): the whole of it is delivered, through the real
 * registry too.
 */

const mockRegistry = {
  MAX_HELD_HISTORY_MESSAGES: 256,
  MAX_HELD_HISTORY_BYTES: 256 * 4096,
  configure: jest.fn(),
  cancelById: jest.fn(),
  cancelByOrigin: jest.fn(),
  recheckRoutes: jest.fn(async () => {}),
  checkRoute: jest.fn(),
};
const mockNotices = { onRefused: jest.fn(), refresh: jest.fn(async () => {}) };
const mockServices = { listeners: [] };
let mockRevoke = null;

jest.mock('./subscription-registry', () => mockRegistry);
jest.mock('./subscription-route-notices', () => ({
  registerSubscriptionRouteNotices: jest.fn(() => mockNotices),
}));
jest.mock('./messaging-service', () => ({ openSubscriptionSocket: jest.fn() }));
jest.mock('./swarm-permissions', () => ({
  onRevoke: (listener) => {
    mockRevoke = listener;
  },
}));
jest.mock('../service-registry', () => ({
  getAntApiUrl: () => 'http://127.0.0.1:1633',
  getService: () => null,
  onServiceChange: (listener) => mockServices.listeners.push(listener),
}));
jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const messagingService = require('./messaging-service');
const {
  registerSwarmProviderIpc,
  PAGE_DELIVERY_LIMITS,
  PAGE_BACKLOG_LIMITS,
  MAX_SUBSCRIPTIONS_PER_ORIGIN,
} = require('./swarm-provider-ipc');

const KEY = 'ab'.repeat(32);

function configured() {
  mockRegistry.configure.mockClear();
  mockServices.listeners = [];
  registerSwarmProviderIpc();
  return mockRegistry.configure.mock.calls[0][0];
}

function subscription(deliverTo) {
  return { id: 'sub-1', origin: 'myapp.eth', document: '7:1', deliverTo, kind: 'pss', key: KEY, closed: false };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  mockRegistry.cancelById.mockClear();
  mockRegistry.cancelByOrigin.mockClear();
  mockRegistry.recheckRoutes.mockClear();
  mockNotices.refresh.mockClear();
});

test('the registry is configured with the node socket, the cap and a deliverer', () => {
  const config = configured();
  expect(config.openSocket).toBe(messagingService.openSubscriptionSocket);
  expect(config.maxSubscriptionsPerOrigin).toBe(32);
  expect(MAX_SUBSCRIPTIONS_PER_ORIGIN).toBe(32);
  expect(config.onRefused).toBe(mockNotices.onRefused);
  expect(config.route.nodeUrl()).toBe('http://127.0.0.1:1633');
  expect(typeof config.deliver).toBe('function');
});

test('a message goes to the subscribing document, as the page-world provider reads it', async () => {
  const { deliver } = configured();
  const send = jest.fn(async () => ({ ok: true }));
  deliver(subscription(send), Buffer.from('hello'));
  await flush();
  expect(send).toHaveBeenCalledWith({
    type: 'swarm_subscription',
    subscription: 'sub-1',
    result: {
      kind: 'pss',
      key: KEY,
      data: Buffer.from('hello').toString('base64'),
      encoding: 'base64',
      receivedAt: expect.any(Number),
    },
  });
  expect(mockRegistry.cancelById).not.toHaveBeenCalled();
});

test('messages go in the order they came, one at a time', async () => {
  const { deliver } = configured();
  const order = [];
  let release;
  const send = jest.fn(async (message) => {
    order.push(Buffer.from(message.result.data, 'base64').toString());
    if (order.length === 1) await new Promise((resolve) => (release = resolve));
    return { ok: true };
  });
  const sub = subscription(send);
  for (const text of ['a', 'b', 'c']) deliver(sub, Buffer.from(text));
  await flush();
  expect(order).toEqual(['a']);
  release();
  await flush();
  expect(order).toEqual(['a', 'b', 'c']);
});

test('past the message bound the subscription ends, and nothing more waits', async () => {
  const { deliver } = configured();
  let release;
  const send = jest.fn(() => new Promise((resolve) => (release = () => resolve({ ok: true }))));
  const sub = subscription(send);
  deliver(sub, Buffer.from('head'));
  await flush();
  for (let i = 0; i < PAGE_DELIVERY_LIMITS.messages; i += 1) deliver(sub, Buffer.from(`m${i}`));
  expect(mockRegistry.cancelById).not.toHaveBeenCalled();
  deliver(sub, Buffer.from('one too many'));
  expect(mockRegistry.cancelById).toHaveBeenCalledWith('sub-1');
  // The registry's end runs the subscription's onClosed.
  sub.closed = true;
  sub.onClosed();
  release();
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
});

test('the bytes waiting are bounded too', async () => {
  const { deliver } = configured();
  const send = jest.fn(() => new Promise(() => {}));
  const sub = subscription(send);
  deliver(sub, Buffer.from('head'));
  await flush();
  deliver(sub, Buffer.alloc(PAGE_DELIVERY_LIMITS.bytes));
  expect(mockRegistry.cancelById).not.toHaveBeenCalled();
  deliver(sub, Buffer.alloc(1));
  expect(mockRegistry.cancelById).toHaveBeenCalledWith('sub-1');
});

describe("a history subscription's backlog (#1157)", () => {
  const text = (message) => Buffer.from(message.result.data, 'base64').toString();
  const BACKLOG = { backlog: true };

  test('is bounded by the registry\'s hold, in messages and in chunk-sized bytes', () => {
    expect(PAGE_BACKLOG_LIMITS).toEqual({ messages: 256, bytes: 256 * 4096 });
    expect(PAGE_BACKLOG_LIMITS.messages).toBeGreaterThan(PAGE_DELIVERY_LIMITS.messages);
  });

  test('past the live bound is delivered whole, in order, ahead of what comes live', async () => {
    const { deliver } = configured();
    const got = [];
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const send = jest.fn(async (message) => {
      got.push(text(message));
      await gate;
      return { ok: true };
    });
    const sub = subscription(send);
    const backlog = Array.from({ length: PAGE_BACKLOG_LIMITS.messages }, (_, i) => `h${i}`);
    for (const item of backlog) deliver(sub, Buffer.from(item), BACKLOG);
    // The live bound is the live messages' alone: all of it still fits.
    const live = Array.from({ length: PAGE_DELIVERY_LIMITS.messages }, (_, i) => `l${i}`);
    for (const item of live) deliver(sub, Buffer.from(item));
    expect(mockRegistry.cancelById).not.toHaveBeenCalled();
    release();
    for (let i = 0; i < 20 && got.length < backlog.length + live.length; i += 1) await flush();
    expect(got).toEqual([...backlog, ...live]);
    expect(mockRegistry.cancelById).not.toHaveBeenCalled();
  });

  test('one live message past the live bound still closes it, the backlog waiting or not', async () => {
    const { deliver } = configured();
    const send = jest.fn(() => new Promise(() => {}));
    const sub = subscription(send);
    for (let i = 0; i < 10; i += 1) deliver(sub, Buffer.from(`h${i}`), BACKLOG);
    await flush();
    for (let i = 0; i < PAGE_DELIVERY_LIMITS.messages; i += 1) deliver(sub, Buffer.from(`l${i}`));
    expect(mockRegistry.cancelById).not.toHaveBeenCalled();
    deliver(sub, Buffer.from('one too many'));
    expect(mockRegistry.cancelById).toHaveBeenCalledWith('sub-1');
  });

  test('a backlog past its own bound closes it, in messages or in bytes; none is dropped unsaid', async () => {
    const { deliver } = configured();
    const send = jest.fn(() => new Promise(() => {}));
    const many = subscription(send);
    deliver(many, Buffer.from('head'), BACKLOG);
    await flush();
    for (let i = 0; i < PAGE_BACKLOG_LIMITS.messages; i += 1) deliver(many, Buffer.from(`h${i}`), BACKLOG);
    expect(mockRegistry.cancelById).not.toHaveBeenCalled();
    deliver(many, Buffer.from('one too many'), BACKLOG);
    expect(mockRegistry.cancelById).toHaveBeenCalledWith('sub-1');

    mockRegistry.cancelById.mockClear();
    const large = { ...subscription(send), id: 'sub-2' };
    deliver(large, Buffer.from('head'), BACKLOG);
    await flush();
    deliver(large, Buffer.alloc(PAGE_BACKLOG_LIMITS.bytes), BACKLOG);
    expect(mockRegistry.cancelById).not.toHaveBeenCalled();
    deliver(large, Buffer.alloc(1), BACKLOG);
    expect(mockRegistry.cancelById).toHaveBeenCalledWith('sub-2');
  });

  test('through the real registry: a backlog past the live bound reaches a slow page whole, and the subscription stays open', async () => {
    const real = jest.requireActual('./subscription-registry');
    real._reset();
    const { deliver } = configured();
    mockRegistry.cancelById.mockImplementation((id) => real.cancelById(id));
    let socket;
    real.configure({
      openSocket: (target, handlers) => {
        let established;
        socket = {
          target,
          handlers,
          established: new Promise((resolve) => (established = resolve)),
          cancel: jest.fn(),
        };
        socket.establish = established;
        return socket;
      },
      deliver,
      maxSubscriptionsPerOrigin: MAX_SUBSCRIPTIONS_PER_ORIGIN,
    });
    try {
      const got = [];
      // A page whose every delivery waits a turn (a name resolved again).
      const send = jest.fn(async (message) => {
        await flush();
        got.push(text(message));
        return { ok: true };
      });
      const opening = real.subscribe({
        origin: 'myapp.eth',
        document: '7:1',
        deliverTo: send,
        kind: 'pss',
        key: KEY,
        history: true,
      });
      expect(socket.target).toEqual({ kind: 'pss', key: KEY, history: true });
      const backlog = Array.from({ length: 200 }, (_, i) => `h${i}`);
      for (const item of backlog) socket.handlers.onMessage(Buffer.from(item));
      socket.establish();
      const { subscriptionId } = await opening;
      socket.handlers.onMessage(Buffer.from('live'));
      for (let i = 0; i < 500 && got.length < 201; i += 1) await flush();
      expect(got).toEqual([...backlog, 'live']);
      expect(mockRegistry.cancelById).not.toHaveBeenCalled();
      expect(real.countByOrigin('myapp.eth')).toBe(1);
      expect(socket.cancel).not.toHaveBeenCalled();
      real.unsubscribe('myapp.eth', subscriptionId);
    } finally {
      mockRegistry.cancelById.mockReset();
      real._reset();
    }
  });

  test('through the real registry: chunk-sized messages fill the hold to its 1 MiB, all delivered; one past the count is dropped, as on main', async () => {
    const real = jest.requireActual('./subscription-registry');
    real._reset();
    const { deliver } = configured();
    mockRegistry.cancelById.mockImplementation((id) => real.cancelById(id));
    let socket;
    real.configure({
      openSocket: (target, handlers) => {
        let established;
        socket = { handlers, established: new Promise((resolve) => (established = resolve)), cancel: jest.fn() };
        socket.establish = established;
        return socket;
      },
      deliver,
      maxSubscriptionsPerOrigin: MAX_SUBSCRIPTIONS_PER_ORIGIN,
    });
    try {
      const got = [];
      const send = jest.fn(async (message) => {
        got.push(Buffer.from(message.result.data, 'base64'));
        return { ok: true };
      });
      const opening = real.subscribe({ origin: 'myapp.eth', document: '7:1', deliverTo: send, kind: 'pss', key: KEY, history: true });
      expect(real.MAX_HELD_HISTORY_BYTES).toBe(1024 * 1024);
      const full = Array.from({ length: real.MAX_HELD_HISTORY_MESSAGES }, (_, i) =>
        Buffer.alloc(real.MAX_HELD_MESSAGE_BYTES, i % 251)
      );
      for (const payload of full) socket.handlers.onMessage(payload);
      // The hold is at its byte bound exactly, and still open.
      expect(full.reduce((sum, payload) => sum + payload.length, 0)).toBe(real.MAX_HELD_HISTORY_BYTES);
      expect(real.countByOrigin('myapp.eth')).toBe(1);
      socket.handlers.onMessage(Buffer.from('one past the count'));
      socket.establish();
      const { subscriptionId } = await opening;
      for (let i = 0; i < 20 && got.length < full.length; i += 1) await flush();
      expect(got).toEqual(full);
      expect(mockRegistry.cancelById).not.toHaveBeenCalled();
      real.unsubscribe('myapp.eth', subscriptionId);
    } finally {
      mockRegistry.cancelById.mockReset();
      real._reset();
    }
  });

  test('through the real registry: the hold refuses a message past a chunk before retaining it, and subscribe() refuses', async () => {
    const real = jest.requireActual('./subscription-registry');
    real._reset();
    const { deliver } = configured();
    mockRegistry.cancelById.mockImplementation((id) => real.cancelById(id));
    let socket;
    real.configure({
      openSocket: (target, handlers) => {
        let established;
        socket = { handlers, established: new Promise((resolve) => (established = resolve)), cancel: jest.fn() };
        socket.establish = established;
        return socket;
      },
      deliver,
      maxSubscriptionsPerOrigin: MAX_SUBSCRIPTIONS_PER_ORIGIN,
    });
    try {
      const opening = real.subscribe({
        origin: 'myapp.eth',
        document: '7:1',
        deliverTo: jest.fn(() => new Promise(() => {})),
        kind: 'pss',
        key: KEY,
        history: true,
      });
      expect(PAGE_BACKLOG_LIMITS).toEqual({
        messages: real.MAX_HELD_HISTORY_MESSAGES,
        bytes: real.MAX_HELD_HISTORY_BYTES,
      });
      // A node that sends a frame past a chunk's size while the
      // subscription establishes: refused as it arrives, before it is held,
      // and the subscription ends then, its socket closed.
      socket.handlers.onMessage(Buffer.alloc(real.MAX_HELD_MESSAGE_BYTES));
      expect(real.countByOrigin('myapp.eth')).toBe(1);
      socket.handlers.onMessage(Buffer.alloc(real.MAX_HELD_MESSAGE_BYTES + 1));
      expect(real.countByOrigin('myapp.eth')).toBe(0);
      expect(socket.cancel).toHaveBeenCalledTimes(1);
      await expect(opening).rejects.toMatchObject({ reason: 'subscription_cancelled' });
      // Nothing it held reaches the page, nor anything after.
      socket.handlers.onMessage(Buffer.from('late'));
      socket.establish();
      await flush();
      expect(mockRegistry.cancelById).not.toHaveBeenCalled();
    } finally {
      mockRegistry.cancelById.mockReset();
      real._reset();
    }
  });
});

test("a delivery the document can't take ends the subscription", async () => {
  const { deliver } = configured();
  const send = jest.fn(async () => ({ ok: false }));
  deliver(subscription(send), Buffer.from('gone'));
  await flush();
  expect(mockRegistry.cancelById).toHaveBeenCalledWith('sub-1');
});

test("a revoked messaging grant ends the origin's subscriptions", () => {
  configured();
  mockRevoke('myapp.eth');
  expect(mockRegistry.cancelByOrigin).toHaveBeenCalledWith('myapp.eth');
});

test('a change of the node or Tor rechecks the routes and the notice; others do not', async () => {
  configured();
  for (const listener of mockServices.listeners) listener('ipfs');
  expect(mockRegistry.recheckRoutes).not.toHaveBeenCalled();
  for (const listener of mockServices.listeners) listener('ant');
  for (const listener of mockServices.listeners) listener('tor');
  await flush();
  expect(mockRegistry.recheckRoutes).toHaveBeenCalledTimes(2);
  expect(mockNotices.refresh).toHaveBeenCalledTimes(2);
});
