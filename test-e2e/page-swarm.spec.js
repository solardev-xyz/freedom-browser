// window.swarm's reads through main, in real Electron (freedom-core design
// 0011, step PRQ-7a; design 0015, SWM-7): `swarm_getCapabilities`,
// `swarm_readChunk`, `swarm_readData`, `swarm_readSingleOwnerChunk`,
// `swarm_readFeedEntry` and `swarm_listFeeds` go from the app's preload to
// main on `page:request`, and main sends them to freedom-cored
// (`swarm.request`, page-swarm-core.js) under the requester's attested key:
// the core answers for that key, from its own feed store (seeded on disk
// before the start, as the core's) and off a node (a fake Ant here, the
// harness runs none), with the answers its contract records
// (vectors/swarm.json's cases, named at each). The chrome's old path sees
// none of them, and the chrome has no route of its own to name a site on
// (`swarm:provider-execute` went with PRQ-7d).
// A DNS name over IPNS keeps its feed records through main's name binding
// until the name moves off its IPNS key; the permission-free reads answer on
// with no resolution.

const fs = require('fs');
const path = require('path');
const { computeAddress, keccak256, toUtf8Bytes } = require('ethers');
const { freedomPath } = require('../test/helpers/freedom-path');
const { test: base, expect } = require('./fixtures');

const repoRoot = path.resolve(__dirname, '..');

const DAPP = `bzz://${'d'.repeat(64)}`;
const KEYLESS = 'data:text/html,<!doctype html><title>keyless</title><h1>keyless</h1>';
const NAME = 'example.com';
const IPNS_KEY = 'k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8';
const OTHER_IPNS_KEY = 'k51qzi5uqu5dh71qgwangrt6r0nd4094i88nsady6qgd1dhjcyfsaqmpp143ab';
const NO_ADDRESS = { code: 4100, message: 'This page has no address to connect from yet', data: { reason: 'no_address' } };

// A site's feed record, as createFeed leaves it in the feed store: a named
// feed's topic is the hash of `<key>/<name>`, which a read by name derives
// again (vectors/swarm.json's feeds), its owner the record's. The owner is
// a test key's address: the latest entry is a chunk that key signed, which
// the core checks against the owner (cored 0.45, core #660).
const OWNER_KEY = `0x${'5a'.repeat(32)}`;
const OWNER = computeAddress(OWNER_KEY).toLowerCase();
const topicOf = (key, name) => keccak256(toUtf8Bytes(`${key}/${name}`)).slice(2);
const MANIFEST = 'e'.repeat(64);
const CREATED_AT = 1767225560123;
/** `key`'s `chat` record, as swarm_listFeeds lists it. */
const chatOf = (key) => ({
  name: 'chat',
  topic: topicOf(key, 'chat'),
  owner: OWNER,
  manifestReference: MANIFEST,
  bzzUrl: `bzz://${MANIFEST}`,
  createdAt: CREATED_AT,
  lastUpdated: null,
  lastReference: null,
});
// The feed's latest entry: its index, from the node's `/feeds/<owner>/<topic>`
// headers, and its payload, the entry's own chunk at that index.
const LATEST = { payload: 'the latest', index: 7 };
/** A feed entry's identifier: keccak256(topic ‖ index, 8 bytes big-endian). */
const entryIdentifier = (topic, index) => {
  const at = Buffer.alloc(8);
  at.writeBigUInt64BE(BigInt(index));
  return keccak256(Buffer.concat([Buffer.from(topic, 'hex'), at])).slice(2);
};

/**
 * The feed store the core opens (swarm-feeds.json, version 2): the DApp's
 * and the name's records, each `chat` under the Bee wallet identity.
 */
const feedsFile = () => ({
  version: 2,
  nextPublisherKeyIndex: 0,
  origins: Object.fromEntries(
    [DAPP, NAME].map((key) => [
      key,
      {
        activeIdentityId: 'bee-wallet',
        identities: {
          'bee-wallet': {
            id: 'bee-wallet',
            mode: 'bee-wallet',
            publisherKeyIndex: null,
            walletIndex: null,
            label: 'Bee wallet identity',
            createdAt: CREATED_AT - 10_000,
            lastUsedAt: null,
          },
        },
        feedGranted: true,
        grantedAt: CREATED_AT - 10_000,
        feeds: {
          chat: {
            topic: topicOf(key, 'chat'),
            owner: OWNER,
            manifestReference: MANIFEST,
            identityId: 'bee-wallet',
            createdAt: CREATED_AT,
            lastUpdated: null,
            lastReference: null,
          },
        },
      },
    ])
  ),
});

