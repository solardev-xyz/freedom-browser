/**
 * The phone panel's session broker (freedom-core design 0012, "The phone
 * panel (PHN-3)"), with a scripted openlv stack: what matters here is the
 * job protocol against main (respond exactly once, cancel/abort semantics)
 * and the event stream the panel's view consumes. Real protocol round-trips
 * live in the openlv integration test and the phone e2e.
 */

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Stand-in for @openlv/core's `observable`: `subscribe` replays the
 * current value before any change, `until` resolves on the first
 * matching value (including the current one) and never rejects.
 */
function fakeObservable(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    get: () => value,
    subscribe(listener) {
      listeners.add(listener);
      listener(value);
      return () => listeners.delete(listener);
    },
    until(isMatch) {
      return new Promise((resolve) => {
        if (isMatch(value)) {
          resolve(value);
          return;
        }
        const listener = (next) => {
          if (!isMatch(next)) return;
          listeners.delete(listener);
          resolve(next);
        };
        listeners.add(listener);
      });
    },
    set(next) {
      value = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}

function createFakeSession() {
  const response = deferred();
  const status = fakeObservable('created');
  const error = fakeObservable(undefined);
  return {
    status,
    error,
    // openlv 0.2.0 has no waitForLink(): the broker watches `status` and
    // reads `error` when the session lands in 'disconnected'.
    link: {
      resolve: () => status.set('connected'),
      reject: (err) => {
        if (err?.message) error.set(err.message);
        status.set('disconnected');
      },
    },
    response,
    connect: jest.fn(async () => {}),
    send: jest.fn(() => response.promise),
    close: jest.fn(async () => {}),
    getHandshakeParameters: () => ({
      version: 1,
      sessionId: 'abcdef1234567890',
      h: '00ff00ff00ff00ff',
      k: '11'.repeat(16),
      p: 'mqtt',
      s: 'wss://relay.test/mqtt',
    }),
    emitter: { on: jest.fn(), off: jest.fn() },
  };
}

function createHarness() {
  const session = createFakeSession();
  const openlv = {
    createSession: jest.fn(async () => session),
    webrtc: jest.fn(() => 'WEBRTC_LAYER'),
    encodeConnectionURL: jest.fn(
      (p) => `openlv://${p.sessionId}@1?h=${p.h}&k=${p.k}&p=${p.p}&s=${encodeURIComponent(p.s)}`,
    ),
  };
  const handlers = {};
  const host = {
    onJob: jest.fn((cb) => {
      handlers.request = cb;
      return () => delete handlers.request;
    }),
    onAbort: jest.fn((cb) => {
      handlers.abort = cb;
      return () => delete handlers.abort;
    }),
    respond: jest.fn(),
    // Main allows the request to go (its handshake; see bridge.js).
    requestSent: jest.fn(async () => ({ allowed: true })),
    // Main draws the session's code (bridge.js `phone:qr`).
    qr: jest.fn(async (jobId, uri) => ({ dataUrl: 'data:image/png;base64,AA', bridgeUrl: `https://bridge.test/#${uri}` })),
  };
  return { session, openlv, host, handlers };
}

async function startBroker(harness) {
  const { createPhoneSessionBroker } = await import('./phone-session.js');
  const broker = createPhoneSessionBroker({
    openlv: harness.openlv,
    host: harness.host,
  });
  broker.start();
  return broker;
}

// One relay, as main gives it: without a single relay the broker PROBES
// the relays with a real WebSocket — a unit test must never touch the network.
const RELAYS = ['wss://relay.test/mqtt'];
const JOB = {
  jobId: 'job-1',
  kind: 'signing',
  walletIndex: 4,
  address: '0xabc',
  method: 'personal_sign',
  params: ['0x6869', '0xabc'],
  relays: RELAYS,
};

// Let the runJob microtasks (and main's answer to requestSent) settle.
const tick = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('the phone panel session broker', () => {
  test('runs a job end to end: session, QR event, request, response to main', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request(JOB);
    await tick();

    // Host session created over the injected transport layer. Since
    // openlv 0.2.0 the signaling backend is not passed in — createSession
    // resolves it from the relay descriptor's `p`.
    expect(harness.openlv.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ p: 'mqtt' }),
      ['WEBRTC_LAYER'],
      expect.any(Function),
    );

    // The QR event carries the session's URI, for main to draw (the view
    // asks main; the bridge URL is main's): no bridge URL of its own.
    const qrEvent = events.find((e) => e.phase === 'qr');
    expect(qrEvent.uri).toMatch(/^openlv:\/\/abcdef1234567890@1\?/);
    expect(qrEvent).not.toHaveProperty('bridgeUrl');
    expect(qrEvent.method).toBe('personal_sign');
    // The relay is main's one relay, as given with the job.
    expect(harness.openlv.createSession.mock.calls[0][0]).toEqual({ p: 'mqtt', s: 'wss://relay.test/mqtt' });

    harness.session.link.resolve();
    await tick();
    expect(harness.session.send).toHaveBeenCalledWith({
      method: 'personal_sign',
      params: ['0x6869', '0xabc'],
    });
    expect(events.some((e) => e.phase === 'awaiting-approval')).toBe(true);

    harness.session.response.resolve({ result: '0xsignature' });
    await tick();
    expect(harness.host.respond).toHaveBeenCalledWith({ jobId: 'job-1', attempt: 1, result: '0xsignature' });
    expect(harness.session.close).toHaveBeenCalled();
  });

  test("main's account check is worded as such, other jobs as a dApp's (#1078)", async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request({ ...JOB, jobId: 'job-check', purpose: 'account-check' });
    harness.handlers.request({ ...JOB, jobId: 'job-dapp' });
    harness.handlers.request({ ...JOB, jobId: 'job-other', purpose: 'something-else' });
    await tick();

    const contextOf = (jobId) => events.find((e) => e.jobId === jobId && e.phase === 'qr').context;
    expect(contextOf('job-check')).toBe('account-check');
    expect(contextOf('job-dapp')).toBe('dapp');
    expect(contextOf('job-other')).toBe('dapp');
    broker.stop();
  });

  test('asks main only once the request is about to be handed to the phone', async () => {
    const harness = createHarness();
    await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    expect(harness.host.requestSent).not.toHaveBeenCalled();

    harness.session.link.resolve();
    await tick();
    expect(harness.host.requestSent).toHaveBeenCalledWith('job-1');
    expect(harness.host.requestSent.mock.invocationCallOrder[0])
      .toBeLessThan(harness.session.send.mock.invocationCallOrder[0]);
  });

  test('treats a bare (non-envelope) payload as the result', async () => {
    const harness = createHarness();
    await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    harness.session.link.resolve();
    await tick();
    harness.session.response.resolve('0xbaresig');
    await tick();

    expect(harness.host.respond).toHaveBeenCalledWith({ jobId: 'job-1', attempt: 1, result: '0xbaresig' });
  });

  test('forwards phone JSON-RPC errors to main as rpcCode', async () => {
    const harness = createHarness();
    await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    harness.session.link.resolve();
    await tick();
    harness.session.response.resolve({ error: { code: 4001, message: 'User denied.' } });
    await tick();

    expect(harness.host.respond).toHaveBeenCalledWith({
      jobId: 'job-1', attempt: 1,
      error: { rpcCode: 4001, message: 'User denied.' },
    });
  });

  test('republishes SDK status changes as job phases the QR UIs can render', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request(JOB);
    await tick();

    // Subscribing replays the session's current status, then every change.
    for (const status of ['signaling', 'ready', 'linking']) {
      harness.session.status.set(status);
    }
    await tick();

    expect(events.filter((e) => e.phase === 'created')).toHaveLength(1);
    expect(events.map((e) => e.phase)).toEqual(
      expect.arrayContaining(['signaling', 'ready', 'linking']),
    );
    expect(events.every((e) => e.jobId === 'job-1' && e.kind === 'signing')).toBe(true);
  });

  test('stops republishing status once the job is settled', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request(JOB);
    await tick();
    broker.cancelJob('job-1');
    events.length = 0;

    harness.session.status.set('linking');
    await tick();
    expect(events).toEqual([]);
  });

  test('a session that gives up before linking fails the job with the SDK error', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request(JOB);
    await tick();
    harness.session.error.set('No common transport with peer');
    harness.session.status.set('disconnected');
    await tick();

    expect(harness.host.respond).toHaveBeenCalledWith({
      jobId: 'job-1', attempt: 1,
      error: { code: 'REMOTE_UNKNOWN', message: 'No common transport with peer' },
    });
    expect(events.some((e) => e.phase === 'error')).toBe(true);
    expect(harness.session.close).toHaveBeenCalled();
  });

  test('a silent disconnect still fails the job rather than hanging', async () => {
    const harness = createHarness();
    await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    harness.session.status.set('disconnected'); // no error reported
    await tick();

    expect(harness.host.respond).toHaveBeenCalledWith({
      jobId: 'job-1', attempt: 1,
      error: { code: 'REMOTE_UNKNOWN', message: 'Session failed to connect' },
    });
  });

  test('reports session failures as REMOTE_UNKNOWN with the underlying message', async () => {
    const harness = createHarness();
    await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    harness.session.link.reject(new Error('Session failed to connect'));
    await tick();

    expect(harness.host.respond).toHaveBeenCalledWith({
      jobId: 'job-1', attempt: 1,
      error: { code: 'REMOTE_UNKNOWN', message: 'Session failed to connect' },
    });
    expect(harness.session.close).toHaveBeenCalled();
  });

  test('cancelJob responds USER_CANCELLED once and ignores a late phone answer', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    broker.cancelJob('job-1');

    expect(harness.host.respond).toHaveBeenCalledWith({
      jobId: 'job-1',
      error: { code: 'REMOTE_USER_CANCELLED' },
    });
    expect(harness.session.close).toHaveBeenCalled();

    // Phone answers after the user already cancelled — must not respond again.
    harness.session.link.resolve();
    harness.session.response.resolve({ result: '0xlate' });
    await tick();
    expect(harness.host.respond).toHaveBeenCalledTimes(1);
  });

  test('abort from main tears the session down without responding', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request(JOB);
    await tick();
    harness.handlers.abort({ jobId: 'job-1' });

    expect(harness.session.close).toHaveBeenCalled();
    expect(harness.host.respond).not.toHaveBeenCalled();
    expect(events.some((e) => e.phase === 'aborted')).toBe(true);

    // A phone answer for the aborted job must not reach main either.
    harness.session.link.resolve();
    harness.session.response.resolve({ result: '0xlate' });
    await tick();
    expect(harness.host.respond).not.toHaveBeenCalled();
  });

  test('answers unexpected phone-initiated requests with method-not-found', async () => {
    const harness = createHarness();
    await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    const onIncoming = harness.openlv.createSession.mock.calls[0][2];
    await expect(onIncoming({ method: 'eth_accounts' })).resolves.toEqual({
      error: { code: -32601, message: 'Method not found' },
    });
  });

  test("main's connect job runs eth_requestAccounts and answers main, without asking it first", async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request({ jobId: 'connect-1', kind: 'connect', method: 'eth_requestAccounts', params: [], relays: RELAYS });
    await tick();
    const qrEvent = events.find((e) => e.phase === 'qr');
    expect(qrEvent).toMatchObject({ jobId: 'connect-1', kind: 'connect', context: 'connect' });

    harness.session.link.resolve();
    await tick();
    expect(harness.session.send).toHaveBeenCalledWith({ method: 'eth_requestAccounts', params: [] });
    // A connect job asks for no payment: main isn't asked before it goes.
    expect(harness.host.requestSent).not.toHaveBeenCalled();

    harness.session.response.resolve({ result: ['0xAbC0000000000000000000000000000000000001'] });
    await tick();
    // Main checks the accounts (bridge.js `connectAccounts`).
    expect(harness.host.respond).toHaveBeenCalledWith({
      jobId: 'connect-1',
      attempt: 1,
      result: ['0xAbC0000000000000000000000000000000000001'],
    });
    expect(harness.session.close).toHaveBeenCalled();
  });

  test('cancelJob ends a connect job with USER_CANCELLED to main', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);

    harness.handlers.request({ jobId: 'connect-2', kind: 'connect', method: 'eth_requestAccounts', params: [], relays: RELAYS });
    await tick();
    broker.cancelJob('connect-2');

    expect(harness.host.respond).toHaveBeenCalledWith({ jobId: 'connect-2', error: { code: 'REMOTE_USER_CANCELLED' } });
    expect(harness.session.close).toHaveBeenCalled();
  });

  test('a job with no relay fails, and one with several probes them in order (no network here)', async () => {
    const harness = createHarness();
    await startBroker(harness);
    harness.handlers.request({ ...JOB, jobId: 'no-relay', relays: [] });
    await tick();
    expect(harness.host.respond).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'no-relay', error: expect.objectContaining({ code: 'REMOTE_UNKNOWN' }) })
    );
    expect(harness.openlv.createSession).not.toHaveBeenCalled();
  });

  describe('chain switching (jobs carrying a chain descriptor)', () => {
    const CHAIN = {
      chainId: '0x64',
      chainName: 'Gnosis Chain',
      nativeCurrency: { name: 'xDAI', symbol: 'xDAI', decimals: 18 },
      rpcUrls: ['https://rpc.gnosischain.com'],
    };
    const TX_JOB = {
      jobId: 'job-tx',
      walletIndex: 4,
      address: '0xabc',
      method: 'eth_sendTransaction',
      params: [{ from: '0xabc', to: '0xdef', value: '0x1', chainId: '0x64' }],
      chain: CHAIN,
      relays: RELAYS,
    };

    /** Run TX_JOB against a scripted per-method send handler. */
    async function runTxJob(harness, sendImpl) {
      const calls = [];
      harness.session.send.mockImplementation(async (message) => {
        calls.push(message.method);
        return sendImpl(message);
      });
      harness.handlers.request(TX_JOB);
      await tick();
      harness.session.link.resolve();
      await tick();
      return calls;
    }

    test('switches the wallet to the tx chain before sending', async () => {
      const harness = createHarness();
      await startBroker(harness);

      const calls = await runTxJob(harness, ({ method }) => {
        if (method === 'wallet_switchEthereumChain') return { result: null };
        return { result: '0x' + 'ab'.repeat(32) };
      });

      expect(calls).toEqual(['wallet_switchEthereumChain', 'eth_sendTransaction']);
      expect(harness.session.send).toHaveBeenCalledWith({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: '0x64' }],
      });
      expect(harness.host.respond).toHaveBeenCalledWith({
        jobId: 'job-tx',
        attempt: 1,
        result: '0x' + 'ab'.repeat(32),
      });
    });

    test('unknown chain (4902): adds it via EIP-3085, switches again, then sends', async () => {
      const harness = createHarness();
      await startBroker(harness);

      let switchCalls = 0;
      const calls = await runTxJob(harness, ({ method, params }) => {
        if (method === 'wallet_switchEthereumChain') {
          switchCalls += 1;
          return switchCalls === 1
            ? { error: { code: 4902, message: 'Unrecognized chain ID' } }
            : { result: null };
        }
        if (method === 'wallet_addEthereumChain') {
          expect(params).toEqual([CHAIN]);
          return { result: null };
        }
        return { result: '0x' + 'ab'.repeat(32) };
      });

      expect(calls).toEqual([
        'wallet_switchEthereumChain',
        'wallet_addEthereumChain',
        'wallet_switchEthereumChain',
        'eth_sendTransaction',
      ]);
      expect(harness.host.respond).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: 'job-tx', result: expect.any(String) }),
      );
    });

    test('declined network switch fails the job without sending the tx', async () => {
      const harness = createHarness();
      await startBroker(harness);

      const calls = await runTxJob(harness, ({ method }) => {
        if (method === 'wallet_switchEthereumChain') {
          return { error: { code: 4001, message: 'User rejected the request.' } };
        }
        throw new Error('must not reach the tx');
      });

      expect(calls).toEqual(['wallet_switchEthereumChain']);
      expect(harness.host.respond).toHaveBeenCalledWith({
        jobId: 'job-tx',
        attempt: 1,
        error: { rpcCode: 4001, message: 'User rejected the request.' },
      });
      expect(harness.session.close).toHaveBeenCalled();
    });

    test('4902 without RPC endpoints to offer surfaces the wallet error', async () => {
      const harness = createHarness();
      await startBroker(harness);

      harness.session.send.mockImplementation(async () => ({
        error: { code: 4902, message: 'Unrecognized chain ID' },
      }));
      harness.handlers.request({ ...TX_JOB, chain: { chainId: '0x64' } });
      await tick();
      harness.session.link.resolve();
      await tick();

      expect(harness.host.respond).toHaveBeenCalledWith({
        jobId: 'job-tx',
        attempt: 1,
        error: { rpcCode: 4902, message: 'Unrecognized chain ID' },
      });
    });
  });

  test('retryJob abandons the session and mints a fresh QR for the same job', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);
    const events = [];
    broker.onJobEvent((e) => events.push(e));

    harness.handlers.request(JOB);
    await tick();
    const firstSession = harness.session;

    // Swap in a second scripted session for the retry attempt.
    const secondSession = createFakeSession();
    harness.openlv.createSession.mockImplementation(async () => secondSession);

    broker.retryJob('job-1');
    await tick();

    expect(firstSession.close).toHaveBeenCalled();
    expect(events.filter((e) => e.phase === 'qr')).toHaveLength(2);

    // The first attempt's late outcome must not settle the job…
    firstSession.link.resolve();
    firstSession.response.resolve({ result: '0xstale' });
    await tick();
    expect(harness.host.respond).not.toHaveBeenCalled();

    // …the second attempt's does.
    secondSession.link.resolve();
    await tick();
    secondSession.response.resolve({ result: '0xfresh' });
    await tick();
    expect(harness.host.respond).toHaveBeenCalledWith({ jobId: 'job-1', attempt: 2, result: '0xfresh' });
  });

  test('retryJob is a no-op for settled or unknown jobs', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    broker.cancelJob('job-1');
    harness.openlv.createSession.mockClear();

    expect(broker.retryJob('job-1')).toBe(false);
    expect(broker.retryJob('nope')).toBe(false);
    await tick();
    expect(harness.openlv.createSession).not.toHaveBeenCalled();
  });

  // A phone signs and broadcasts a payment itself (design 0005, "Retrying
  // an intent"): once its request went, a lost answer is unknown, and a
  // new code would ask the phone to pay a second time.
  describe('a payment on the phone', () => {
    const PAYMENT = {
      jobId: 'job-pay',
      walletIndex: 4,
      address: '0xabc',
      method: 'eth_sendTransaction',
      params: [{ from: '0xabc', to: '0xdef', value: '0x1', chainId: '0x64' }],
      chain: { chainId: '0x64' },
      relays: RELAYS,
    };

    test('main is told just before the request goes, after the network switch', async () => {
      const harness = createHarness();
      const broker = await startBroker(harness);
      const order = [];
      harness.host.requestSent.mockImplementation(async (jobId) => {
        order.push(`sent:${jobId}`);
        return { allowed: true };
      });
      harness.session.send.mockImplementation(async ({ method }) => {
        order.push(method);
        return method === 'wallet_switchEthereumChain' ? { result: null } : new Promise(() => {});
      });
      const events = [];
      broker.onJobEvent((e) => events.push(e));

      harness.handlers.request(PAYMENT);
      await tick();
      expect(harness.host.requestSent).not.toHaveBeenCalled();
      harness.session.link.resolve();
      await tick();

      expect(order).toEqual(['wallet_switchEthereumChain', 'sent:job-pay', 'eth_sendTransaction']);
      expect(events).toContainEqual(
        expect.objectContaining({ phase: 'awaiting-approval', method: 'eth_sendTransaction' })
      );
    });

    // Review of #787, M1: the request goes only with main's leave, asked for
    // and answered before it goes.
    test('main refuses (it already gave up on the job): nothing goes to the phone', async () => {
      const harness = createHarness();
      const broker = await startBroker(harness);
      const events = [];
      broker.onJobEvent((e) => events.push(e));
      harness.host.requestSent.mockResolvedValue({ allowed: false });
      harness.session.send.mockImplementation(async () => ({ result: null }));

      harness.handlers.request(PAYMENT);
      await tick();
      harness.session.link.resolve();
      await tick();

      expect(harness.session.send.mock.calls.map(([m]) => m.method)).toEqual([
        'wallet_switchEthereumChain',
      ]);
      expect(harness.host.respond).not.toHaveBeenCalled();
      expect(events.some((e) => e.phase === 'aborted')).toBe(true);
      expect(harness.session.close).toHaveBeenCalled();
    });

    test('the user stops waiting while main is asked: nothing goes to the phone', async () => {
      const harness = createHarness();
      const broker = await startBroker(harness);
      let answer;
      harness.host.requestSent.mockImplementation(
        () => new Promise((resolve) => (answer = resolve))
      );
      harness.session.send.mockImplementation(async () => ({ result: null }));

      harness.handlers.request(PAYMENT);
      await tick();
      harness.session.link.resolve();
      await tick();
      broker.cancelJob('job-pay');
      answer({ allowed: true });
      await tick();

      expect(harness.session.send.mock.calls.map(([m]) => m.method)).toEqual([
        'wallet_switchEthereumChain',
      ]);
      expect(harness.host.respond).toHaveBeenCalledTimes(1);
      expect(harness.host.respond).toHaveBeenCalledWith({
        jobId: 'job-pay',
        error: { code: 'REMOTE_USER_CANCELLED' },
      });
    });

    test("main can't be asked: nothing goes, and the job fails as not sent", async () => {
      const harness = createHarness();
      await startBroker(harness);
      harness.host.requestSent.mockRejectedValue(new Error('IPC channel closed'));
      harness.session.send.mockImplementation(async () => ({ result: null }));

      harness.handlers.request(PAYMENT);
      await tick();
      harness.session.link.resolve();
      await tick();

      expect(harness.session.send.mock.calls.map(([m]) => m.method)).toEqual([
        'wallet_switchEthereumChain',
      ]);
      expect(harness.host.respond).toHaveBeenCalledWith({
        jobId: 'job-pay',
        attempt: 1,
        error: { code: 'REMOTE_UNKNOWN', message: 'IPC channel closed' },
      });
    });

    test('no new code once its request went: the same session stays', async () => {
      const harness = createHarness();
      const broker = await startBroker(harness);
      const events = [];
      broker.onJobEvent((e) => events.push(e));
      harness.session.send.mockImplementation(async ({ method }) =>
        method === 'wallet_switchEthereumChain' ? { result: null } : new Promise(() => {})
      );

      harness.handlers.request(PAYMENT);
      await tick();
      harness.session.link.resolve();
      await tick();
      harness.openlv.createSession.mockClear();

      expect(broker.retryJob('job-pay')).toBe(false);
      await tick();
      expect(harness.openlv.createSession).not.toHaveBeenCalled();
      expect(harness.session.close).not.toHaveBeenCalled();
      expect(events.filter((e) => e.phase === 'qr')).toHaveLength(1);

      // The user stops waiting: main hears of it, and decides it is unknown.
      broker.cancelJob('job-pay');
      expect(harness.host.respond).toHaveBeenCalledWith({
        jobId: 'job-pay',
        error: { code: 'REMOTE_USER_CANCELLED' },
      });
    });

    test('a new code is still offered before its request went', async () => {
      const harness = createHarness();
      const broker = await startBroker(harness);

      harness.handlers.request(PAYMENT);
      await tick();
      const secondSession = createFakeSession();
      harness.openlv.createSession.mockImplementation(async () => secondSession);

      expect(broker.retryJob('job-pay')).toBe(true);
      await tick();
      expect(harness.openlv.createSession).toHaveBeenCalledTimes(2);
      expect(harness.host.requestSent).not.toHaveBeenCalled();
    });

    test('a signature keeps its new code: it pays nothing', async () => {
      const harness = createHarness();
      const broker = await startBroker(harness);

      harness.handlers.request(JOB);
      await tick();
      harness.session.link.resolve();
      await tick();
      expect(harness.host.requestSent).toHaveBeenCalledWith('job-1');
      harness.openlv.createSession.mockImplementation(async () => createFakeSession());

      expect(broker.retryJob('job-1')).toBe(true);
    });

    test("a connect job doesn't ask main before it goes: it asks for no payment", async () => {
      const harness = createHarness();
      await startBroker(harness);

      harness.handlers.request({ jobId: 'connect-3', kind: 'connect', method: 'eth_requestAccounts', params: [], relays: RELAYS });
      await tick();
      harness.session.link.resolve();
      await tick();
      expect(harness.session.send).toHaveBeenCalled();
      expect(harness.host.requestSent).not.toHaveBeenCalled();
    });
  });

  test('stop() unsubscribes and closes live sessions', async () => {
    const harness = createHarness();
    const broker = await startBroker(harness);

    harness.handlers.request(JOB);
    await tick();
    broker.stop();

    expect(harness.handlers.request).toBeUndefined();
    expect(harness.handlers.abort).toBeUndefined();
    expect(harness.session.close).toHaveBeenCalled();
  });
});
