const {
  fetchLiveWithRetry,
  liveAttempt,
  loadLocalContent,
  LiveNetworkError,
} = require('./smoke-freedom-ipfsd');

function cancelledError() {
  return Object.assign(new Error('Cancelled'), { code: 'cancelled' });
}

// Like the service client, the fakes honour the request's signal: a request
// still waiting for its head rejects on abort, and so does an open body.
function fakeNode(responses, { healthy = true } = {}) {
  const calls = [];
  return {
    calls,
    isHealthy: () => healthy,
    request: async (req) => {
      calls.push(req.path);
      const next = responses.shift();
      if (next.error) throw next.error;
      if (next.hang) {
        return new Promise((resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(cancelledError()), { once: true });
        });
      }
      const body = next.stream ? next.stream(req.signal) : next.body;
      return new Response(body, { status: next.status, headers: next.headers });
    },
  };
}

// A body that sends `first`, if any, then nothing more until the signal
// aborts it.
function stalledBody(signal, first = '') {
  const state = { aborted: false, cancelled: false };
  const stream = new ReadableStream({
    start(controller) {
      if (first) controller.enqueue(new TextEncoder().encode(first));
      signal.addEventListener(
        'abort',
        () => {
          state.aborted = true;
          controller.error(cancelledError());
        },
        { once: true }
      );
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

describe('fetchLiveWithRetry', () => {
  const base = { smokePath: '/ipfs/x', expectedText: '', label: 'live page', attempts: 5 };

  // budgetMs: 0 pins the case a tiny FREEDOM_IPFSD_SMOKE_BUDGET_MS reaches
  // nondeterministically: the deadline has already passed at loop start.
  test('still makes the first attempt when the budget is already spent', async () => {
    const node = fakeNode([{ status: 200, body: 'hello' }]);
    const result = await fetchLiveWithRetry(node, { ...base, budgetMs: 0 });
    expect(node.calls).toEqual(['/ipfs/x']);
    expect(result.page).toMatchObject({ status: 200, attempt: 1 });
  });

  test('a read error deep in a 502 without an error code fails at once, with no retry', async () => {
    const node = fakeNode([
      { status: 502, stream: () => failingBody('x'.repeat(800)) },
      { status: 200, body: 'hello' },
    ]);
    await expect(fetchLiveWithRetry(node, { ...base, budgetMs: 60_000 })).rejects.toThrow(
      'then a read error: connection reset'
    );
    expect(node.calls).toEqual(['/ipfs/x']);
  });

  test('a network failure on a tiny budget is reported with one real attempt, not zero', async () => {
    const node = fakeNode([{ status: 504, body: 'timeout' }]);
    const result = await fetchLiveWithRetry(node, { ...base, budgetMs: 0 });
    expect(node.calls).toHaveLength(1);
    expect(result.failures).toHaveLength(1);
    expect(result.summary).toMatch(/after 1 attempt\(s\)/);
  });
});

// A body that sends `first`, then fails on the next read with an error of its
// own, not ours. Pulled only on demand, as the node's body is
// (freedom-ipfsd-node.js' nativeBody): the error comes only if it is read.
function failingBody(first = '') {
  let sent = !first;
  return new ReadableStream(
    {
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(first));
          return;
        }
        controller.error(new Error('connection reset'));
      },
    },
    { highWaterMark: 0 }
  );
}

// A body that sends `chunks`, one per read, pulled on demand as the node's
// body is, then `then`: ends ('close'), fails with an error of its own
// ('error'), or sends nothing more until `signal` aborts it ('stall').
function chunkedBody(chunks, { then = 'close', signal = null } = {}) {
  const queue = [...chunks];
  return new ReadableStream(
    {
      start(controller) {
        if (then === 'stall') {
          signal.addEventListener('abort', () => controller.error(cancelledError()), {
            once: true,
          });
        }
      },
      pull(controller) {
        if (queue.length) controller.enqueue(new TextEncoder().encode(queue.shift()));
        else if (then === 'error') controller.error(new Error('connection reset'));
        else if (then === 'close') controller.close();
      },
    },
    { highWaterMark: 0 }
  );
}

describe('liveAttempt (one attempt of the live leg)', () => {
  const gatewayBusy = { 'x-freedom-ipfs-error-code': 'gateway_busy' };
  const attempt = (node, { timeoutMs = 60_000, expectedText = 'hello' } = {}) =>
    liveAttempt(node, '/ipfs/x', expectedText, timeoutMs, 'live page', { detailWaitMs: 20 });
  // What the attempt threw, so a test can tell weather from a node fault.
  const failure = (promise) =>
    promise.then(
      () => {
        throw new Error('the attempt passed');
      },
      (err) => err
    );

  test('a 200 whose body has the expected text passes', async () => {
    const node = fakeNode([{ status: 200, body: '<h1>Hello from the page</h1>' }]);
    await expect(attempt(node)).resolves.toMatchObject({
      status: 200,
      body: '<h1>Hello from the page</h1>',
    });
  });

  test('a 200 without the expected text, or an empty one, fails', async () => {
    const wrong = await failure(attempt(fakeNode([{ status: 200, body: 'something else' }])));
    expect(wrong).not.toBeInstanceOf(LiveNetworkError);
    expect(wrong.message).toContain('did not contain expected text: hello');
    const empty = await failure(
      attempt(fakeNode([{ status: 200, body: '' }]), { expectedText: '' })
    );
    expect(empty).not.toBeInstanceOf(LiveNetworkError);
    expect(empty.message).toContain('body is empty');
  });

  // The weakness #1657 fixed in the identity-CID leg: the whole body used to
  // be read before the status was looked at, so a coded 503 whose body
  // stalled ended at our deadline as a timeout, which only warns.
  test('a 503 gateway_busy whose body stalls fails at once, on its head', async () => {
    let body;
    const node = fakeNode([
      {
        status: 503,
        headers: gatewayBusy,
        stream: (signal) => {
          body = stalledBody(signal, 'busy');
          return body.stream;
        },
      },
    ]);
    const started = Date.now();
    const err = await failure(attempt(node, { timeoutMs: 5_000 }));
    expect(err).not.toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain(
      'live page returned HTTP 503 (x-freedom-ipfs-error-code: gateway_busy), body "busy", then stalled'
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(body.state.cancelled).toBe(true);
  });

  test('a 500 fails on its head, quoting its body', async () => {
    const err = await failure(attempt(fakeNode([{ status: 500, body: 'store broke' }])));
    expect(err).not.toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain('live page returned HTTP 500, body "store broke"');
  });

  test('a 502 with an error code fails; without one it is weather', async () => {
    const coded = await failure(
      attempt(
        fakeNode([
          { status: 502, headers: { 'x-freedom-ipfs-error-code': 'unixfs' }, body: 'bad dag' },
        ])
      )
    );
    expect(coded).not.toBeInstanceOf(LiveNetworkError);
    const weather = await failure(
      attempt(fakeNode([{ status: 504, body: 'retrieval timed out' }]))
    );
    expect(weather).toBeInstanceOf(LiveNetworkError);
    expect(weather.message).toContain('live page returned HTTP 504, body "retrieval timed out"');
  });

  test('a 502 without an error code whose body stalls is weather, at the deadline', async () => {
    const node = fakeNode([
      { status: 502, stream: (signal) => stalledBody(signal, 'no provider').stream },
    ]);
    const err = await failure(attempt(node, { timeoutMs: 50 }));
    expect(err).toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain('HTTP 502, body "no provider", then stalled');
  });

  test('a read error on a 502 without an error code fails', async () => {
    const node = fakeNode([{ status: 502, stream: () => failingBody('no pro') }]);
    const err = await failure(attempt(node));
    expect(err).not.toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain('then a read error: connection reset');
  });

  // The quote keeps only the body's start, but the body is read to its end,
  // so a read error past what is quoted still fails.
  test('a read error after a long start of a 502 without an error code fails', async () => {
    const node = fakeNode([{ status: 502, stream: () => failingBody('x'.repeat(800)) }]);
    const err = await failure(attempt(node));
    expect(err).not.toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain(`body "${'x'.repeat(200)}" (first 200 of 800+ chars)`);
    expect(err.message).toContain('then a read error: connection reset');
  });

  test('a long 502 without an error code that ends is weather, quoting its start', async () => {
    const node = fakeNode([
      { status: 502, stream: () => chunkedBody(['x'.repeat(900), 'y'.repeat(900)]) },
    ]);
    const err = await failure(attempt(node));
    expect(err).toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain(`body "${'x'.repeat(200)}" (its first 200 chars, of 1800 bytes)`);
  });

  test('a long 502 without an error code that stalls is weather, quoting its start', async () => {
    const node = fakeNode([
      {
        status: 502,
        stream: (signal) =>
          chunkedBody(['x'.repeat(900), 'y'.repeat(900)], { then: 'stall', signal }),
      },
    ]);
    const err = await failure(attempt(node, { timeoutMs: 50 }));
    expect(err).toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain(
      `body "${'x'.repeat(200)}" (its first 200 chars, of 1800+ bytes), then stalled`
    );
  });

  test('a read error past the quoted start of a long 502 without an error code fails', async () => {
    const node = fakeNode([
      {
        status: 502,
        stream: () => chunkedBody(['x'.repeat(900), 'y'.repeat(900)], { then: 'error' }),
      },
    ]);
    const err = await failure(attempt(node));
    expect(err).not.toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain(
      `body "${'x'.repeat(200)}" (its first 200 chars, of 1800+ bytes), then a read error: connection reset`
    );
  });

  test('a quote never splits a character made of two UTF-16 units', async () => {
    const node = fakeNode([{ status: 500, body: `${'x'.repeat(199)}\u{1F600}${'z'.repeat(10)}` }]);
    const err = await failure(attempt(node));
    expect(err.message).toContain(`body "${'x'.repeat(199)}\u{1F600}" (first 200 of 210 chars)`);
  });

  test('a 200 whose body is still coming at the deadline is weather', async () => {
    const node = fakeNode([
      { status: 200, stream: (signal) => stalledBody(signal, '<h1>Hel').stream },
    ]);
    const err = await failure(attempt(node, { timeoutMs: 50 }));
    expect(err).toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain(
      'live page returned HTTP 200, but its body did not end within 50ms (7 bytes came)'
    );
  });

  test('a read error on a 200 body fails', async () => {
    const node = fakeNode([{ status: 200, stream: () => failingBody('<h1>Hel') }]);
    const err = await failure(attempt(node));
    expect(err).not.toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain('live page returned HTTP 200, body "<h1>Hel", then a read error');
  });

  test('no head within the deadline is weather', async () => {
    const err = await failure(attempt(fakeNode([{ hang: true }]), { timeoutMs: 50 }));
    expect(err).toBeInstanceOf(LiveNetworkError);
    expect(err.message).toContain('live page sent no head within 50ms');
  });
});

describe('loadLocalContent (the identity-CID leg)', () => {
  let log;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
  });

  const warnings = () =>
    log.mock.calls.map(([line]) => line).filter((line) => line.startsWith('::warning'));
  const gatewayBusy = { 'x-freedom-ipfs-error-code': 'gateway_busy' };
  // A deadline the test never reaches: a failure decided on the head or the
  // first byte must not wait for it.
  const farDeadline = { timeoutMs: 60_000, detailWaitMs: 20 };
  const nearDeadline = { timeoutMs: 50, detailWaitMs: 20 };

  test('a 200 with an empty body passes', async () => {
    const node = fakeNode([{ status: 200, body: '' }]);
    await expect(loadLocalContent(node)).resolves.toEqual({
      path: '/ipfs/bafkqaaa',
      status: 200,
      bytes: 0,
    });
    expect(node.calls).toEqual(['/ipfs/bafkqaaa']);
    expect(warnings()).toEqual([]);
  });

  // The node answers an identity CID from the CID (freedom-ipfsd 0.6.6), so
  // what was network weather before is a failure now.
  test('a 502 without an error code fails, quoting the body', async () => {
    const node = fakeNode([{ status: 502, body: 'no provider answered: connection refused' }]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      'identity CID /ipfs/bafkqaaa returned HTTP 502, body "no provider answered: connection refused"'
    );
    expect(warnings()).toEqual([]);
  });

  test('a 502 without an error code whose body stalls fails on its head, without waiting', async () => {
    let body;
    const node = fakeNode([
      { status: 502, stream: (signal) => (body = stalledBody(signal, 'routing')).stream },
    ]);
    await expect(loadLocalContent(node, farDeadline)).rejects.toThrow(
      'HTTP 502, body "routing", then stalled'
    );
    expect(body.state).toEqual({ aborted: false, cancelled: true });
  });

  test('the service head deadline fails', async () => {
    const error = Object.assign(new Error('no response headers in time'), { code: 'deadline' });
    const node = fakeNode([{ error }]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      'identity CID /ipfs/bafkqaaa: no response headers in time'
    );
    expect(warnings()).toEqual([]);
  });

  test('no head before our deadline fails', async () => {
    const node = fakeNode([{ hang: true }]);
    await expect(loadLocalContent(node, nearDeadline)).rejects.toThrow(
      'identity CID /ipfs/bafkqaaa sent no head within 50ms'
    );
    expect(warnings()).toEqual([]);
  });

  test('a 502 carrying a freedom-ipfs error code fails', async () => {
    const node = fakeNode([
      {
        status: 502,
        body: 'bad block',
        headers: { 'x-freedom-ipfs-error-code': 'block_invalid' },
      },
    ]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      'HTTP 502 (x-freedom-ipfs-error-code: block_invalid), body "bad block"'
    );
  });

  test('a 503 gateway_busy whose body never ends fails on its head, without waiting', async () => {
    let body;
    const node = fakeNode([
      {
        status: 503,
        headers: gatewayBusy,
        stream: (signal) => (body = stalledBody(signal, 'busy')).stream,
      },
    ]);
    await expect(loadLocalContent(node, farDeadline)).rejects.toThrow(
      'HTTP 503 (x-freedom-ipfs-error-code: gateway_busy), body "busy", then stalled'
    );
    expect(body.state).toEqual({ aborted: false, cancelled: true });
  });

  test('a 200 with an empty body that carries an error code fails', async () => {
    const node = fakeNode([
      { status: 200, body: '', headers: { 'x-freedom-ipfs-error-code': 'internal' } },
    ]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      'HTTP 200 (x-freedom-ipfs-error-code: internal), body ""'
    );
  });

  test('an error code is quoted up to 100 characters', async () => {
    const code = 'c'.repeat(150);
    const node = fakeNode([
      { status: 502, body: '', headers: { 'x-freedom-ipfs-error-code': code } },
    ]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      `(x-freedom-ipfs-error-code: ${'c'.repeat(100)}... (150 chars))`
    );
  });

  test('a 200 with a non-empty body fails, quoting a bounded part of it', async () => {
    const node = fakeNode([{ status: 200, body: 'x'.repeat(500) }]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      `HTTP 200, body starting "${'x'.repeat(200)}" (first 200 of 500+ chars), expected an empty body`
    );
  });

  test('a 200 that sends one byte and then stalls fails at that byte', async () => {
    let body;
    const node = fakeNode([
      { status: 200, stream: (signal) => (body = stalledBody(signal, 'x')).stream },
    ]);
    await expect(loadLocalContent(node, farDeadline)).rejects.toThrow(
      'HTTP 200, body starting "x", expected an empty body'
    );
    expect(body.state).toEqual({ aborted: false, cancelled: true });
  });

  test('a 200 whose empty body never ends fails', async () => {
    const node = fakeNode([{ status: 200, stream: (signal) => stalledBody(signal).stream }]);
    await expect(loadLocalContent(node, nearDeadline)).rejects.toThrow(
      'HTTP 200, but its empty body did not end within 50ms'
    );
  });

  test('FREEDOM_IPFSD_SMOKE_IDENTITY no longer softens it', async () => {
    const saved = process.env.FREEDOM_IPFSD_SMOKE_IDENTITY;
    process.env.FREEDOM_IPFSD_SMOKE_IDENTITY = 'warn';
    try {
      const node = fakeNode([{ status: 502, body: 'routing' }]);
      await expect(loadLocalContent(node)).rejects.toThrow('HTTP 502');
      expect(warnings()).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.FREEDOM_IPFSD_SMOKE_IDENTITY;
      else process.env.FREEDOM_IPFSD_SMOKE_IDENTITY = saved;
    }
  });
});