// The feed store is the core's, which main never writes: it is seeded on
// disk before the app (and with it freedom-cored) starts.
const test = base.extend({
  userDataDir: async ({ userDataDir }, use) => {
    fs.writeFileSync(freedomPath(userDataDir, 'swarm-feeds.json'), JSON.stringify(feedsFile(), null, 2), 'utf-8');
    await use(userDataDir);
  },
});

test.use({
  seedSettings: {
    enableIdentityWallet: true,
    startAntAtLaunch: false,
    startIpfsAtLaunch: false,
    startRadicleAtLaunch: false,
    enableRadicleIntegration: false,
  },
});

const page = (title) => ({
  contentType: 'text/html; charset=utf-8',
  body: `<!doctype html><title>${title}</title><h1>${title}</h1>`,
});

/**
 * A fake Ant in main: `/node` answers, `/chunks/<ref>` serves one real
 * content-addressed chunk and the seeded feed's latest entry (a single-owner
 * chunk the owner's key signed, at keccak256(topic ‖ index) under the
 * owner), and `/feeds/<owner>/<topic>` answers that entry's index. Returns
 * the content chunk's reference and payload.
 */
const startFakeAnt = (electronApp) =>
  electronApp.evaluate(async (_electron, args) => {
    const load = process.mainModule.require;
    const http = load('http');
    const { makeContentAddressedChunk, makeSingleOwnerChunk } = load(`${args.root}/node_modules/@ethersphere/core-sdk`);
    const payload = 'hello from a swarm chunk';
    const chunk = makeContentAddressedChunk(new TextEncoder().encode(payload));
    const reference = chunk.address.toHex();
    const hex16 = (n) => n.toString(16).padStart(16, '0');
    const entry = makeSingleOwnerChunk(
      makeContentAddressedChunk(new TextEncoder().encode(args.latest.payload)),
      args.identifier,
      BigInt(args.ownerKey)
    );
    const entryAddress = entry.address.toHex();
    const requests = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      if (req.method === 'GET' && url.pathname === '/node') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ beeMode: 'light' }));
      }
      if (req.method === 'GET' && url.pathname === `/chunks/${reference}`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(Buffer.from(chunk.data));
      }
      if (req.method === 'GET' && url.pathname === `/chunks/${entryAddress}`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(Buffer.from(entry.data));
      }
      if (req.method === 'GET' && url.pathname === `/feeds/${args.owner}/${args.topic}`) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'swarm-feed-index': hex16(args.latest.index),
          'swarm-feed-index-next': hex16(args.latest.index + 1),
        });
        return res.end(Buffer.from(args.latest.payload));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ code: 404, message: 'Not Found' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    globalThis.__fakeAnt = server;
    globalThis.__antRequests = requests;
    load(`${args.root}/src/main/service-registry`).updateService('ant', { api: `http://127.0.0.1:${server.address().port}` });
    return { reference, payload };
  }, {
    root: repoRoot,
    owner: OWNER.slice(2),
    ownerKey: OWNER_KEY,
    topic: topicOf(DAPP, 'chat'),
    identifier: entryIdentifier(topicOf(DAPP, 'chat'), LATEST.index),
    latest: LATEST,
  });

const stopFakeAnt = (electronApp) => electronApp.evaluate(() => globalThis.__fakeAnt?.close());
/** The node's requests, `<method> <path><query>`, in order. */
const antRequests = (electronApp) => electronApp.evaluate(() => globalThis.__antRequests.slice());

