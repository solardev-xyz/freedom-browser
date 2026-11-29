/**
 * The agent's node reads (swarm-node-reads.js; freedom-core design 0015;
 * the SWM-6 to SWM-9 plan's PR 8.4) over ant-storage-api.js's transport,
 * against one node on loopback: `GET /batches/<id>`, `GET /chainstate` and
 * `GET /bytes/<reference>`. A 2xx reply in schema gives its normalized
 * value; one out of schema throws one Error naming every member that failed;
 * a reply outside 2xx throws its status text and body with its status; a
 * body that isn't JSON and a connection the node drops throw what failed.
 */

const mockNode = { url: null };
jest.mock('../service-registry', () => ({
  MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', REUSED: 'reused' },
  getAntApiUrl: () => mockNode.url,
  getService: () => ({ mode: 'bundled' }),
}));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { startFakeHttpNode } = require('../../../test/helpers/fake-http-node');
const reads = require('./swarm-node-reads');

const BATCH = 'ab'.repeat(32);
const OWNER = 'cd'.repeat(20);
const REFERENCE = 'ef'.repeat(32);
const ENCRYPTED = 'ef'.repeat(64);

const GLOBAL = {
  batchID: BATCH,
  batchTTL: 864000,
  bucketDepth: 16,
  depth: 22,
  immutable: true,
  owner: OWNER,
  start: 80,
  value: '100000000000',
};
const CHAIN = { block: 100, chainTip: 101, totalAmount: '123456789', currentPrice: '28000' };
// CHAIN as it is read: the price a number.
const CHAIN_READ = { ...CHAIN, currentPrice: 28000 };

let node;
// What the node answers each path with: `{ status, body, headers }`, or `{ drop: true }`.
const answers = new Map();

beforeAll(async () => {
  node = await startFakeHttpNode({
    handler: (req, res) => {
      const { pathname } = new URL(req.url, 'http://node');
      const answer = answers.get(pathname) ?? { status: 404, body: { code: 404, message: 'Not Found' } };
      if (answer.drop) {
        req.socket.destroy();
        return;
      }
      if (answer.cut) {
        // A body cut off midway: 64 KiB of the 1 MiB it declared.
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 1024 * 1024 });
        res.write(Buffer.alloc(64 * 1024, 1), () => setTimeout(() => req.socket.destroy(), 20));
        return;
      }
      const text =
        answer.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
      const body = Buffer.isBuffer(answer.raw) ? answer.raw : Buffer.from(text);
      res.writeHead(answer.status, { 'content-type': 'application/json', 'content-length': body.length, ...answer.headers });
      res.end(body);
    },
  });
  mockNode.url = node.origin;
});

afterAll(async () => {
  await node?.close();
});

beforeEach(() => {
  answers.clear();
  node.requests.length = 0;
});

const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
const asked = () => node.requests.splice(0).map((r) => `${r.method} ${r.url}`);

/** The read's outcome: its value, or what it threw (class, message, status). */
async function outcomeOf(read) {
  const { value, error } = await settle(read());
  if (!error) return { value };
  return { error: { class: error.constructor, message: error.message, status: error.status } };
}

// What a dropped connection throws: undici's text and its cause's.
const DROPPED = { class: Error, message: 'fetch failed: other side closed', status: undefined };
const failed = (message, status) => ({ error: { class: Error, message, status } });

