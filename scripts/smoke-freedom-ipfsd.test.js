const { fetchLiveWithRetry, loadLocalContent } = require('./smoke-freedom-ipfsd');

function fakeNode(responses, { healthy = true } = {}) {
  const calls = [];
  return {
    calls,
    isHealthy: () => healthy,
    request: async (req) => {
      calls.push(req.path);
      const next = responses.shift();
      if (next.error) throw next.error;
      return new Response(next.body, { status: next.status, headers: next.headers });
    },
  };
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

  test('a network failure on a tiny budget is reported with one real attempt, not zero', async () => {
    const node = fakeNode([{ status: 504, body: 'timeout' }]);
    const result = await fetchLiveWithRetry(node, { ...base, budgetMs: 0 });
    expect(node.calls).toHaveLength(1);
    expect(result.failures).toHaveLength(1);
    expect(result.summary).toMatch(/after 1 attempt\(s\)/);
  });
});

describe('loadLocalContent (the identity-CID leg)', () => {
  const savedMode = process.env.FREEDOM_IPFSD_SMOKE_IDENTITY;
  let log;

  beforeEach(() => {
    delete process.env.FREEDOM_IPFSD_SMOKE_IDENTITY;
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
    if (savedMode === undefined) delete process.env.FREEDOM_IPFSD_SMOKE_IDENTITY;
    else process.env.FREEDOM_IPFSD_SMOKE_IDENTITY = savedMode;
  });

  const warnings = () =>
    log.mock.calls.map(([line]) => line).filter((line) => line.startsWith('::warning'));
  const routerFailure = { status: 502, body: 'no provider answered: connection refused' };

  test('a 200 with an empty body passes', async () => {
    const node = fakeNode([{ status: 200, body: '' }]);
    await expect(loadLocalContent(node)).resolves.toMatchObject({
      path: '/ipfs/bafkqaaa',
      status: 200,
      bytes: 0,
    });
    expect(node.calls).toEqual(['/ipfs/bafkqaaa']);
    expect(warnings()).toEqual([]);
  });

  test('a 502 without an error code warns in warn mode, quoting the body', async () => {
    const node = fakeNode([routerFailure]);
    await expect(loadLocalContent(node)).resolves.toMatchObject({ mode: 'warn', skipped: true });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/^::warning title=freedom-ipfs identity-CID leg skipped::/);
    expect(warnings()[0]).toContain('HTTP 502, body "no provider answered: connection refused"');
  });

  test('the service head deadline warns in warn mode', async () => {
    const error = Object.assign(new Error('no response headers in time'), { code: 'deadline' });
    const node = fakeNode([{ error }]);
    await expect(loadLocalContent(node)).resolves.toMatchObject({ skipped: true });
    expect(warnings()[0]).toContain('no response headers in time');
  });

  test('a 502 without an error code fails in strict mode', async () => {
    process.env.FREEDOM_IPFSD_SMOKE_IDENTITY = 'strict';
    const node = fakeNode([routerFailure]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      /HTTP 502, body "no provider answered.*FREEDOM_IPFSD_SMOKE_IDENTITY=strict/
    );
    expect(warnings()).toEqual([]);
  });

  test('network weather on a node that went unhealthy fails', async () => {
    const node = fakeNode([routerFailure], { healthy: false });
    await expect(loadLocalContent(node)).rejects.toThrow(/became unhealthy/);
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
    expect(warnings()).toEqual([]);
  });

  test('a 503 gateway_busy fails', async () => {
    const node = fakeNode([
      { status: 503, body: 'busy', headers: { 'x-freedom-ipfs-error-code': 'gateway_busy' } },
    ]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      'HTTP 503 (x-freedom-ipfs-error-code: gateway_busy)'
    );
    expect(warnings()).toEqual([]);
  });

  test('a 200 with a non-empty body fails, quoting a bounded part of it', async () => {
    const node = fakeNode([{ status: 200, body: 'x'.repeat(500) }]);
    await expect(loadLocalContent(node)).rejects.toThrow(
      `HTTP 200, body "${'x'.repeat(200)}" (first 200 of 500 chars), expected an empty body`
    );
    expect(warnings()).toEqual([]);
  });

  test('the leg cannot be switched off', async () => {
    process.env.FREEDOM_IPFSD_SMOKE_IDENTITY = '0';
    const node = fakeNode([{ status: 200, body: '' }]);
    await expect(loadLocalContent(node)).rejects.toThrow(/cannot skip/);
    expect(node.calls).toEqual([]);
  });
});