function inTab(win, url, script) {
  return win.evaluate(
    async ({ u, js }) => {
      const wv = [...document.querySelectorAll('webview')].find((w) => {
        try {
          return w.getURL().startsWith(u);
        } catch {
          return false;
        }
      });
      if (!wv) return { missing: true };
      try {
        return await wv.executeJavaScript(js);
      } catch (err) {
        return { thrown: String(err?.message || err) };
      }
    },
    { u: url, js: script }
  );
}

/** A page's Swarm request, as the page sees its outcome. */
const ask = (win, url, method, params = {}) =>
  inTab(
    win,
    url,
    `window.swarm.request({ method: ${JSON.stringify(method)}, params: ${JSON.stringify(params)} })
      .then((ok) => ({ ok }), (e) => ({ code: e?.code, message: String(e?.message || e), data: e?.data }))`
  );

/** The webview that shows `url` (a prefix of its URL), or null. */
const guestOf = (win, url) =>
  win.evaluate((u) => {
    const wv = [...document.querySelectorAll('webview')].find((w) => {
      try {
        return w.getURL().startsWith(u);
      } catch {
        return false;
      }
    });
    return wv ? wv.getWebContentsId() : null;
  }, url);

const trace = (electronApp) => electronApp.evaluate(() => globalThis.__FREEDOM_TEST_PAGE_REQUESTS__.trace.slice());

/** Count every Swarm request a page sends the chrome on the old path, in every tab. */
const watchOldPath = (win) =>
  win.evaluate(() => {
    window.__oldPath = window.__oldPath || [];
    for (const wv of document.querySelectorAll('webview')) {
      if (wv.__watched) continue;
      wv.__watched = true;
      wv.addEventListener('ipc-message', (event) => {
        if (event.channel === 'swarm:provider-request') window.__oldPath.push(event.args[0]?.method);
      });
    }
  });
const oldPath = (win) => win.evaluate(() => window.__oldPath.slice());

async function openIn(win, url, ready = url) {
  const address = win.locator('[data-test="address-input"]');
  await address.click();
  await address.fill(url);
  await address.press('Enter');
  await expect
    .poll(() => inTab(win, ready, 'Boolean(window.swarm?.request) && document.readyState === "complete"'), {
      timeout: 30_000,
      message: `waiting for ${url} to load`,
    })
    .toBe(true);
}

async function newTab(win, electronApp, url, ready = url) {
  const before = new Set(await win.evaluate(() => [...document.querySelectorAll('webview')].map((w) => w.getWebContentsId())));
  await win.locator('[data-test="new-tab-btn"]').click();
  let id = null;
  await expect
    .poll(async () => {
      id = await win.evaluate(() => document.querySelector('webview:not(.hidden)')?.getWebContentsId() ?? null);
      return id !== null && !before.has(id);
    })
    .toBe(true);
  await electronApp.evaluate(({ webContents }, args) => {
    webContents.fromId(args.id).loadURL(args.url).catch(() => {});
  }, { id, url });
  await expect
    .poll(() => inTab(win, ready, 'Boolean(window.swarm?.request) && document.readyState === "complete"'), {
      timeout: 30_000,
      message: `waiting for ${url} to load`,
    })
    .toBe(true);
  return id;
}

test.afterEach(async ({ electronApp }) => {
  await stopFakeAnt(electronApp);
});