describe('GET /batches/<id>', () => {
  const ok = (body) => ({ status: 200, body });
  const refused = (issues) => failed(`The Swarm node's /batches reply is out of schema: ${issues}`);
  const NOT_HEX = 'expected 32 bytes of hex';
  const NOT_OWNER = 'expected 20 bytes of hex';
  const cases = [
    ['the node’s batch', ok(GLOBAL), { value: GLOBAL }],
    ['extra members dropped', ok({ ...GLOBAL, usable: true, label: 'x' }), { value: GLOBAL }],
    ['an ID and owner with 0x, in capitals', ok({ ...GLOBAL, batchID: `0x${BATCH.toUpperCase()}`, owner: `0x${OWNER.toUpperCase()}` }), { value: GLOBAL }],
    ['an ID with 0X', ok({ ...GLOBAL, batchID: `0X${BATCH}` }), { value: GLOBAL }],
    ['start 0 and an expired batch', ok({ ...GLOBAL, start: 0, batchTTL: 0 }), { value: { ...GLOBAL, start: 0, batchTTL: 0 } }],
    ['a negative value string', ok({ ...GLOBAL, value: '-5' }), { value: { ...GLOBAL, value: '-5' } }],
    ['no owner', ok({ ...GLOBAL, owner: undefined }), refused(`owner: ${NOT_OWNER}`)],
    [
      'every member missing, each named in order',
      ok({}),
      refused(
        `batchID: ${NOT_HEX}; batchTTL: expected a number; bucketDepth: expected a number; depth: expected a number; ` +
          `immutable: expected a boolean; owner: ${NOT_OWNER}; start: expected a number; value: expected an integer string`
      ),
    ],
    ['no batch ID, the depth a string and immutable null', ok({ ...GLOBAL, batchID: undefined, depth: '22', immutable: null }), refused(`batchID: ${NOT_HEX}; depth: expected a number; immutable: expected a boolean`)],
    ['a short owner', ok({ ...GLOBAL, owner: OWNER.slice(2) }), refused(`owner: ${NOT_OWNER}`)],
    ['an empty owner', ok({ ...GLOBAL, owner: '' }), refused(`owner: ${NOT_OWNER}`)],
    ['an owner of odd length', ok({ ...GLOBAL, owner: `${OWNER}a` }), refused(`owner: ${NOT_OWNER}`)],
    ['a batch ID that is not hex', ok({ ...GLOBAL, batchID: `zz${BATCH.slice(2)}` }), refused(`batchID: ${NOT_HEX}`)],
    ['a batch ID that is not hex and batchTTL a string: both named', ok({ ...GLOBAL, batchID: 'zz', batchTTL: '5' }), refused(`batchID: ${NOT_HEX}; batchTTL: expected a number`)],
    ['a value that is not an integer string', ok({ ...GLOBAL, value: '1.5' }), refused('value: expected an integer string')],
    ['a value as a number', ok({ ...GLOBAL, value: 5 }), refused('value: expected an integer string')],
    ['batchTTL as a string', ok({ ...GLOBAL, batchTTL: '5' }), refused('batchTTL: expected a number')],
    ['batchTTL as a string beside extra members, which go unnamed', ok({ ...GLOBAL, usable: 'x', batchTTL: '5' }), refused('batchTTL: expected a number')],
    ['batchTTL past a double (JSON 1e400)', { status: 200, body: JSON.stringify(GLOBAL).replace('864000', '1e400') }, refused('batchTTL: expected a number')],
    ['immutable as a number', ok({ ...GLOBAL, immutable: 1 }), refused('immutable: expected a boolean')],
    ['start as a boolean and bucketDepth null', ok({ ...GLOBAL, start: false, bucketDepth: null }), refused('bucketDepth: expected a number; start: expected a number')],
    ['an array', ok([GLOBAL]), refused('expected an object')],
    ['null', ok('null'), refused('expected an object')],
    ['a number', ok('5'), refused('expected an object')],
    ['an empty body', { status: 200, body: '' }, refused('expected an object')],
  ];
  test.each(cases)('%s', async (_name, answer, expected) => {
    answers.set(`/batches/${BATCH}`, answer);
    expect(await outcomeOf(() => reads.getGlobalBatch(BATCH))).toEqual(expected);
    expect(asked()).toEqual([`GET /batches/${BATCH}`]);
  });

  test.each([
    ['a 404 with the node’s JSON', { status: 404, body: { code: 404, message: 'batch not found' } }, failed('Not Found: {"code":404,"message":"batch not found"}', 404)],
    ['a 500 with text', { status: 500, body: 'internal failure' }, failed('Internal Server Error: internal failure', 500)],
    ['a 503 with nothing', { status: 503, body: '' }, failed('Service Unavailable', 503)],
    ['a dropped connection', { drop: true }, { error: DROPPED }],
  ])('%s: its text and status', async (_name, answer, expected) => {
    answers.set(`/batches/${BATCH}`, answer);
    expect(await outcomeOf(() => reads.getGlobalBatch(BATCH))).toEqual(expected);
  });

  test('a 2xx that is not JSON throws the parser’s text, with no status', async () => {
    answers.set(`/batches/${BATCH}`, { status: 200, body: '{"batchID":' });
    const { error } = await outcomeOf(() => reads.getGlobalBatch(BATCH));
    expect(error).toEqual({ class: Error, message: expect.stringContaining('JSON'), status: undefined });
  });

  test('an ID given with 0x and capitals asks for the lowercase hex; one that is not an ID dials nothing', async () => {
    answers.set(`/batches/${BATCH}`, { status: 200, body: GLOBAL });
    expect(await outcomeOf(() => reads.getGlobalBatch(`0x${BATCH.toUpperCase()}`))).toEqual({ value: GLOBAL });
    expect(asked()).toEqual([`GET /batches/${BATCH}`]);
    for (const id of ['ab', `${BATCH}ab`, `zz${BATCH.slice(2)}`, '', 5, null]) {
      await expect(reads.getGlobalBatch(id)).rejects.toThrow(new TypeError('Invalid batch ID'));
    }
    expect(asked()).toEqual([]);
  });
});

