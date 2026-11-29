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
 * the document can't take, ends the subscription.
 */

const mockRegistry = {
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
const { registerSwarmProviderIpc, PAGE_DELIVERY_LIMITS, MAX_SUBSCRIPTIONS_PER_ORIGIN } = require('./swarm-provider-ipc');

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