test('Swarm\'s reads go to main, under the page\'s attested key, and the chrome\'s route refuses them (0011 PRQ-7a)', async ({
  electronApp,
  window: win,
  harness,
}) => {
  test.setTimeout(120_000);
  await harness.setContentFixture(`${DAPP}/`, page('dapp'));
  const { reference, payload } = await startFakeAnt(electronApp);

  await openIn(win, `${DAPP}/`);
  await watchOldPath(win);

  // A real chunk off the node, with no grant.
  const chunk = await ask(win, DAPP, 'swarm_readChunk', { reference });
  expect(chunk).toEqual({ ok: { data: Buffer.from(payload).toString('base64'), encoding: 'base64', span: payload.length } });
  // The page's own feed records, read under its key.
  expect(await ask(win, DAPP, 'swarm_listFeeds')).toEqual({ ok: [chatOf(DAPP)] });
  // Each of the six answers as the core's contract has it for this page's
  // key, from this node and these records: the vectors' case named beside
  // each, with this world's values.
  const missing = 'f'.repeat(64);
  const notFound = (message) => ({ code: -32602, message, data: { reason: 'chunk_not_found' } });
  const calls = [
    // capabilities-not-connected: a site with no grant.
    [
      'swarm_getCapabilities',
      {},
      {
        ok: {
          specVersion: '1.0',
          canPublish: false,
          reason: 'not-connected',
          publisherIdentityModes: ['app-scoped', 'bee-wallet'],
          storageOwnerModes: ['bee-wallet'],
          features: ['messaging', 'encryption-key', 'storage'],
          // `pssHistory` is the vectors' `true` only on Freedom's own antd
          // (main's #1162); this world's node is the harness's, so false.
          extensions: {
            publisherSigning: true,
            encryptionKey: true,
            pageSignedSingleOwnerChunks: true,
            actShares: true,
            pssHistory: false,
          },
          limits: {
            maxDataBytes: 10485760,
            maxFilesBytes: 52428800,
            maxFileCount: 100,
            maxPathBytes: 100,
            maxChunkPayloadBytes: 4096,
            maxMessageBytes: 4000,
            maxTargetDepth: 3,
            maxSubscriptions: 32,
            maxSharedSecretKeys: 256,
            maxStorageBatchesPerOrigin: 16,
          },
        },
      },
    ],
    // read-chunk-found-anonymous, read-chunk-not-found, read-data-not-found
    // and read-soc-not-found.
    ['swarm_readChunk', { reference }, chunk],
    ['swarm_readChunk', { reference: missing }, notFound(`Chunk not found: ${missing}`)],
    ['swarm_readData', { reference: missing }, notFound(`Data not found: ${missing}`)],
    ['swarm_readSingleOwnerChunk', { address: missing }, notFound('Single Owner Chunk not found')],
    // read-feed-latest: the record's topic and owner, the node's latest entry.
    [
      'swarm_readFeedEntry',
      { name: 'chat' },
      { ok: { data: Buffer.from(LATEST.payload).toString('base64'), encoding: 'base64', index: LATEST.index, nextIndex: LATEST.index + 1 } },
    ],
    // read-feed-name-feed-not-found.
    [
      'swarm_readFeedEntry',
      { name: 'missing' },
      { code: -32602, message: 'Feed not found: missing. Create it first or provide owner explicitly.', data: { reason: 'feed_not_found' } },
    ],
    // list-feeds-two's shape, for this site's one record.
    ['swarm_listFeeds', {}, { ok: [chatOf(DAPP)] }],
  ];
  for (const [method, params, expected] of calls) {
    expect({ method, params, answer: await ask(win, DAPP, method, params) }).toEqual({ method, params, answer: expected });
  }
  // The feed read went to the node once, for the record's owner and the
  // name's topic; a feed with no record, never.
  expect((await antRequests(electronApp)).filter((r) => r.includes('/feeds/'))).toEqual([
    `GET /feeds/${OWNER.slice(2)}/${topicOf(DAPP, 'chat')}`,
  ]);

  // A keyless page reads chunks, and is refused what uses a key.
  const keylessId = await newTab(win, electronApp, KEYLESS, 'data:');
  await watchOldPath(win);
  expect((await ask(win, 'data:', 'swarm_readChunk', { reference })).ok).toEqual(chunk.ok);
  for (const method of ['swarm_getCapabilities', 'swarm_listFeeds', 'swarm_readFeedEntry']) {
    expect({ method, answer: await ask(win, 'data:', method, { name: 'chat' }) }).toEqual({ method, answer: NO_ADDRESS });
  }

  // Main answered every one, for the guest that asked; the chrome's old path
  // saw none.
  const recorded = (await trace(electronApp)).filter((e) => e.kind === 'recorded' && e.provider === 'swarm');
  const byGuest = (id) => [...new Set(recorded.filter((e) => e.guest === id).map((e) => e.method))].sort();
  expect(byGuest(await guestOf(win, DAPP))).toEqual(
    ['swarm_getCapabilities', 'swarm_listFeeds', 'swarm_readChunk', 'swarm_readData', 'swarm_readFeedEntry', 'swarm_readSingleOwnerChunk']
  );
  expect(byGuest(keylessId)).toEqual(['swarm_getCapabilities', 'swarm_listFeeds', 'swarm_readChunk', 'swarm_readFeedEntry']);
  expect(await oldPath(win)).toEqual([]);

  // A forged chrome origin: the chrome has no route to name a site on
  // (swarm:provider-execute is gone, PRQ-7d), so it can't ask for these as
  // the page or any other site.
  expect(await win.evaluate(() => typeof window.swarmProvider)).toBe('undefined');
  expect(await electronApp.evaluate(({ ipcMain }) => {
    try {
      ipcMain.handle('swarm:provider-execute', () => null);
      ipcMain.removeHandler('swarm:provider-execute');
      return 'free';
    } catch {
      return 'taken';
    }
  })).toBe('free');
  await win.screenshot({ path: test.info().outputPath('page-swarm-reads.png') });
});