describe('GET /chainstate', () => {
  const ok = (body) => ({ status: 200, body });
  const refused = (issues) => failed(`The Swarm node's /chainstate reply is out of schema: ${issues}`);
  const cases = [
    ['the chain’s state', ok(CHAIN), { value: CHAIN_READ }],
    ['with minimumValidityBlocks', ok({ ...CHAIN, minimumValidityBlocks: 17280 }), { value: { ...CHAIN_READ, minimumValidityBlocks: 17280 } }],
    ['a price below the floor', ok({ ...CHAIN, currentPrice: '23999' }), { value: { ...CHAIN_READ, currentPrice: 24000 } }],
    ['a price that is not a number', ok({ ...CHAIN, currentPrice: 'abc' }), { value: { ...CHAIN_READ, currentPrice: 24000 } }],
    ['a fractional price', ok({ ...CHAIN, currentPrice: '24000.5' }), { value: { ...CHAIN_READ, currentPrice: 24000 } }],
    ['an empty price', ok({ ...CHAIN, currentPrice: '' }), { value: { ...CHAIN_READ, currentPrice: 24000 } }],
    ['extra members dropped', ok({ ...CHAIN, reserve: 3 }), { value: CHAIN_READ }],
    ['minimumValidityBlocks null', ok({ ...CHAIN, minimumValidityBlocks: null }), refused('minimumValidityBlocks: expected a number')],
    ['minimumValidityBlocks as a string', ok({ ...CHAIN, minimumValidityBlocks: '17280' }), refused('minimumValidityBlocks: expected a number')],
    ['a total that is not an integer string', ok({ ...CHAIN, totalAmount: 'x' }), refused('totalAmount: expected an integer string')],
    ['a total that is not an integer string and the block a string', ok({ ...CHAIN, block: '100', totalAmount: 'x' }), refused('block: expected a number; totalAmount: expected an integer string')],
    ['no chain tip', ok({ ...CHAIN, chainTip: undefined }), refused('chainTip: expected a number')],
    [
      'every member missing, each required one named in order',
      ok({}),
      refused('block: expected a number; chainTip: expected a number; totalAmount: expected an integer string; currentPrice: expected a string'),
    ],
    ['no total and the tip past a double (JSON 1e400)', { status: 200, body: JSON.stringify({ ...CHAIN, totalAmount: undefined }).replace('101', '1e400') }, refused('chainTip: expected a number; totalAmount: expected an integer string')],
    ['the block as a string', ok({ ...CHAIN, block: '100' }), refused('block: expected a number')],
    ['the block as a string beside an extra member, which goes unnamed', ok({ ...CHAIN, reserve: 'x', block: '100' }), refused('block: expected a number')],
    ['the price as a number', ok({ ...CHAIN, currentPrice: 28000 }), refused('currentPrice: expected a string')],
    ['the total as a number and the price null', ok({ ...CHAIN, totalAmount: 5, currentPrice: null }), refused('totalAmount: expected an integer string; currentPrice: expected a string')],
    ['an array', ok([CHAIN]), refused('expected an object')],
    ['a string', ok('"ok"'), refused('expected an object')],
    ['an empty body', { status: 200, body: '' }, refused('expected an object')],
  ];
  test.each(cases)('%s', async (_name, answer, expected) => {
    answers.set('/chainstate', answer);
    expect(await outcomeOf(() => reads.getChainState())).toEqual(expected);
    expect(asked()).toEqual(['GET /chainstate']);
  });

  test.each([
    ['a 503 with the node’s JSON', { status: 503, body: { code: 503, message: 'syncing' } }, failed('Service Unavailable: {"code":503,"message":"syncing"}', 503)],
    ['a 500 with pretty JSON, re-serialized', { status: 500, body: '{\n  "code": 500,\n  "message": "x"\n}' }, failed('Internal Server Error: {"code":500,"message":"x"}', 500)],
    ['a dropped connection', { drop: true }, { error: DROPPED }],
  ])('%s: its text and status', async (_name, answer, expected) => {
    answers.set('/chainstate', answer);
    expect(await outcomeOf(() => reads.getChainState())).toEqual(expected);
  });
});

