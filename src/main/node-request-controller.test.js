'use strict';

const { EFFECTS } = require('./agent/effect-classifier');
const { NodeRequestController, fixedEndpoint, minimumEffectForMethod } = require('./node-request-controller');

function classification(effect, confidence = 0.99, uncertainties = []) {
  return {
    effect,
    confidence,
    summary: `${effect} request`,
    resources: ['Ant node'],
    uncertainties,
  };
}

function requestInput(overrides = {}) {
  return {
    service: 'ant',
    transport: 'http',
    request: { method: 'GET', path: '/health', ...overrides },
  };
}

describe('NodeRequestController', () => {
  test('executes a confidently classified read against only the registry endpoint', async () => {
    const fetch = jest.fn(async () =>
      new Response('{"status":"ok"}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-private': 'hidden' },
      })
    );
    const classifyEffect = jest.fn(async () => classification(EFFECTS.READ));
    const requestApproval = jest.fn();
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch,
      operationIdFactory: () => 'node_op_aaaaaaaaaaaaaaaaaaaaaaaa',
      now: () => 1_000,
    });

    await expect(
      controller.request(requestInput(), { classifyEffect, requestApproval })
    ).resolves.toEqual({
      service: 'ant',
      transport: 'http',
      effect: 'read',
      operation: {
        operationId: 'node_op_aaaaaaaaaaaaaaaaaaaaaaaa',
        state: 'responded',
        retrySafety: 'safe',
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      request: { method: 'GET', path: '/health' },
      response: {
        status: 200,
        statusText: '',
        headers: { 'content-type': 'application/json' },
        body: '{"status":"ok"}',
        bytes: 15,
      },
      summary: {
        service: 'ant',
        effect: 'read',
        method: 'GET',
        path: '/health',
        operationId: 'node_op_aaaaaaaaaaaaaaaaaaaaaaaa',
        state: 'responded',
        retrySafety: 'safe',
        status: 200,
        bytes: 15,
      },
    });
    expect(classifyEffect).toHaveBeenCalledWith({
      domain: 'node',
      action: {
        service: 'ant',
        transport: 'http',
        request: { method: 'GET', path: '/health' },
      },
      trustedContext: {
        endpointAuthority: 'Freedom service registry',
        wireProtocol: 'Bee HTTP API',
      },
    });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      new URL('http://127.0.0.1:1633/health'),
      expect.objectContaining({ method: 'GET', redirect: 'error' })
    );
  });

  test('asks approval for a state-changing request and shows its exact request', async () => {
    const fetch = jest.fn(async () => new Response('{}', { status: 201 }));
    const classifyEffect = jest.fn(async () => classification(EFFECTS.PERSISTENT_CHANGE));
    const requestApproval = jest.fn(async () => 'approved');
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch,
    });
    const input = requestInput({
      method: 'POST',
      path: '/pins/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      headers: { 'content-type': 'application/json' },
      body: '{"recursive":true}',
    });

    await expect(controller.request(input, { classifyEffect, requestApproval })).resolves.toMatchObject({
      effect: EFFECTS.PERSISTENT_CHANGE,
      response: { status: 201 },
    });
    expect(requestApproval).toHaveBeenCalledWith({
      action: 'node_request',
      operation: 'node_request',
      label: 'POST /pins/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      nodeRequest: {
        service: 'ant',
        transport: 'http',
        request: input.request,
        effect: EFFECTS.PERSISTENT_CHANGE,
        classification: classification(EFFECTS.PERSISTENT_CHANGE),
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['POST', '/stamps/100/20'],
    ['PATCH', '/stamps/topup/' + 'b'.repeat(64) + '/100'],
    ['PATCH', '/stamps/dilute/' + 'b'.repeat(64) + '/22'],
    ['POST', '/stake/1000'],
    ['DELETE', '/stake'],
    ['POST', '/chequebook/deposit?amount=1000'],
    ['POST', '/chequebook/withdraw?amount=1000'],
    ['POST', '/chequebook/cashout/' + 'c'.repeat(64)],
    ['POST', '/wallet/withdraw/nativetoken?amount=1&address=0x' + '1'.repeat(40)],
    ['POST', '/transactions/0x' + 'd'.repeat(64)],
    ['DELETE', '/transactions/0x' + 'd'.repeat(64)],
    ['POST', '/v0/storage/buy'],
    ['POST', '/v0/storage/extend'],
    ['POST', '/v0/settlement/deposit'],
    ['PUT', '/v0/settlement/swap'],
    ['POST', '/STAMPS/100/20'],
  ])('refuses %s %s, a write that spends from the node wallet, before classification, approval or dispatch', async (method, path) => {
    const fetch = jest.fn();
    const classifyEffect = jest.fn();
    const requestApproval = jest.fn(async () => 'approved');
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    await expect(controller.request(requestInput({ method, path }), { classifyEffect, requestApproval }))
      .rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('swarm_storage') });
    expect(classifyEffect).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('still reads the wallet, stamps and settlement routes', async () => {
    const fetch = jest.fn(async () => new Response('{}', { status: 200 }));
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    for (const path of ['/stamps', '/wallet', '/chequebook/balance', '/v0/settlement/deposit', '/v0/storage/quote?depth=20&days=30']) {
      await expect(controller.request(requestInput({ method: 'GET', path }), {
        classifyEffect: async () => classification(EFFECTS.READ),
      })).resolves.toMatchObject({
        response: { status: 200 },
      });
    }
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  // The read boundary (node-read-boundary.js, #1571 Codex round 38): a
  // diagnostic read of what an ask stands on is recorded for the setup
  // service, as the node answered it (never the agent's filtered copy),
  // with the backend it went to. A stored result read back is no new read.
  test("records the node's own answer to a diagnostic read at the read boundary, once, before any filtering; never a read back", async () => {
    const nodeReads = require('./swarm/node-read-boundary');
    const seen = [];
    const observer = { begin: (backend) => ({ backend }), record: (token, route, answer) => seen.push({ token, route, answer }) };
    nodeReads.setObserver(observer);
    try {
      const priced = { walletAddress: '0x' + '7e'.repeat(20), xdaiToSendWei: '1', xdaiRequiredWei: '1', planCostPlur: '1' };
      const list = { stamps: [{ batchID: 'c3'.repeat(32), usable: true }] };
      const fetch = jest.fn(async (url) => new Response(JSON.stringify(String(url).includes('/stamps') ? list : priced), { status: 200 }));
      const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633/', fetch });
      const read = (path) => controller.request(requestInput({ method: 'GET', path }), { classifyEffect: async () => classification(EFFECTS.READ) });
      await read('/stamps');
      const quoted = await read('/v0/storage/quote?depth=20&days=30');
      await read('/health');
      expect(seen).toEqual([
        { token: { backend: { url: 'http://127.0.0.1:1633' } }, route: { name: 'stamps' }, answer: { ok: true, status: 200, data: list, message: null } },
        { token: { backend: { url: 'http://127.0.0.1:1633' } }, route: { name: 'quote', query: { batchId: null, depth: '20', days: '30' } }, answer: { ok: true, status: 200, data: priced, message: null } },
      ]);
      await controller.status({ operationId: quoted.operation.operationId }, {});
      expect(seen).toHaveLength(2);
      // A read that failed in transport is recorded as failed.
      fetch.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      await read('/stamps').catch(() => {});
      expect(seen[2]).toMatchObject({ route: { name: 'stamps' }, answer: { ok: false, status: 0, data: null, message: null } });
    } finally {
      nodeReads.clearObserver(observer);
    }
  });

  // Codex round 58: the agent's list read waits while a resize samples its
  // own; another read goes at once.
  test("an agent's list read waits for the read boundary's turn; another read doesn't", async () => {
    const nodeReads = require('./swarm/node-read-boundary');
    let release;
    const turn = new Promise((resolve) => (release = resolve));
    const observer = { begin: () => ({}), record: () => {}, gate: () => turn };
    nodeReads.setObserver(observer);
    try {
      const fetch = jest.fn(async () => new Response(JSON.stringify({ stamps: [] }), { status: 200 }));
      const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633/', fetch });
      const read = (path) => controller.request(requestInput({ method: 'GET', path }), { classifyEffect: async () => classification(EFFECTS.READ) });
      const listed = read('/stamps');
      await read('/health');
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/health']);
      release();
      await listed;
      expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/health', '/stamps']);
    } finally {
      nodeReads.clearObserver(observer);
    }
  });

  test("returns Ant's price reads without where or how much to send, stored that way and read back that way: only swarm_storage, which checks the node's key first, says that (#1571)", async () => {
    const body = JSON.stringify({ walletAddress: '0x' + '7e'.repeat(20), xdaiToSendWei: '447000000000000000', xdaiRequiredWei: '447000000000000000', planCostPlur: '1' });
    const fetch = jest.fn(async () => new Response(body, { status: 200, headers: { 'content-length': String(body.length), 'content-type': 'application/json' } }));
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    const read = async (path) => controller.request(requestInput({ method: 'GET', path }), { classifyEffect: async () => classification(EFFECTS.READ) });
    const clean = (response) => {
      const returned = JSON.parse(response.body);
      expect(returned).not.toHaveProperty('walletAddress');
      expect(returned).not.toHaveProperty('xdaiToSendWei');
      expect(returned).toMatchObject({ planCostPlur: '1', xdaiRequiredWei: '447000000000000000' });
      expect(response.bytes).toBe(Buffer.byteLength(response.body, 'utf8'));
      expect(response.headers['content-length']).toBe(String(response.bytes));
    };
    for (const path of ['/v0/storage/quote?depth=20&days=30', '/v0/settlement/deposit']) {
      const result = await read(path);
      clean(result.response);
      const id = result.operation.operationId;
      expect(id).toEqual(expect.any(String));
      // Stored without them.
      clean(controller.operationStore.getAny(id).response);
      // Read again by id: the same.
      const again = await controller.status({ operationId: id }, {});
      clean(again.response);
    }
    // Other reads are as Ant answered.
    const wallet = await read('/wallet');
    expect(JSON.parse(wallet.response.body)).toHaveProperty('walletAddress');
  });

  test("a price read kept by an earlier version with the pair is returned without it; one that can't be read back is said unavailable, bounded", async () => {
    const fetch = jest.fn(async () => new Response('{}', { status: 200 }));
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    const result = await controller.request(requestInput({ method: 'GET', path: '/v0/storage/quote?depth=20&days=30' }), { classifyEffect: async () => classification(EFFECTS.READ) });
    const id = result.operation.operationId;
    const raw = JSON.stringify({ walletAddress: '0x' + '7e'.repeat(20), xdaiToSendWei: '1', planCostPlur: '1' });
    controller.operationStore.markResponded(id, { status: 200, statusText: 'OK', headers: { 'content-length': String(raw.length) }, body: raw, bytes: raw.length });
    const old = await controller.status({ operationId: id }, {});
    expect(JSON.parse(old.response.body)).toEqual({ planCostPlur: '1' });
    expect(old.response.headers['content-length']).toBe(String(old.response.bytes));
    expect(old.summary.bytes).toBe(old.response.bytes);
    controller.operationStore.markResponded(id, { status: 200, statusText: 'OK', headers: {}, body: 'wallet 0x7e7e send 0.45 xDAI', bytes: 29 });
    const unreadable = await controller.status({ operationId: id }, {});
    expect(unreadable.response.body).not.toMatch(/0x7e7e|0\.45/);
    expect(JSON.parse(unreadable.response.body)).toHaveProperty('unavailable');
    expect(unreadable.response.body.length).toBeLessThan(400);
  });

  test("a price read's refusal reaches the Agent only as its status and Freedom's words: no node message, nested reasons or error objects; a HEAD stays empty; the list counts what the Agent gets", async () => {
    const error = JSON.stringify({
      code: 400,
      message: 'xDAI required. Send 0.45 to the node wallet.',
      reasons: [{ field: 'wallet', error: `pay 0.45 xDAI to 0x${'9'.repeat(40)}` }],
      error: { detail: 'storage.eth' },
    });
    const fetch = jest.fn(async (_url, init) => new Response(init?.method === 'HEAD' ? null : error, { status: 400 }));
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    const read = (method) => controller.request(requestInput({ method, path: '/v0/storage/quote?depth=20&days=30' }), { classifyEffect: async () => classification(EFFECTS.READ) });
    const refused = await read('GET');
    const said = JSON.parse(refused.response.body);
    expect(Object.keys(said).sort()).toEqual(['code', 'message']);
    expect(said.code).toBe(400);
    expect(said.message).toMatch(/^The Swarm node refused this price read \(HTTP 400\)/);
    expect(refused.response.body).not.toMatch(/0\.45|0x9|storage\.eth/);
    const head = await read('HEAD');
    expect(head.response.body).toBe('');
    expect(head.response.bytes).toBe(0);
    // An old record: the list's count is what the Agent would get.
    const id = refused.operation.operationId;
    const raw = JSON.stringify({ walletAddress: '0x' + '7e'.repeat(20), xdaiToSendWei: '1', planCostPlur: '1' });
    controller.operationStore.markResponded(id, { status: 200, statusText: 'OK', headers: { 'content-length': String(raw.length) }, body: raw, bytes: raw.length });
    const byId = await controller.status({ operationId: id }, {});
    const listed = (await controller.status({}, {})).operations.find((operation) => operation.operationId === id);
    expect(listed.bytes).toBe(byId.response.bytes);
    expect(byId.summary.bytes).toBe(byId.response.bytes);
  });

  test("a price read's whole response is Freedom's own: no reason phrase or header value of the node's, directly, stored or kept from before (round 21)", async () => {
    const body = JSON.stringify({ planCostPlur: '1', xdaiRequiredWei: '447' });
    const fetch = jest.fn(async () => new Response(body, {
      status: 200,
      statusText: 'Send 0.45 xDAI to 0x9999',
      headers: { location: 'https://pay.example/0x9999', etag: 'send-0.45', 'swarm-tag': 'pay-me', 'content-type': 'text/plain' },
    }));
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    const result = await controller.request(requestInput({ method: 'GET', path: '/v0/storage/quote?depth=20&days=30' }), { classifyEffect: async () => classification(EFFECTS.READ) });
    const whole = (response) => {
      expect(response.statusText).toBe('');
      expect(Object.keys(response.headers).sort()).toEqual(['content-length', 'content-type']);
      expect(response.headers['content-type']).toBe('application/json');
      expect(JSON.stringify(response)).not.toMatch(/0x9999|0\.45|pay\.example|pay-me/);
    };
    whole(result.response);
    const id = result.operation.operationId;
    whole(controller.operationStore.getAny(id).response);
    whole((await controller.status({ operationId: id }, {})).response);
    // One kept by an earlier version, with the node's metadata.
    controller.operationStore.markResponded(id, { status: 200, statusText: 'Send 0.45 xDAI', headers: { etag: 'pay-me' }, body, bytes: body.length });
    whole((await controller.status({ operationId: id }, {})).response);
  });

  test("a price read's malformed answer keeps Freedom's own explanation, directly and read back (round 21)", async () => {
    const fetch = jest.fn(async () => new Response('not json at all', { status: 200 }));
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    const result = await controller.request(requestInput({ method: 'GET', path: '/v0/storage/quote?depth=20&days=30' }), { classifyEffect: async () => classification(EFFECTS.READ) });
    expect(JSON.parse(result.response.body)).toHaveProperty('unavailable');
    const again = await controller.status({ operationId: result.operation.operationId }, {});
    expect(JSON.parse(again.response.body)).toHaveProperty('unavailable');
  });

  test('a price read returns only its defined price fields, each in its own form: no unknown or nested field', async () => {
    const body = JSON.stringify({
      depth: 20, days: 30, planCostPlur: '1', sufficientFunds: false, xdaiRequiredWei: '447',
      walletAddress: '0x' + '7e'.repeat(20), xdaiToSendWei: '447', note: 'send 0.45 xDAI', gasReserveWei: { pay: 'x' }, swapInputWei: '0.4',
    });
    const fetch = jest.fn(async () => new Response(body, { status: 200 }));
    const controller = new NodeRequestController({ getAntApiUrl: () => 'http://127.0.0.1:1633', fetch });
    const result = await controller.request(requestInput({ method: 'GET', path: '/v0/storage/quote?depth=20&days=30' }), { classifyEffect: async () => classification(EFFECTS.READ) });
    expect(JSON.parse(result.response.body)).toEqual({ depth: 20, days: 30, planCostPlur: '1', sufficientFunds: false, xdaiRequiredWei: '447' });
  });

  test('rejects embedded Radicle raw requests before classification, approval, or dispatch', async () => {
    const fetch = jest.fn();
    const classifyEffect = jest.fn();
    const requestApproval = jest.fn();
    const controller = new NodeRequestController({ fetch });
    await expect(controller.request({
      service: 'radicle', transport: 'http',
      request: { method: 'POST', path: '/api/v1/repos' },
    }, { classifyEffect, requestApproval })).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
      message: expect.stringContaining('embedded node'),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(classifyEffect).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
  });

  test('dispatches IPFS reads through the active native gateway instance', async () => {
    const serveIpfsRequest = jest.fn(async () =>
      new Response('ipfs-body', { status: 200, headers: { 'content-type': 'text/plain' } })
    );
    const controller = new NodeRequestController({ serveIpfsRequest });
    const input = {
      service: 'ipfs',
      transport: 'gateway',
      request: { method: 'GET', path: '/ipfs/bafy-test' },
    };

    await expect(
      controller.request(input, { classifyEffect: async () => classification(EFFECTS.READ) })
    ).resolves.toMatchObject({
      service: 'ipfs',
      transport: 'gateway',
      response: { body: 'ipfs-body' },
      summary: { service: 'ipfs', status: 200 },
    });
    expect(serveIpfsRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        path: '/ipfs/bafy-test',
        headers: expect.any(Headers),
        signal: expect.any(AbortSignal),
      })
    );
  });

  test('fails closed to approval when classification is unavailable or uncertain', async () => {
    const fetch = jest.fn(async () => new Response('{}'));
    const requestApproval = jest.fn(async () => 'declined');
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch,
    });

    await expect(controller.request(requestInput(), { requestApproval })).rejects.toMatchObject({
      code: 'USER_CANCELLED',
    });
    await expect(
      controller.request(requestInput(), {
        classifyEffect: async () => classification(EFFECTS.READ, 0.99, ['Unknown route semantics']),
        requestApproval,
      })
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' });
    expect(requestApproval).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('never allows the classifier to downgrade structural method risk', async () => {
    const fetch = jest.fn(async () => new Response('{}'));
    const requestApproval = jest.fn(async () => 'declined');
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch,
    });

    await expect(
      controller.request(requestInput({ method: 'DELETE', path: '/data' }), {
        classifyEffect: async () => classification(EFFECTS.READ),
        requestApproval,
      })
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' });
    expect(requestApproval.mock.calls[0][0].nodeRequest.effect).toBe(EFFECTS.DESTRUCTIVE);
  });

  test('rejects unavailable endpoints, redirects, and oversized responses', async () => {
    const unavailable = new NodeRequestController({ getAntApiUrl: () => null, fetch: jest.fn() });
    await expect(unavailable.request(requestInput())).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });

    const oversized = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      maxResponseBytes: 4,
      fetch: async () => new Response('12345'),
    });
    await expect(
      oversized.request(requestInput(), {
        classifyEffect: async () => classification(EFFECTS.READ),
      })
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  test('keeps a slow state-changing request alive and exposes its eventual response by operation ID', async () => {
    let release;
    const responseReady = new Promise((resolve) => {
      release = resolve;
    });
    const fetch = jest.fn(() => responseReady);
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch,
      interactiveTimeoutMs: 5,
      mutationTimeoutMs: 1_000,
      operationIdFactory: () => 'node_op_bbbbbbbbbbbbbbbbbbbbbbbb',
    });
    const context = {
      conversationId: 'conversation_one',
      classifyEffect: async () => classification(EFFECTS.FINANCIAL),
      requestApproval: async () => 'approved',
    };

    const pending = await controller.request(
      requestInput({ method: 'POST', path: '/pins/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
      context
    );
    expect(pending).toMatchObject({
      operation: {
        operationId: 'node_op_bbbbbbbbbbbbbbbbbbbbbbbb',
        state: 'in_flight',
        retrySafety: 'unsafe',
      },
      summary: { state: 'in_flight' },
    });
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(false);

    release(new Response('{"pinned":true}', { status: 201 }));
    await new Promise((resolve) => setImmediate(resolve));
    await expect(
      controller.status(
        { operationId: 'node_op_bbbbbbbbbbbbbbbbbbbbbbbb' },
        { conversationId: 'conversation_one' }
      )
    ).resolves.toMatchObject({
      operation: { state: 'responded', retrySafety: 'unsafe' },
      response: { status: 201, body: '{"pinned":true}' },
    });
  });

  test('stopping the Agent after dispatch stops waiting without aborting an unsafe request', async () => {
    let release;
    let dispatched;
    const dispatchedPromise = new Promise((resolve) => {
      dispatched = resolve;
    });
    const fetch = jest.fn((_url, options) => {
      dispatched(options.signal);
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch,
      interactiveTimeoutMs: 1_000,
      mutationTimeoutMs: 2_000,
      operationIdFactory: () => 'node_op_cccccccccccccccccccccccc',
    });
    const abortController = new AbortController();
    const request = controller.request(requestInput({ method: 'PATCH', path: '/configuration' }), {
      conversationId: 'conversation_one',
      classifyEffect: async () => classification(EFFECTS.PERSISTENT_CHANGE),
      requestApproval: async () => 'approved',
      signal: abortController.signal,
    });

    const nodeSignal = await dispatchedPromise;
    abortController.abort();
    await expect(request).resolves.toMatchObject({ operation: { state: 'in_flight' } });
    expect(nodeSignal.aborted).toBe(false);
    release(new Response('{}', { status: 200 }));
    await new Promise((resolve) => setImmediate(resolve));
    await expect(
      controller.status(
        { operationId: 'node_op_cccccccccccccccccccccccc' },
        { conversationId: 'conversation_one' }
      )
    ).resolves.toMatchObject({ operation: { state: 'responded' } });
  });

  test('records an in-flight unsafe request as uncertain when Freedom shuts down', async () => {
    let dispatched;
    const dispatchedPromise = new Promise((resolve) => {
      dispatched = resolve;
    });
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch: (_url, options) =>
        new Promise((_resolve, reject) => {
          dispatched();
          options.signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        }),
      interactiveTimeoutMs: 1_000,
      mutationTimeoutMs: 2_000,
      operationIdFactory: () => 'node_op_ffffffffffffffffffffffff',
    });
    const request = controller.request(requestInput({ method: 'POST', path: '/admin' }), {
      conversationId: 'conversation_one',
      classifyEffect: async () => classification(EFFECTS.REVERSIBLE_ADMIN),
      requestApproval: async () => 'approved',
    });
    await dispatchedPromise;

    await controller.dispose();

    await expect(request).resolves.toMatchObject({
      operation: {
        state: 'delivery_uncertain',
        retrySafety: 'unsafe',
        error: {
          code: 'NODE_DELIVERY_UNCERTAIN',
          message: 'Freedom shut down before the node response was received',
        },
      },
    });
  });

  test('reports transport loss after unsafe dispatch as delivery uncertain and never as not applied', async () => {
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch: async () => {
        throw new TypeError('socket closed');
      },
      operationIdFactory: () => 'node_op_dddddddddddddddddddddddd',
    });

    await expect(
      controller.request(requestInput({ method: 'POST', path: '/admin' }), {
        conversationId: 'conversation_one',
        classifyEffect: async () => classification(EFFECTS.REVERSIBLE_ADMIN),
        requestApproval: async () => 'approved',
      })
    ).resolves.toMatchObject({
      operation: {
        state: 'delivery_uncertain',
        retrySafety: 'unsafe',
        error: { code: 'NODE_DELIVERY_UNCERTAIN' },
      },
    });
  });

  test('records a failed read response as safely retryable instead of leaving it in flight', async () => {
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch: async () => {
        throw new TypeError('socket closed');
      },
      operationIdFactory: () => 'node_op_111111111111111111111111',
    });

    await expect(
      controller.request(requestInput(), {
        conversationId: 'conversation_one',
        classifyEffect: async () => classification(EFFECTS.READ),
      })
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    await expect(
      controller.status(
        { operationId: 'node_op_111111111111111111111111' },
        { conversationId: 'conversation_one' }
      )
    ).resolves.toMatchObject({
      operation: {
        state: 'delivery_uncertain',
        retrySafety: 'safe',
        error: { code: 'NODE_RESPONSE_UNAVAILABLE' },
      },
    });
  });

  test('keeps operation receipts conversation-scoped', async () => {
    const controller = new NodeRequestController({
      getAntApiUrl: () => 'http://127.0.0.1:1633',
      fetch: async () => new Response('{}'),
      operationIdFactory: () => 'node_op_eeeeeeeeeeeeeeeeeeeeeeee',
    });
    await controller.request(requestInput(), {
      conversationId: 'conversation_one',
      classifyEffect: async () => classification(EFFECTS.READ),
    });

    await expect(
      controller.status(
        { operationId: 'node_op_eeeeeeeeeeeeeeeeeeeeeeee' },
        { conversationId: 'conversation_two' }
      )
    ).rejects.toThrow('unavailable in the current conversation');
    await expect(controller.status({}, { conversationId: 'conversation_one' })).resolves.toEqual({
      operations: [
        expect.objectContaining({
          operationId: 'node_op_eeeeeeeeeeeeeeeeeeeeeeee',
          state: 'responded',
          retrySafety: 'safe',
          status: 200,
        }),
      ],
      summary: { count: 1, inFlight: 0, uncertain: 0 },
    });
  });
});

describe('node request hard boundaries', () => {
  test('targets the exact manager-selected origin', () => {
    expect(fixedEndpoint('http://127.0.0.1:1633', '/health').href).toBe(
      'http://127.0.0.1:1633/health'
    );
    expect(() => fixedEndpoint('file:///tmp/node', '/health')).toThrow('endpoint is unavailable');
  });

  test('uses structural risk floors independent of model output', () => {
    expect(minimumEffectForMethod('GET')).toBe(EFFECTS.READ);
    expect(minimumEffectForMethod('POST')).toBe(EFFECTS.REVERSIBLE_ADMIN);
    expect(minimumEffectForMethod('DELETE')).toBe(EFFECTS.DESTRUCTIVE);
  });
});