test('a DNS name over IPNS: its feed records answer until the name moves off its key, then nothing; the reads answer with no resolution (0011 PRQ-7a)', async ({
  electronApp,
  window: win,
  harness,
}) => {
  test.setTimeout(120_000);
  const { reference } = await startFakeAnt(electronApp);
  // Main resolves the bound name itself; the harness stands in for ENS.
  await electronApp.evaluate((_electron, args) => {
    globalThis.__names = { [args.name]: args.key };
    globalThis.__resolved = [];
    globalThis.__FREEDOM_TEST_PAGE_REQUESTS__.setResolveName(async (name) => {
      globalThis.__resolved.push(name);
      const decoded = globalThis.__names[name];
      return decoded ? { type: 'ok', protocol: 'ipns', decoded } : { type: 'not_found' };
    });
  }, { name: NAME, key: IPNS_KEY });
  // The chrome's own resolution, which loads the key.
  await harness.setEnsFixture(NAME, {
    type: 'ok',
    name: NAME,
    protocol: 'ipns',
    decoded: IPNS_KEY,
    uri: `ipns://${IPNS_KEY}`,
    trust: { level: 'verified', queried: ['a.test', 'b.test'], agreed: ['a.test', 'b.test'] },
  });
  await harness.setContentFixture(`ipns://${IPNS_KEY}/`, page('named'));
  // The name's feed records are kept under the name (feedsFile).

  await openIn(win, `ens://${NAME}`, `ipns://${IPNS_KEY}`);
  await watchOldPath(win);
  const guest = await guestOf(win, `ipns://${IPNS_KEY}`);
  expect((await trace(electronApp)).filter((e) => e.kind === 'bind-name' && e.guest === guest).map((e) => e.ok)).toContain(true);
  const url = `ipns://${IPNS_KEY}`;
  const resolved = () => electronApp.evaluate(() => globalThis.__resolved.slice());

  expect(await ask(win, url, 'swarm_listFeeds')).toEqual({ ok: [chatOf(NAME)] });
  expect(await resolved()).toContain(NAME);

  // The name moves to other content.
  await electronApp.evaluate((_electron, key) => {
    globalThis.__names['example.com'] = key;
    globalThis.__resolved = [];
  }, OTHER_IPNS_KEY);

  // The permission-free reads answer on, resolving nothing.
  expect((await ask(win, url, 'swarm_readChunk', { reference })).ok).toMatchObject({ encoding: 'base64' });
  expect(await resolved()).toEqual([]);

  // listFeeds checks the name, finds it moved, and reads nothing.
  expect(await ask(win, url, 'swarm_listFeeds')).toEqual(NO_ADDRESS);
  expect(await resolved()).toEqual([NAME]);
  // The binding has ended: the page is keyless now, and resolves nothing.
  expect(await ask(win, url, 'swarm_readFeedEntry', { name: 'chat' })).toEqual(NO_ADDRESS);
  expect(await ask(win, url, 'swarm_getCapabilities')).toEqual(NO_ADDRESS);
  expect((await ask(win, url, 'swarm_readChunk', { reference })).ok).toMatchObject({ encoding: 'base64' });
  expect(await resolved()).toEqual([NAME]);
  expect(await oldPath(win)).toEqual([]);
});