describe('GET /bytes/<reference>: reachability', () => {
  test('the whole body, 2 MiB, read and dropped; an encrypted reference; an empty body', async () => {
    answers.set(`/bytes/${REFERENCE}`, { status: 200, raw: Buffer.alloc(2 * 1024 * 1024, 7) });
    expect(await outcomeOf(() => reads.verifyReachable(REFERENCE))).toEqual({ value: true });
    answers.set(`/bytes/${ENCRYPTED}`, { status: 200, raw: Buffer.from('x') });
    expect(await outcomeOf(() => reads.verifyReachable(`0x${ENCRYPTED.toUpperCase()}`))).toEqual({ value: true });
    answers.set(`/bytes/${REFERENCE}`, { status: 200, raw: Buffer.alloc(0) });
    expect(await outcomeOf(() => reads.verifyReachable(REFERENCE))).toEqual({ value: true });
    expect(asked()).toEqual([`GET /bytes/${REFERENCE}`, `GET /bytes/${ENCRYPTED}`, `GET /bytes/${REFERENCE}`]);
  });

  test('a body cut off midway is no retrieval', async () => {
    answers.set(`/bytes/${REFERENCE}`, { cut: true });
    const { error } = await outcomeOf(() => reads.verifyReachable(REFERENCE));
    expect(error).toMatchObject({ class: Error, status: undefined });
  });

  test.each([
    ['a 404 with the node’s JSON', { status: 404, body: { code: 404, message: 'Not Found' } }, failed('Not Found: {"code":404,"message":"Not Found"}', 404)],
    ['a 500 with text', { status: 500, body: 'retrieval failed' }, failed('Internal Server Error: retrieval failed', 500)],
    ['a dropped connection', { drop: true }, { error: DROPPED }],
  ])('%s: its text and status', async (_name, answer, expected) => {
    answers.set(`/bytes/${REFERENCE}`, answer);
    expect(await outcomeOf(() => reads.verifyReachable(REFERENCE))).toEqual(expected);
  });

  test('a reference that is not one dials nothing', async () => {
    await expect(reads.verifyReachable('ab')).rejects.toThrow('Invalid reference');
    expect(node.requests).toEqual([]);
  });

  test('without a node, nothing is dialled: getBee’s "Swarm node is not ready"', async () => {
    const url = mockNode.url;
    mockNode.url = null;
    try {
      await expect(reads.verifyReachable(REFERENCE)).rejects.toThrow('Swarm node is not ready');
      await expect(reads.getChainState()).rejects.toThrow('Swarm node is not ready');
    } finally {
      mockNode.url = url;
    }
    expect(node.requests).toEqual([]);
  });
});
