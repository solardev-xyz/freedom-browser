// A fake antd and the real publish setup service wired against it, shared by
// the publish setup specs. The harness runs no node: `startFakeAnt` serves the
// antd routes the setup service reads from an HTTP server inside the main
// process (`globalThis.__fakeAnt.state` is what it answers), and
// `wireRealService` replaces the harness's setup IPC handlers with the real
// service (`globalThis.__publishSetup`) probing it. Dispose both in the
// spec's afterEach (`__publishSetup.dispose()`, `__fakeAnt.server.close()`).
// A buy (`POST /v0/storage/buy`) is recorded in `state.buys` and lists its
// batch as usable; `state.funded` makes the quotes say the wallet holds
// enough.

const WALLET = '0x' + 'cd'.repeat(20);

async function startFakeAnt(electronApp) {
  return electronApp.evaluate(async (_e, wallet) => {
    const http = process.mainModule.require('http');
    const state = { stamps: [], health: { status: 'ok', version: 'antd/v0.5.81', chainReady: true }, funded: false, buys: [] };
    const quote = (depth, days) => ({
      depth,
      days,
      amountPerChunk: '65318400',
      planCostPlur: '68491306598400',
      settlementDepositPlur: '0',
      walletAddress: wallet,
      walletBzzPlur: '0',
      walletXdaiWei: state.funded ? '447000000000000000' : '0',
      bzzToAcquirePlur: '68491306598400',
      swapInputWei: '432000000000000000',
      gasReserveWei: '15000000000000000',
      xdaiRequiredWei: '447000000000000000',
      xdaiToSendWei: state.funded ? '0' : '447000000000000000',
      sufficientFunds: state.funded,
    });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const send = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      switch (`${req.method} ${url.pathname}`) {
        case 'GET /health':
          return send(200, state.health);
        case 'GET /node':
          return send(200, { beeMode: 'light' });
        case 'GET /readiness':
          return send(200, { status: 'ready' });
        case 'GET /stamps':
          return send(200, { stamps: state.stamps });
        case 'GET /addresses':
          return send(200, { ethereum: wallet });
        case 'GET /v0/storage/quote':
          return send(
            200,
            quote(Number(url.searchParams.get('depth')), Number(url.searchParams.get('days')))
          );
        case 'POST /v0/storage/buy': {
          const batchID = 'ee'.repeat(32);
          state.buys.push(Object.fromEntries(url.searchParams));
          state.stamps = [{ batchID, usable: true, utilization: 0, depth: 20, bucketDepth: 16, amount: '65318400', batchTTL: 2_592_000 }];
          return send(201, { batchID });
        }
        case 'GET /v0/settlement/deposit':
          // An Ant with the storage routes; no chequebook yet, said as Ant
          // v0.5.81's deposit route says it: an explicit null (#1571).
          return send(200, {
            chequebook: null,
            walletAddress: wallet,
            walletBzzPlur: '0',
            // The same wallet the quotes read (a purchase's own deposit read
            // is an observation of it too).
            walletXdaiWei: state.funded ? '447000000000000000' : '0',
            depositPlur: '0',
            needsTopUp: false,
          });
        default:
          return send(404, { code: 404, message: 'Not Found' });
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    globalThis.__fakeAnt = { server, state };
    const url = `http://127.0.0.1:${server.address().port}`;
    process.mainModule.require('./src/main/service-registry').updateService('ant', { api: url });
    return url;
  }, WALLET);
}

// The real service. `txCount` is the node wallet's transaction count on
// Gnosis Chain, which only the fallback (no `walletScan`) reads.
async function wireRealService(electronApp, { txCount = 7 } = {}) {
  await electronApp.evaluate(({ ipcMain, BrowserWindow }, { count, wallet }) => {
    const load = process.mainModule.require;
    const { createPublishSetupService } = load('./src/main/swarm/publish-setup-service');
    const setup = createPublishSetupService({
      getNodeStatus: () => ({ status: 'running', error: null }),
      getRegistryMode: () => 'bundled',
      restartNode: async () => {},
      // The fake node runs on the identity's own Bee wallet (#1571).
      readOwnNodeWallet: async () => wallet,
      getWalletTxCount: async () => count,
      // advanceClock() moves this, for the stalled-scan bound.
      now: () => Date.now() + (globalThis.__clockOffset || 0),
      // The postage contract's rate read right before a buy pays (#1571
      // round 60), with no chain here: the fake node's rate (its 30 days
      // at 65,318,400 per chunk), and no minimum.
      readPostageFloor: async () => ({ minimum: 0n, price: 126n }),
      publish: (state) => {
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send('swarm:setup-state', state);
        }
      },
    });
    globalThis.__publishSetup = setup;
    const replace = (channel, handler) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, handler);
    };
    replace('swarm:setup-get-state', async () => {
      await setup.ensureFresh(0);
      return setup.getState();
    });
    // As main's handler: a fresh watch answers after the account was read again.
    replace('swarm:setup-watch', async (_e, surface, on, opts) => {
      const fresh = on === true && opts?.fresh === true;
      const watched = setup.watch(`fake:${surface}`, on === true, { fresh });
      if (fresh) await watched;
      return setup.getState();
    });
    replace('swarm:setup-get-plans', () => setup.getPlans());
    // The window that chose a purchase approves it in its approvals panel.
    replace('swarm:setup-arm', (event, request) => setup.arm(request, { sender: event.sender }));
    replace('swarm:setup-cancel', (_e, opId) => setup.cancel(Number.isInteger(opId) ? opId : null));
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('ant:statusUpdate', { status: 'running' });
    }
  }, { count: txCount, wallet: WALLET });
}

module.exports = { WALLET, startFakeAnt, wireRealService };
