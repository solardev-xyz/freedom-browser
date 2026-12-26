const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

/** A fake CoreClient: `handle(method, params)` returns a result or throws. */
class FakeCore extends EventEmitter {
  constructor(handle) {
    super();
    this.handle = handle;
    this.calls = [];
    this.ready = Promise.resolve();
  }

  async request(method, params, context, options) {
    this.calls.push({ method, params, context, options });
    return this.handle(method, params, this);
  }

  whenReady() {
    return this.ready;
  }
}

function coreError(code, message) {
  return Object.assign(new Error(message), { code });
}

function load(core, relay = null) {
  jest.resetModules();
  jest.doMock('./core-process', () => ({ getCoreClient: () => core, getLedgerRelay: () => relay }));
  const mod = require('./vault-backend');
  mod._internal.reset();
  return mod;
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const FP = 'a'.repeat(64);

describe('vaultBackend', () => {
  test('requests go out as shell with base64 secrets; results decode', async () => {
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      if (method === 'vault.create') {
        return { mnemonic_b64: b64('abandon about'), addresses: { user_wallet: '0x1' } };
      }
      if (method === 'vault.export_private_key') return { private_key_hex: '0xabc' };
      return {};
    });
    const { vaultBackend } = load(core);
    const created = await vaultBackend.createVault('pässwörd1', 128);
    expect(created).toEqual({ mnemonic: 'abandon about', addresses: { user_wallet: '0x1' } });
    const create = core.calls.find((c) => c.method === 'vault.create');
    expect(create.context).toEqual({ caller: 'shell' });
    expect(create.params).toMatchObject({ password_b64: b64('pässwörd1'), words: 12 });
    await expect(vaultBackend.exportPrivateKey('pw', 2)).resolves.toBe('0xabc');
    expect(core.calls.at(-1).params).toEqual({ password_b64: b64('pw'), account: 2 });
  });

  test('core errors keep their JS message and code', async () => {
    const core = new FakeCore(() => {
      throw coreError('incorrect_password', 'Incorrect password');
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.unlock('nope')).rejects.toMatchObject({
      code: 'incorrect_password',
      message: 'Incorrect password',
    });
  });

  // freedom-core design 0013, "One writer per store": a store's requests
  // pass `requiresStore(name)`, checked by the client against the hello of
  // the process the request is written to; every other request none.
  test('call passes requires through to the client, and null without one', async () => {
    const core = new FakeCore(() => ({ count: 0 }));
    const { _internal } = load(core);
    const requires = () => true;
    await _internal.call('payments.get_count', { filters: {} }, null, { requires });
    await _internal.call('payments.get_count', { filters: {} }, 'chrome', { requires });
    await _internal.call('vault.status');
    expect(core.calls.map(({ method, context, options }) => [method, context, options])).toEqual([
      ['payments.get_count', { caller: 'shell' }, { watchdogMs: 15_000, requires }],
      ['payments.get_count', { caller: 'chrome' }, { watchdogMs: 15_000, requires }],
      ['vault.status', { caller: 'shell' }, { watchdogMs: 15_000, requires: null }],
    ]);
  });

  test('a requirement the core client refuses keeps its code', async () => {
    const core = new FakeCore(() => {
      throw coreError('requirement_unmet', "The core can't take this request");
    });
    const { _internal } = load(core);
    await expect(
      _internal.call('payments.get_count', { filters: {} }, null, { requires: () => false })
    ).rejects.toMatchObject({ name: 'VaultBackendError', code: 'requirement_unmet' });
  });

  // freedom-core design 0016, D7: a request that drives a Ledger goes with
  // the client's device watchdog, from its params (core-deadlines.js
  // `deviceWatchdogMs`); `call`, whose watchdog takes no params, refuses
  // it unsent.
  test("ledgerCall sends a Ledger's request under the device watchdog, and any other under its plain one", async () => {
    const core = new FakeCore(() => ({}));
    const { _internal } = load(core);
    const ledger = { kind: 'ledger', index: 3 };
    const onSent = () => {};
    const { signal } = new AbortController();
    const requires = () => true;
    const page = {
      origin: 'https://a.example',
      top_origin: 'https://a.example',
      frame: 0,
      navigation: 1,
    };
    await _internal.ledgerCall('sign.transaction', { key: ledger, tx: {} }, null, {
      onSent,
      signal,
    });
    await _internal.ledgerCall('sign.typed_data', { key: ledger }, page, { requires });
    await _internal.ledgerCall(
      'ledger.accounts',
      { scheme: 'bip44', start: 0, count: 5 },
      'chrome'
    );
    await _internal.ledgerCall('ledger.add', { scheme: 'legacy', index: 1 });
    await _internal.ledgerCall('x402.settle', { reservation: 'r', typed_data: {} });
    await _internal.ledgerCall('sign.message', { key: { kind: 'account', index: 0 } });
    await _internal.ledgerCall('x402.settle', { reservation: 'r', outcome: 'spent' });
    // SAFE-3's: the classifier's two Safe forms.
    await _internal.ledgerCall('safe.sign_owner', { safe: 7, owner: 2 }, null, {
      ledgerOwner: true,
    });
    await _internal.ledgerCall('safe.message_sign', { safe: 7, session: 's' });
    const none = { onSent: null, signal: null, requires: null };
    expect(core.calls.map(({ method, context, options }) => [method, context, options])).toEqual([
      [
        'sign.transaction',
        { caller: 'shell' },
        { deviceWatchdogMs: 315_000, onSent, signal, requires: null },
      ],
      [
        'sign.typed_data',
        { caller: 'page', page },
        { deviceWatchdogMs: 315_000, ...none, requires },
      ],
      ['ledger.accounts', { caller: 'chrome' }, { deviceWatchdogMs: 315_000, ...none }],
      ['ledger.add', { caller: 'shell' }, { deviceWatchdogMs: 315_000, ...none }],
      ['x402.settle', { caller: 'shell' }, { deviceWatchdogMs: 315_000, ...none }],
      ['sign.message', { caller: 'shell' }, { watchdogMs: 15_000, ...none }],
      ['x402.settle', { caller: 'shell' }, { watchdogMs: 15_000, ...none }],
      ['safe.sign_owner', { caller: 'shell' }, { deviceWatchdogMs: 435_000, ...none }],
      ['safe.message_sign', { caller: 'shell' }, { watchdogMs: 135_000, ...none }],
    ]);
    // Not a device-class method, or a page it can't send for: unsent.
    await expect(_internal.ledgerCall('vault.status', {})).rejects.toMatchObject({
      name: 'VaultBackendError',
      message: expect.stringMatching(/not a device-class method/),
    });
    await expect(_internal.ledgerCall('ledger.add', {}, { origin: null })).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    expect(core.calls).toHaveLength(9);
  });

  test('call refuses a request that drives a Ledger, unsent: its watchdog would be the immediate 15 s', async () => {
    const core = new FakeCore(() => ({}));
    const { vaultBackend, _internal } = load(core);
    const ledger = { kind: 'ledger', index: 0 };
    const refused = [
      _internal.call('sign.transaction', { key: ledger, tx: {} }),
      _internal.call('x402.settle', { reservation: 'r', typed_data: {} }),
      vaultBackend.x402.settle({ reservation: 'r', typed_data: {} }),
    ];
    for (const request of refused) {
      await expect(request).rejects.toMatchObject({
        name: 'VaultBackendError',
        code: 'invalid_argument',
        message: 'A Ledger request goes through ledgerCall',
      });
    }
    // Every ledger.* request drives the device.
    for (const method of ['ledger.accounts', 'ledger.add']) {
      await expect(_internal.call(method, {})).rejects.toMatchObject({
        code: 'invalid_argument',
        message: 'A Ledger request goes through ledgerCall',
      });
    }
    expect(core.calls).toEqual([]);
    // The vault's own keys still go, under the immediate 15 s.
    await vaultBackend.sign.transaction({ kind: 'account', index: 0 }, {});
    await vaultBackend.x402.settle({ reservation: 'r', outcome: 'spent' });
    expect(core.calls.map(({ method, options }) => [method, options.watchdogMs])).toEqual([
      ['sign.transaction', 15_000],
      ['x402.settle', 15_000],
    ]);
  });

  // freedom-core #702 (cored 0.48.0, the pinned core): `expect`, the signer
  // the caller expects, goes at the top level beside the authorization, and
  // only when one is given; a rule's send passes on the core's own.
  test("sign.*'s expect goes beside the authorization as given, and not at all without one", async () => {
    const core = new FakeCore(() => ({ raw: '0x', hash: '0x', signature: '0x' }));
    const { vaultBackend } = load(core);
    const key = { kind: 'account', index: 0 };
    const page = { origin: 'https://app.example', top_origin: 'https://app.example', frame: 1, navigation: 1 };
    const expect_ = { address: '0x' + 'Ab'.repeat(20), kind: 'vault' };
    const standing = { standing: { paused: false } };
    await vaultBackend.sign.transaction(key, { type: 2 }, { authorization: standing, page, expect: expect_ });
    await vaultBackend.sign.message(key, Uint8Array.from([1]), { authorization: { token: 't' }, expect: expect_ });
    await vaultBackend.sign.typedData(key, {}, '0x' + '00'.repeat(32), { expect: expect_ });
    await vaultBackend.sign.transaction(key, { type: 2 }, { authorization: standing, page, expect: null });
    await vaultBackend.sign.transaction(key, { type: 2 });
    expect(core.calls.map(({ method, params }) => [method, params])).toEqual([
      ['sign.transaction', { key, tx: { type: 2 }, authorization: standing, expect: expect_ }],
      ['sign.message', { key, message: '0x01', authorization: { token: 't' }, expect: expect_ }],
      ['sign.typed_data', { key, typed_data: {}, expected_hash: '0x' + '00'.repeat(32), expect: expect_ }],
      ['sign.transaction', { key, tx: { type: 2 }, authorization: standing }],
      ['sign.transaction', { key, tx: { type: 2 } }],
    ]);
  });

  // freedom-core #702: the account that would sign isn't the one expected
  // (`signer_changed`), or its index names two records (`invalid_argument`,
  // `ACCOUNT_INDEX_SHARED`, with or without `expect`): main's words, the
  // core's data kept, sent once and never again. A shared index is the
  // duplicate account's refusal (`ACCOUNT_AMBIGUOUS`, wallet/account-resolve.js).
  test("signer_changed and a shared index are refused in main's words, once, the code and data kept", async () => {
    const refusals = [
      Object.assign(new Error("The account that would sign isn't the one approved"), { code: 'signer_changed', data: { index: 3 } }),
      Object.assign(new Error('More than one account has index 3; none signs'), {
        code: 'invalid_argument',
        data: { code: 'ACCOUNT_INDEX_SHARED' },
      }),
    ];
    for (const refusal of refusals) {
      const core = new FakeCore(() => {
        throw refusal;
      });
      const { vaultBackend } = load(core);
      const key = { kind: 'account', index: 3 };
      const options = { authorization: { token: 't', handle: 'h' }, expect: { address: '0x' + '11'.repeat(20), kind: 'vault' } };
      const failed = await vaultBackend.sign.transaction(key, {}, options).catch((err) => err);
      const code = refusal.code === 'signer_changed' ? 'signer_changed' : 'ACCOUNT_AMBIGUOUS';
      expect(failed).toMatchObject({ name: 'VaultBackendError', code, data: refusal.data });
      expect(failed.message).toBe(
        refusal.code === 'signer_changed'
          ? 'The account changed while you were approving; nothing was signed. Please review it again.'
          : "Two accounts in your wallet have this account's number, so Freedom can't tell which one this is."
      );
      // x402's and a phone job's refusal read the same.
      await expect(vaultBackend.x402.authorize({ account: 3, authorization: { token: 't' } })).rejects.toMatchObject({
        code,
        message: failed.message,
      });
      expect(core.calls.map(({ method }) => method)).toEqual(['sign.transaction', 'x402.authorize']);
    }
    // Any other invalid_argument keeps the core's message.
    const core = new FakeCore(() => {
      throw Object.assign(new Error('key: expected an object'), { code: 'invalid_argument', data: { code: 'OTHER' } });
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.sign.transaction({ kind: 'account', index: 0 }, {})).rejects.toMatchObject({
      code: 'invalid_argument',
      message: 'key: expected an object',
    });
  });

  // freedom-core design 0016, LDG-3's PR 7: a Ledger key's sign.* goes
  // through main's relay (`deviceCall`), never through `call`.
  describe("a Ledger key's sign.* (deviceCall)", () => {
    const LEDGER = { kind: 'ledger', index: 1000000, path: "44'/60'/0'/0/0", address: '0x' + '11'.repeat(20) };
    const PAGE = { origin: 'https://a.example', top_origin: 'https://a.example', frame: 0, navigation: 1 };

    /** A relay double: `prepare` gives `prepared`, `open` the handle (or throws `openError`). */
    function fakeRelay({ prepared = { ok: true, operation: 'sign.message' }, openError = null } = {}) {
      const handle = { close: jest.fn(), stopped: null };
      const relay = {
        handle,
        prepare: jest.fn(() => prepared),
        open: jest.fn(() => {
          if (openError) throw openError;
          return handle;
        }),
      };
      return relay;
    }

    /** A core that reports the request written (`onSent`), then answers with `answer(options)`. */
    function sendingCore(answer = () => ({ signature: '0xsig' })) {
      return new FakeCore((_method, _params, self) => {
        const { options } = self.calls.at(-1);
        options.onSent?.(9, 2);
        return answer(options);
      });
    }

    test("prepared from main's params and the key's path, sent under the device watchdog with requires vault_meta, opened from onSent, closed at its end", async () => {
      const core = sendingCore();
      const relay = fakeRelay();
      const { vaultBackend } = load(core, relay);
      const beforeSign = async () => {};
      const hashOnlySurface = async () => true;
      const authorization = { token: 'T', handle: 'h' };
      await expect(
        vaultBackend.sign.message(LEDGER, Buffer.from('hi'), { authorization, page: PAGE, beforeSign, hashOnlySurface })
      ).resolves.toBe('0xsig');
      const params = { key: LEDGER, message: '0x6869', authorization };
      expect(relay.prepare).toHaveBeenCalledWith({ method: 'sign.message', params, path: LEDGER.path });
      expect(core.calls).toHaveLength(1);
      const [{ method, params: sent, context, options }] = core.calls;
      expect([method, sent, context]).toEqual(['sign.message', params, { caller: 'page', page: PAGE }]);
      expect(options).toMatchObject({ deviceWatchdogMs: 315_000, signal: expect.any(AbortSignal) });
      expect(options.requires({ store_moved: ['vault_meta'] })).toBe(true);
      expect(options.requires({ store_moved: ['intents'] })).toBe(false);
      expect(relay.open).toHaveBeenCalledTimes(1);
      const [sentAs, capture] = relay.open.mock.calls[0];
      expect(sentAs).toEqual({ id: 9, generation: 2 });
      expect(capture).toEqual({
        prepared: relay.prepare.mock.results[0].value,
        controller: expect.any(AbortController),
        beforeSign,
        hashOnlySurface,
      });
      // Its signal is the one main sent the request with: aborting it is main's own cancel.
      expect(capture.controller.signal).toBe(options.signal);
      expect(relay.handle.close).toHaveBeenCalledTimes(1);
      // The other two go the same way, under shell without a page.
      await vaultBackend.sign.transaction(LEDGER, { type: 2 });
      await vaultBackend.sign.typedData(LEDGER, { domain: {} }, '0x' + 'ab'.repeat(32), { primaryType: 'Mail' });
      expect(core.calls.map((c) => [c.method, c.context, c.options.deviceWatchdogMs])).toEqual([
        ['sign.message', { caller: 'page', page: PAGE }, 315_000],
        ['sign.transaction', { caller: 'shell' }, 315_000],
        ['sign.typed_data', { caller: 'shell' }, 315_000],
      ]);
      expect(core.calls[2].params).toEqual({
        key: LEDGER,
        typed_data: { domain: {} },
        expected_hash: '0x' + 'ab'.repeat(32),
        primary_type: 'Mail',
      });
      expect(relay.handle.close).toHaveBeenCalledTimes(3);
    });

    test.each([
      ['device-bounds', 'device_failed', { ledger: 'LEDGER_TOO_LARGE' }, 'Ledger device failed'],
      ['empty-message', 'device_failed', { ledger: 'LEDGER_EMPTY_MESSAGE' }, 'Ledger device failed'],
      ['not-canonical', 'device_failed', { ledger: 'LEDGER_TYPE_NOT_CANONICAL' }, 'Ledger device failed'],
      ['hash-mismatch', 'invalid_argument', { rule: 'payload', reason: 'hash-mismatch' }, 'The typed data changed after it was confirmed'],
      ['path-strict', 'invalid_argument', { rule: 'payload', reason: 'path-strict' }, "A Ledger can't sign this request"],
      ['typed-data', 'invalid_argument', { rule: 'payload', reason: 'typed-data' }, "A Ledger can't sign this request"],
    ])("a stream main can't derive (%s): refused unsent, as the core would", async (reason, code, data, message) => {
      const core = sendingCore();
      const relay = fakeRelay({ prepared: { ok: false, rule: 'payload', reason } });
      const { vaultBackend } = load(core, relay);
      await expect(vaultBackend.sign.message(LEDGER, Buffer.from('x'), { authorization: { token: 'T' } })).rejects.toMatchObject({
        name: 'VaultBackendError',
        code,
        data,
        message,
      });
      expect(core.calls).toEqual([]);
      expect(relay.open).not.toHaveBeenCalled();
    });

    test("the caller's last check refused it: the caller gets that refusal, not the cancel", async () => {
      const refusal = Object.assign(new Error('custody lost'), { code: 'SIGNING_NOT_CONFIRMED' });
      const relay = fakeRelay();
      const core = sendingCore(() => {
        relay.handle.stopped = refusal;
        throw coreError('cancelled', 'Cancelled');
      });
      const { vaultBackend } = load(core, relay);
      await expect(vaultBackend.sign.message(LEDGER, Buffer.from('x'), { beforeSign: async () => {} })).rejects.toBe(refusal);
      expect(relay.handle.close).toHaveBeenCalledTimes(1);
    });

    test("the caller's signal is main's own cancel: the request's controller aborts", async () => {
      let sentSignal = null;
      const core = sendingCore(
        (options) =>
          new Promise((_resolve, reject) => {
            sentSignal = options.signal;
            const cancelled = () => reject(coreError('cancelled', 'Cancelled'));
            if (options.signal.aborted) cancelled();
            else options.signal.addEventListener('abort', cancelled);
          })
      );
      const relay = fakeRelay();
      const { vaultBackend } = load(core, relay);
      const controller = new AbortController();
      const pending = vaultBackend.sign.message(LEDGER, Buffer.from('x'), { signal: controller.signal });
      await Promise.resolve();
      expect(sentSignal.aborted).toBe(false);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
      expect(sentSignal.aborted).toBe(true);
      expect(relay.handle.close).toHaveBeenCalledTimes(1);
      // Aborted before it is sent: the request goes out already cancelled.
      const late = vaultBackend.sign.message(LEDGER, Buffer.from('x'), { signal: controller.signal });
      await expect(late).rejects.toMatchObject({ code: 'cancelled' });
      expect(core.calls.at(-1).options.signal.aborted).toBe(true);
    });

    test("a parent the relay won't open is cancelled at once, with the relay's error", async () => {
      const openError = new Error('The Ledger runs on its JS backend: the relay opens no parent');
      let sentSignal = null;
      const core = sendingCore((options) => {
        sentSignal = options.signal;
        throw coreError('cancelled', 'Cancelled');
      });
      const { vaultBackend } = load(core, fakeRelay({ openError }));
      await expect(vaultBackend.sign.message(LEDGER, Buffer.from('x'))).rejects.toBe(openError);
      expect(sentSignal.aborted).toBe(true);
    });

    test('no relay (no core client): core_unavailable, unsent', async () => {
      const core = sendingCore();
      const { vaultBackend } = load(core, null);
      await expect(vaultBackend.sign.message(LEDGER, Buffer.from('x'))).rejects.toMatchObject({
        code: 'core_unavailable',
      });
      expect(core.calls).toEqual([]);
    });
  });

  // design 0013, "The intent journal" (PRF-6(b)): sixteen shell methods,
  // each with the store's `requires`, whose INTENT_* refusals keep their code.
  test('intents.* go as shell with the intents requirement, and keep the INTENT_* codes', async () => {
    const core = new FakeCore((method, params) => {
      if (method === 'intents.void') {
        throw Object.assign(coreError('invalid_argument', "This payment can't be voided: x."), {
          data: { code: 'INTENT_VOID_REFUSED' },
        });
      }
      if (method === 'intents.commit') {
        throw Object.assign(coreError('storage', "Could not save the wallet's payment record."), {
          data: { code: 'INTENT_WRITE_FAILED' },
        });
      }
      if (method === 'intents.track') {
        throw Object.assign(coreError('invalid_argument', 'Invalid parameters'), { data: {} });
      }
      return { method, params };
    });
    const { vaultBackend } = load(core);
    const { requiresStore } = require('./core-client');
    const run = 'run-0123456789';
    const id = { intent_id: 'i-0123456789' };
    const calls = [
      [
        'commit',
        { run, chain_id: 1, sender: '0x1', nonce: 0, hash: '0x2', raw: '0x3', via: 'original' },
      ],
      ['handoff', { run, ...id }],
      ['outcome', { run, ...id, handoff_id: 'h', outcome: 'sent' }],
      ['settle', { run, ...id, label: 'paid', hash: null, block: 1 }],
      ['void', { run, ...id, lock: true }],
      ['retire', { run, ...id, block: 1, hashes: ['0x2'], lock: true }],
      ['track', { run, ...id, bracket: null }],
      ['withdrawOrigin', id],
      ['compact', undefined],
      ['get', id],
      ['byKey', { key: 'k' }],
      ['held', undefined],
      ['list', undefined],
      ['heldNonces', { chain_id: 1, sender: '0x1' }],
      ['usage', undefined],
      ['voidRefusal', { ...id, run }],
      // cored 0.48.0's bounded reads (freedom-core #700).
      ['heldPage', { limit: 100, cursor: `1:0x${'ab'.repeat(20)}:0:i-0123456789` }],
      ['fields', { ...id, offset: 0 }],
      ['hashes', { ...id, limit: 100, cursor: 0 }],
    ];
    const answers = [];
    for (const [name, params] of calls) {
      answers.push(
        await vaultBackend.intents[name](params).then(
          (result) => result,
          (err) => ({ code: err.code, name: err.name, message: err.message })
        )
      );
    }
    expect(Object.keys(vaultBackend.intents).sort()).toEqual(calls.map(([name]) => name).sort());
    expect(core.calls.map((c) => c.method)).toEqual([
      'intents.commit',
      'intents.handoff',
      'intents.outcome',
      'intents.settle',
      'intents.void',
      'intents.retire',
      'intents.track',
      'intents.withdraw_origin',
      'intents.compact',
      'intents.get',
      'intents.by_key',
      'intents.held',
      'intents.list',
      'intents.held_nonces',
      'intents.usage',
      'intents.void_refusal',
      'intents.held_page',
      'intents.fields',
      'intents.hashes',
    ]);
    calls.forEach(([, params], i) => {
      expect(core.calls[i].params).toEqual(params ?? {});
      expect(core.calls[i].context).toEqual({ caller: 'shell' });
    });
    // One requirement for all: the `intents` echo.
    const [requires] = new Set(core.calls.map((c) => c.options.requires));
    expect(new Set(core.calls.map((c) => c.options.requires)).size).toBe(1);
    expect(requires({ store_moved: ['intents'] })).toBe(true);
    expect(requires({ store_moved: ['vault_meta'] })).toBe(false);
    expect(requires({})).toBe(requiresStore('intents')({}));
    expect(answers[0]).toEqual({
      code: 'INTENT_WRITE_FAILED',
      name: 'VaultBackendError',
      message: "Could not save the wallet's payment record.",
    });
    expect(answers[4]).toMatchObject({ code: 'INTENT_VOID_REFUSED', name: 'VaultBackendError' });
    // The members' own error has no code: it stays invalid_argument.
    expect(answers[6]).toMatchObject({ code: 'invalid_argument', message: 'Invalid parameters' });
    expect(answers[9]).toEqual({ method: 'intents.get', params: id });
  });

  // payment-history.sqlite's methods (design 0013, PRF-6(c)): each with
  // `requires: requiresStore('payments')`, the reads and clear as the chrome
  // or as main, the rest as main; a refusal thrown again as the class the
  // core names (G13), and anything else keeping its code.
  test('payments.*: wire shapes, callers, requires and the refusals’ classes', async () => {
    const record = { id: 1, kind: 'x402', status: 'settled' };
    const answers = {
      'payments.append': { payment: record },
      'payments.update': { payment: null },
      'payments.mark_confirmed': { payment: record },
      'payments.mark_failed': { payment: record },
      'payments.mark_dropped': { payment: null },
      'payments.set_dropped_seen': {},
      'payments.pending': { payments: [{ id: 1, tx_hash: '0x1' }] },
      'payments.get_recent': { payments: [record] },
      'payments.get_by_id': { payment: record },
      'payments.get_count': { count: 3 },
      'payments.clear': { removed: 2 },
    };
    const core = new FakeCore((method) => answers[method]);
    const { vaultBackend } = load(core);
    const { requiresStore } = require('./core-client');
    const p = vaultBackend.payments;
    expect(Object.keys(p).sort()).toEqual(
      [
        'append',
        'update',
        'markConfirmed',
        'markFailed',
        'markDropped',
        'setDroppedSeen',
        'pending',
        'getRecent',
        'getById',
        'getCount',
        'clear',
      ].sort()
    );
    expect(await p.append({ kind: 'x402' })).toEqual(record);
    expect(await p.update(1, { status: 'confirmed' })).toBeNull();
    expect(await p.markConfirmed(1, { gasUsed: '1' })).toEqual(record);
    expect(await p.markFailed(1, { reason: 'r' })).toEqual(record);
    expect(await p.markDropped(1)).toBeNull();
    expect(await p.setDroppedSeen(1, null)).toBeUndefined();
    expect(await p.pending()).toEqual([{ id: 1, tx_hash: '0x1' }]);
    expect(await p.getRecent({ kind: 'x402' }, 'chrome')).toEqual([record]);
    expect(await p.getById(1)).toEqual(record);
    expect(await p.getCount({}, 'chrome')).toBe(3);
    expect(await p.clear('chrome')).toBe(2);
    expect(core.calls.map((c) => [c.method, c.params, c.context.caller])).toEqual([
      ['payments.append', { entry: { kind: 'x402' } }, 'shell'],
      ['payments.update', { id: 1, patch: { status: 'confirmed' } }, 'shell'],
      ['payments.mark_confirmed', { id: 1, receipt: { gasUsed: '1' } }, 'shell'],
      ['payments.mark_failed', { id: 1, info: { reason: 'r' } }, 'shell'],
      ['payments.mark_dropped', { id: 1 }, 'shell'],
      ['payments.set_dropped_seen', { id: 1, seen_at: null }, 'shell'],
      ['payments.pending', {}, 'shell'],
      ['payments.get_recent', { filters: { kind: 'x402' } }, 'chrome'],
      ['payments.get_by_id', { id: 1 }, 'shell'],
      ['payments.get_count', { filters: {} }, 'chrome'],
      ['payments.clear', {}, 'chrome'],
    ]);
    // One requirement for all: the `payments` echo, under the immediate watchdog.
    const [requires] = new Set(core.calls.map((c) => c.options.requires));
    expect(new Set(core.calls.map((c) => c.options.requires)).size).toBe(1);
    expect(requires({ store_moved: ['payments'] })).toBe(true);
    expect(requires({ store_moved: ['vault_meta', 'intents'] })).toBe(false);
    expect(requires({})).toBe(requiresStore('payments')({}));
    expect(new Set(core.calls.map((c) => c.options.watchdogMs))).toEqual(new Set([15_000]));

    const refusing = new FakeCore((method) => {
      if (method === 'payments.append') {
        throw Object.assign(coreError('invalid_argument', "payment-history: unknown kind 'x'"), {
          data: { name: 'Error' },
        });
      }
      if (method === 'payments.get_recent') {
        throw Object.assign(
          coreError('invalid_argument', "Cannot read properties of null (reading 'kind')"),
          {
            data: { name: 'TypeError' },
          }
        );
      }
      if (method === 'payments.get_count') {
        throw Object.assign(coreError('invalid_argument', 'Invalid parameters'), {
          data: { name: 'EvalError' },
        });
      }
      if (method === 'payments.clear') {
        throw Object.assign(
          coreError('storage', 'The payment history could not be read or written'),
          {
            data: { store: 'payments', kind: 'busy' },
          }
        );
      }
      throw coreError('requirement_unmet', "The core can't take this request");
    });
    const backend = load(refusing).vaultBackend.payments;
    const failure = (promise) =>
      promise.then(
        () => null,
        (err) => err
      );
    const unknown = await failure(backend.append({ kind: 'x' }));
    expect(unknown.constructor).toBe(Error);
    expect(unknown).toMatchObject({
      message: "payment-history: unknown kind 'x'",
      code: 'invalid_argument',
      data: { name: 'Error' },
    });
    const typeError = await failure(backend.getRecent(null));
    expect(typeError).toBeInstanceOf(TypeError);
    expect(typeError.data).toEqual({ name: 'TypeError' });
    // A class the core doesn't name stays the core's answer.
    expect(await failure(backend.getCount({}))).toMatchObject({
      name: 'VaultBackendError',
      code: 'invalid_argument',
    });
    expect(await failure(backend.clear())).toMatchObject({
      name: 'VaultBackendError',
      code: 'storage',
      data: { store: 'payments', kind: 'busy' },
    });
    expect(await failure(backend.pending())).toMatchObject({
      name: 'VaultBackendError',
      code: 'requirement_unmet',
    });
  });

  // vault-meta.json's methods (design 0013, PRF-6(a)): each with
  // `requires: requiresStore('vault_meta')`, as the chrome or as main, the
  // reference's refusals with their codes.
  // Codex's ninth look at #1566: main passes the signer the user approved
  // (`expect`, freedom-core #702) with each of the eleven requests that take
  // it; the pinned core (freedom-cored 0.48.0) takes it on every one. Each
  // carries the approved address and kind, exactly.
  test('`expect` goes with each of the eleven requests that take it, exactly as given', async () => {
    const core = new FakeCore(() => ({ raw: '0x', hash: '0x', signature: '0x', job: 'j', state: {}, session: 's' }));
    const { vaultBackend } = load(core);
    const account = { address: '0x1111111111111111111111111111111111111111', kind: 'vault' };
    const safe = { address: '0x2222222222222222222222222222222222222222', kind: 'safe' };
    const page = { origin: 'https://app.example', top_origin: 'https://app.example', frame: 1, navigation: 2, agent: false };
    await vaultBackend.sign.transaction({ kind: 'account', index: 0 }, { chain_id: '1' }, { expect: account });
    await vaultBackend.sign.message({ kind: 'account', index: 0 }, Buffer.from('hi'), { expect: account });
    await vaultBackend.sign.typedData({ kind: 'account', index: 0 }, { domain: {}, types: {}, message: {} }, '0x' + '00'.repeat(32), { expect: account });
    await vaultBackend.x402.authorize({ account: 0, expect: account });
    await vaultBackend.phone.job({ account: 4, expect: account });
    await vaultBackend.safe.deploy({ safe: 7, expect: safe });
    await vaultBackend.safe.propose({ safe: 7, safe_tx_hash: '0x' + '11'.repeat(32), authorization: { token: 't' }, expect: safe });
    await vaultBackend.safe.execute({ safe: 7, expect: safe });
    await vaultBackend.safe.messageStart({ safe: 7, request: { method: 'personal_sign', params: [] }, authorization: { token: 't' }, expect: safe }, page);
    await vaultBackend.safe.messageSign({ safe: 7, session: 's', expect: safe });
    await vaultBackend.safe.signOwner({ safe: 7, expect: safe });
    expect(core.calls.map(({ method }) => method)).toEqual([
      'sign.transaction',
      'sign.message',
      'sign.typed_data',
      'x402.authorize',
      'phone.job',
      'safe.deploy',
      'safe.propose',
      'safe.execute',
      'safe.message_start',
      'safe.message_sign',
      'safe.sign_owner',
    ]);
    expect(core.calls.map(({ params }) => params.expect)).toEqual([
      account,
      account,
      account,
      account,
      account,
      safe,
      safe,
      safe,
      safe,
      safe,
      safe,
    ]);
  });

  // freedom-core #702: the core's refusals of `expect`, in main's words. A
  // signer that changed asks the user to review it again (nothing retried);
  // a shared index is the duplicate account's refusal.
  test("the core's `signer_changed` and a shared index, in main's words", async () => {
    const core = new FakeCore((method) => {
      if (method === 'sign.message') {
        throw Object.assign(new Error("The account that would sign isn't the one approved"), { code: 'signer_changed', data: { index: 3 } });
      }
      throw Object.assign(new Error('shared'), { code: 'invalid_argument', data: { code: 'ACCOUNT_INDEX_SHARED' } });
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.sign.message({ kind: 'account', index: 3 }, Buffer.from('hi'))).rejects.toMatchObject({
      code: 'signer_changed',
      message: 'The account changed while you were approving; nothing was signed. Please review it again.',
      data: { index: 3 },
    });
    expect(core.calls.filter(({ method }) => method === 'sign.message')).toHaveLength(1);
    await expect(vaultBackend.x402.authorize({ account: 3 })).rejects.toMatchObject({
      code: 'ACCOUNT_AMBIGUOUS',
      message: expect.stringMatching(/^Two accounts in your wallet have this account's number/),
    });
  });

  test('accounts.*: wire shapes, callers and requires', async () => {
    const core = new FakeCore((method) => {
      switch (method) {
        case 'accounts.list':
          return { wallets: [{ index: 0 }] };
        case 'accounts.meta':
          return { meta: { userKnowsPassword: true } };
        case 'accounts.active':
          return { index: 2 };
        case 'accounts.resolve':
          return { metadata: 'ok', unlocked: true, status: 'ok', account: { index: 2, kind: 'vault' } };
        case 'accounts.record_address_check':
          return { address_check: 'matched' };
        case 'accounts.add_mnemonic':
        case 'accounts.add_at_path':
        case 'accounts.add_remote':
          return { wallet: { index: 7 } };
        case 'accounts.preview_path':
          return { path: "m/44'/60'/0'/0/2", address: '0xP', existing_name: null };
        case 'accounts.preview_import':
        case 'accounts.import':
          return { rows: [{ kind: 'same' }] };
        default:
          return { durable: false };
      }
    });
    const { vaultBackend } = load(core);
    const { accounts } = vaultBackend;
    await expect(accounts.list('chrome')).resolves.toEqual([{ index: 0 }]);
    await expect(accounts.list()).resolves.toEqual([{ index: 0 }]);
    await expect(accounts.meta('chrome')).resolves.toEqual({ userKnowsPassword: true });
    await expect(accounts.active()).resolves.toBe(2);
    // `accounts.resolve` (freedom-browser #1566): the question as asked, the
    // core's whole answer back (wallet/account-resolve.js reads it).
    await expect(accounts.resolve({ index: 2 }, 'chrome')).resolves.toEqual({
      metadata: 'ok',
      unlocked: true,
      status: 'ok',
      account: { index: 2, kind: 'vault' },
    });
    await accounts.resolve({ address: '0xB', prefer_index: 2 });
    await accounts.resolve();
    await expect(accounts.addMnemonic('Spare', 'chrome')).resolves.toEqual({ index: 7 });
    await expect(accounts.addMnemonic(undefined)).resolves.toEqual({ index: 7 });
    await expect(accounts.previewPath("m/44'/60'/0'/0/02", 'chrome')).resolves.toEqual({
      path: "m/44'/60'/0'/0/2",
      address: '0xP',
      existingName: null,
    });
    await expect(accounts.addAtPath('MetaMask', "m/44'/60'/0'/0/2", 'chrome')).resolves.toEqual({
      index: 7,
    });
    // An account list file's accounts (#1037): main's own, as it read them.
    const list = [{ type: 'remote', name: 'Pixel', address: '0xB' }];
    await expect(accounts.previewImport(list)).resolves.toEqual([{ kind: 'same' }]);
    await expect(accounts.importList(list)).resolves.toEqual([{ kind: 'same' }]);
    // No Ledger record from main (design 0016: the core writes it in
    // `ledger.add`), so no `accounts.add_ledger`.
    expect(accounts.addLedger).toBeUndefined();
    await accounts.addRemote({ address: '0xB' });
    await expect(accounts.recordAddressCheck('remote', 1000000, false)).resolves.toBe('matched');
    // No Safe record or deployed mark from main (design 0016: the core
    // writes them in `safe.create` and `safe.deployed`).
    expect(accounts.addSafe).toBeUndefined();
    expect(accounts.markSafeDeployed).toBeUndefined();
    await accounts.setActive(2, 'chrome');
    await accounts.rename(2, 'Two', 'chrome');
    await accounts.remove(2, [{ origin: 'a.eth' }], 'chrome');
    expect(
      core.calls.map(({ method, params, context }) => [method, params, context.caller])
    ).toEqual([
      ['accounts.list', {}, 'chrome'],
      ['accounts.list', {}, 'shell'],
      ['accounts.meta', {}, 'chrome'],
      ['accounts.active', {}, 'shell'],
      ['accounts.resolve', { index: 2 }, 'chrome'],
      ['accounts.resolve', { address: '0xB', prefer_index: 2 }, 'shell'],
      ['accounts.resolve', {}, 'shell'],
      ['accounts.add_mnemonic', { name: 'Spare' }, 'chrome'],
      ['accounts.add_mnemonic', {}, 'shell'],
      ['accounts.preview_path', { path: "m/44'/60'/0'/0/02" }, 'chrome'],
      ['accounts.add_at_path', { path: "m/44'/60'/0'/0/2", name: 'MetaMask' }, 'chrome'],
      ['accounts.preview_import', { accounts: [{ type: 'remote', name: 'Pixel', address: '0xB' }] }, 'shell'],
      ['accounts.import', { accounts: [{ type: 'remote', name: 'Pixel', address: '0xB' }] }, 'shell'],
      ['accounts.add_remote', { address: '0xB' }, 'shell'],
      [
        'accounts.record_address_check',
        { type: 'remote', index: 1000000, matched: false },
        'shell',
      ],
      ['accounts.set_active', { index: 2 }, 'chrome'],
      ['accounts.rename', { index: 2, name: 'Two' }, 'chrome'],
      ['accounts.remove', { index: 2, swarm_references: [{ origin: 'a.eth' }] }, 'chrome'],
    ]);
    for (const { options } of core.calls) {
      expect(options.watchdogMs).toBe(45_000);
      expect(options.requires({ store_moved: ['vault_meta'] })).toBe(true);
      expect(options.requires({ store_moved: ['payments'] })).toBe(false);
    }
  });

  test("accounts.*: a refusal's data.code becomes its code; the Swarm refusal gets main's references back", async () => {
    const references = [{ origin: 'myapp.eth', identityId: 'ethereum-wallet:2', active: true }];
    const core = new FakeCore((method) => {
      const refusal = (message, data) =>
        Object.assign(new Error(message), { code: 'invalid_argument', data });
      if (method === 'accounts.add_remote') {
        throw refusal('This account is already in your wallet list', { code: 'ACCOUNT_EXISTS' });
      }
      if (method === 'accounts.remove') {
        throw refusal('Cannot delete wallet with index 2; …', {
          code: 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE',
        });
      }
      if (method === 'accounts.rename') throw refusal('Wallet with index 9 does not exist');
      throw coreError('requirement_unmet', "The core can't take this request");
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.accounts.addRemote({ address: '0xB' })).rejects.toMatchObject({
      code: 'ACCOUNT_EXISTS',
      message: 'This account is already in your wallet list',
    });
    const swarm = await vaultBackend.accounts.remove(2, references).catch((e) => e);
    expect(swarm).toMatchObject({ code: 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE', references });
    await expect(vaultBackend.accounts.rename(9, 'x')).rejects.toMatchObject({
      code: 'invalid_argument',
      message: 'Wallet with index 9 does not exist',
    });
    await expect(vaultBackend.accounts.list()).rejects.toMatchObject({ code: 'requirement_unmet' });
  });

  // safe-pending.json's reads (design 0013, PRF-6(d)): main's own, each
  // with `requires: requiresStore('safe_pending')`; the core's errors as
  // they come. Main writes it nowhere (the core's Safe steps do).
  test('safePending.*: wire shapes, shell and requires; no writes', async () => {
    const entry = { safeTxHash: '0x05', signatures: [] };
    const core = new FakeCore((method, params) => {
      switch (method) {
        case 'safe_pending.get':
          return { entry: params.index === 5 ? entry : null };
        case 'safe_pending.list':
          if (params.fail) break;
          return { indices: [5] };
        default:
          throw coreError('unknown_method', 'Unknown method');
      }
    });
    const { vaultBackend } = load(core);
    const { safePending } = vaultBackend;
    await expect(safePending.get(5)).resolves.toEqual(entry);
    await expect(safePending.get(6)).resolves.toBeNull();
    await expect(safePending.list()).resolves.toEqual([5]);
    expect(safePending.set).toBeUndefined();
    expect(safePending.clear).toBeUndefined();
    expect(core.calls.map(({ method, params, context }) => [method, params, context.caller])).toEqual([
      ['safe_pending.get', { index: 5 }, 'shell'],
      ['safe_pending.get', { index: 6 }, 'shell'],
      ['safe_pending.list', {}, 'shell'],
    ]);
    for (const { options } of core.calls) {
      expect(options.watchdogMs).toBe(15_000);
      expect(options.requires({ store_moved: ['safe_pending'] })).toBe(true);
      expect(options.requires({ store_moved: ['vault_meta'] })).toBe(false);
    }
  });

  test('no core: a typed unavailable error', async () => {
    const { vaultBackend } = load(null);
    await expect(vaultBackend.status()).rejects.toMatchObject({ code: 'core_unavailable' });
  });

  test('strengths follow @scure/bip39', () => {
    const { _internal } = load(new FakeCore(() => ({})));
    expect(_internal.wordsFor()).toBe(24);
    expect(_internal.wordsFor(128)).toBe(12);
    expect(() => _internal.wordsFor('256')).toThrow('expected number, got string');
    expect(() => _internal.wordsFor(null)).toThrow('expected number, got object');
    expect(() => _internal.wordsFor(-32)).toThrow('expected integer >= 0, got -32');
    expect(() => _internal.wordsFor(100)).toThrow('Invalid entropy');
    expect(() => _internal.wordsFor(512)).toThrow('Invalid entropy');
    expect(() => _internal.wordsFor(64)).toThrow('invalid entropy length');
  });

  test('ill-formed mnemonics are rejected locally', async () => {
    const core = new FakeCore(() => ({ valid: true }));
    const { vaultBackend } = load(core);
    const lone = 'abandon ' + String.fromCharCode(0xd800);
    await expect(vaultBackend.validateMnemonic(lone)).resolves.toBe(false);
    await expect(vaultBackend.importVault('password1', lone)).rejects.toMatchObject({
      message: 'Invalid mnemonic',
    });
    expect(core.calls).toHaveLength(0);
  });

  // freedom-browser #1107: the passphrase is part of the seed.
  test("an import's passphrase goes as typed, in the request and in its reconcile; none sends none", async () => {
    let lose = true;
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      if (method === 'vault.import' && lose) throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') return { status: 'committed', addresses: {} };
      return { addresses: {} };
    });
    const { vaultBackend } = load(core);
    const passphrase = ' Trezör ';
    await vaultBackend.importVault('password1', 'abandon about', { passphrase });
    lose = false;
    await vaultBackend.importVault('password1', 'abandon about');
    expect(
      core.calls
        .filter(({ method }) => method !== 'vault.status')
        .map(({ method, params }) => [method, params.passphrase_b64])
    ).toEqual([
      ['vault.import', b64(passphrase)],
      ['vault.reconcile', b64(passphrase)],
      ['vault.import', undefined],
    ]);
  });

  test('a passphrase that would be encoded as another one is refused, with nothing sent', async () => {
    const core = new FakeCore(() => ({}));
    const { vaultBackend } = load(core);
    for (const passphrase of ['a' + String.fromCharCode(0xd800), 7, null]) {
      const refused = { message: 'Passphrase contains a character that cannot be used' };
      await expect(
        vaultBackend.importVault('password1', 'abandon about', { passphrase })
      ).rejects.toMatchObject(refused);
      await expect(
        vaultBackend.previewImport('abandon about', { passphrase })
      ).rejects.toMatchObject(refused);
    }
    expect(core.calls).toEqual([]);
  });

  test('the same words under another passphrase are another import, not the one a lost reply committed', async () => {
    let up = false;
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      if (method === 'vault.import') throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') {
        if (!up) throw coreError('core_unavailable', 'The core is not running');
        return { status: 'committed', addresses: { user_wallet: '0xtrezor' } };
      }
      return {};
    });
    const { vaultBackend } = load(core);
    const importing = (passphrase) =>
      vaultBackend.importVault('password1', 'abandon about', { passphrase });
    await expect(importing('TREZOR')).rejects.toMatchObject({ code: 'core_unavailable' });
    up = true;
    await importing('trezor');
    // The second was sent on its own.
    expect(
      core.calls.filter(({ method }) => method === 'vault.import').map(({ params }) => params.passphrase_b64)
    ).toEqual([b64('TREZOR'), b64('trezor')]);
  });

  test('previewImport: the address at a path or the main wallet\'s, its members only when given', async () => {
    const core = new FakeCore(() => ({ address: '0xA', path: "m/44'/60'/0'/0/2", main_wallet: false }));
    const { vaultBackend } = load(core);
    const path = "m/44'/60'/0'/0/2";
    await expect(
      vaultBackend.previewImport('abandon about', { passphrase: 'TREZOR', path })
    ).resolves.toEqual({ address: '0xA', path, isMainWallet: false });
    await vaultBackend.previewImport('abandon about');
    expect(core.calls.map(({ method, params }) => [method, params])).toEqual([
      [
        'keys.preview_import',
        { mnemonic_b64: b64('abandon about'), passphrase_b64: b64('TREZOR'), path },
      ],
      ['keys.preview_import', { mnemonic_b64: b64('abandon about') }],
    ]);
  });

  test('a lost create reply is reconciled and installs', async () => {
    let created = false;
    const core = new FakeCore((method, params) => {
      if (method === 'vault.status') return { exists: created, fingerprint: created ? FP : null };
      if (method === 'vault.create') {
        created = true;
        throw coreError('core_unavailable', 'The core exited');
      }
      if (method === 'vault.reconcile') {
        expect(params).toMatchObject({ op: 'create', fingerprint_before: null, install: true });
        return { status: 'committed', mnemonic_b64: b64('m'), addresses: { user_wallet: '0x2' } };
      }
      return {};
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.createVault('password1')).resolves.toEqual({
      mnemonic: 'm',
      addresses: { user_wallet: '0x2' },
    });
  });

  // freedom-core #697: a success too large for one frame, its state
  // unknown, is reconciled as a lost reply is, the core still running; one
  // that didn't commit keeps its own error.
  test('a create answered state_unknown is reconciled; not committed, its error stands', async () => {
    let created = false;
    let commits = true;
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: created, fingerprint: created ? FP : null };
      if (method === 'vault.create') {
        created = commits;
        throw coreError('state_unknown', "Freedom couldn't confirm whether that took effect.");
      }
      if (method === 'vault.reconcile') {
        if (!created) return { status: 'not_committed' };
        return { status: 'committed', mnemonic_b64: b64('m'), addresses: { user_wallet: '0x2' } };
      }
      return {};
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.createVault('password1')).resolves.toEqual({
      mnemonic: 'm',
      addresses: { user_wallet: '0x2' },
    });
    created = false;
    commits = false;
    await expect(vaultBackend.createVault('password1')).rejects.toMatchObject({
      code: 'state_unknown',
    });
    expect(core.calls.filter(({ method }) => method === 'vault.reconcile')).toHaveLength(2);
  });

  test('a lock during the lost mutation means no install', async () => {
    const core = new FakeCore((method, params, self) => {
      if (method === 'vault.status') return { exists: true, fingerprint: FP };
      if (method === 'vault.import') {
        self.emit('event', 'vault.locked', { reason: 'manual' });
        throw coreError('core_unavailable', 'The core exited');
      }
      if (method === 'vault.reconcile') {
        expect(params.install).toBe(false);
        expect(params.mnemonic_b64).toBe(b64('abandon about'));
        return { status: 'committed', addresses: { user_wallet: '0x3' } };
      }
      return {};
    });
    const { vaultBackend } = load(core);
    await expect(
      vaultBackend.importVault('password1', 'abandon about', { overwrite: true })
    ).resolves.toEqual({ addresses: { user_wallet: '0x3' } });
  });

  // freedom-core design 0013, PRF-6(a): the core writes vault-meta.json with
  // the vault, so a create, an import and their reconcile go only to a core
  // that took `vault_meta`, and both send `user_knows_password`.
  test('create and import send user_knows_password and require vault_meta; other mutations require nothing', async () => {
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      if (method === 'vault.create') return { mnemonic_b64: b64('m'), addresses: {} };
      return { addresses: {} };
    });
    const { vaultBackend } = load(core);
    const { requiresStore } = require('./core-client');
    await vaultBackend.createVault('pw1', 256, { userKnowsPassword: false });
    await vaultBackend.importVault('pw2', 'abandon about', { userKnowsPassword: false });
    await vaultBackend.importVault('pw3', 'abandon about');
    await vaultBackend.changePassword('pw3', 'pw4');
    const sent = core.calls.filter((c) => c.method !== 'vault.status');
    expect(sent.map((c) => [c.method, c.params.user_knows_password])).toEqual([
      ['vault.create', false],
      ['vault.import', false],
      ['vault.import', true],
      ['vault.change_password', undefined],
    ]);
    const [create, imported, , change] = sent.map((c) => c.options.requires);
    for (const requires of [create, imported]) {
      expect(requires({ store_moved: ['vault_meta'] })).toBe(true);
      expect(requires({ store_moved: [] })).toBe(false);
    }
    expect(create.toString()).toBe(requiresStore('vault_meta').toString());
    expect(change).toBeNull();
    for (const c of core.calls.filter((call) => call.method === 'vault.status')) {
      expect(c.options.requires).toBeNull();
    }
  });

  test('a core that did not take vault_meta: create fails requirement_unmet, nothing pending', async () => {
    const core = new FakeCore((method, params, self) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      const requires = self.calls.at(-1).options.requires;
      if (requires && !requires({ store_moved: [] })) {
        throw coreError('requirement_unmet', "The core can't take this request");
      }
      return {};
    });
    const { vaultBackend, _internal } = load(core);
    await expect(vaultBackend.createVault('pw1')).rejects.toMatchObject({
      code: 'requirement_unmet',
    });
    await expect(vaultBackend.importVault('pw1', 'abandon about')).rejects.toMatchObject({
      code: 'requirement_unmet',
    });
    expect(_internal.hasPending()).toBe(false);
  });

  test.each(['written', 'pending'])(
    "a lost create whose reconcile answers meta: '%s' resolves with its result; main writes nothing",
    async (meta) => {
      let created = false;
      const core = new FakeCore((method, params, self) => {
        if (method === 'vault.status') return { exists: created, fingerprint: created ? FP : null };
        if (method === 'vault.create') {
          created = true;
          throw coreError('core_unavailable', 'The core exited');
        }
        if (method === 'vault.reconcile') {
          expect(self.calls.at(-1).options.requires({ store_moved: ['vault_meta'] })).toBe(true);
          expect(self.calls.at(-1).options.requires({ store_moved: [] })).toBe(false);
          return {
            status: 'committed',
            meta,
            mnemonic_b64: b64('m'),
            addresses: { user_wallet: '0x2' },
          };
        }
        return {};
      });
      const { vaultBackend } = load(core);
      const writes = ['writeFileSync', 'renameSync', 'openSync', 'mkdirSync'].map((name) =>
        jest.spyOn(fs, name)
      );
      try {
        await expect(
          vaultBackend.createVault('password1', 256, { userKnowsPassword: false })
        ).resolves.toEqual({
          mnemonic: 'm',
          addresses: { user_wallet: '0x2' },
        });
        for (const spy of writes) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of writes) spy.mockRestore();
      }
    }
  );

  test('a lost import reconciles under vault_meta; a lost password change requires nothing', async () => {
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: true, fingerprint: FP };
      if (method === 'vault.import' || method === 'vault.change_password') {
        throw coreError('core_unavailable', 'The core exited');
      }
      if (method === 'vault.reconcile')
        return { status: 'committed', meta: 'written', addresses: {} };
      return {};
    });
    const { vaultBackend } = load(core);
    await vaultBackend.importVault('pw1', 'abandon about', { overwrite: true });
    await vaultBackend.changePassword('pw1', 'pw2');
    const reconciles = core.calls.filter((c) => c.method === 'vault.reconcile');
    expect(reconciles.map((c) => c.params.op)).toEqual(['import', 'change_password']);
    expect(reconciles[0].options.requires({ store_moved: ['vault_meta'] })).toBe(true);
    expect(reconciles[1].options.requires).toBeNull();
  });

  test('not committed: the original error', async () => {
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: true, fingerprint: FP };
      if (method === 'vault.delete') throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') return { status: 'not_committed' };
      return {};
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.deleteVault('password1')).rejects.toMatchObject({
      code: 'core_unavailable',
    });
  });

  test('an unreconcilable mutation stays pending and gates the next one', async () => {
    let up = false;
    const onCommitted = jest.fn();
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      if (method === 'vault.create') throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') {
        if (!up) throw coreError('core_unavailable', 'The core is not running');
        return { status: 'committed', mnemonic_b64: b64('m'), addresses: {} };
      }
      return {};
    });
    const { vaultBackend, _internal } = load(core);
    await expect(vaultBackend.createVault('password1', 256, { onCommitted })).rejects.toMatchObject(
      {
        code: 'core_unavailable',
      }
    );
    expect(_internal.hasPending()).toBe(true);
    // Still down: the next mutation refuses.
    await expect(vaultBackend.changePassword('password1', 'password2')).rejects.toMatchObject({
      code: 'core_unavailable',
    });
    expect(core.calls.some((c) => c.method === 'vault.change_password')).toBe(false);
    // Back: the pending create is settled (continuation runs), then the new one.
    up = true;
    await vaultBackend.deleteVault('password1');
    expect(onCommitted).toHaveBeenCalledWith(expect.objectContaining({ status: 'committed' }));
    expect(_internal.hasPending()).toBe(false);
  });

  test('create checks an existing vault before the strength', async () => {
    const core = new FakeCore((method) =>
      method === 'vault.status' ? { exists: true, fingerprint: FP } : {}
    );
    const { vaultBackend } = load(core);
    await expect(vaultBackend.createVault('password1', 100)).rejects.toMatchObject({
      code: 'vault_exists',
      message: 'Vault already exists. Use importVault to replace.',
    });
  });

  test('node writes reconcile through op_status', async () => {
    const core = new FakeCore((method, params) => {
      if (method === 'nodes.write_identity') throw coreError('core_unavailable', 'The core exited');
      if (method === 'nodes.op_status') {
        expect(params).toEqual({ op_id: 'op-1' });
        return { status: 'installed' };
      }
      return {};
    });
    const { vaultBackend } = load(core);
    await expect(
      vaultBackend.writeNodeIdentity(
        { node: 'bee', data_dir: '/d', api_port: 1, p2p_port: 2 },
        'op-1'
      )
    ).resolves.toEqual({ status: 'installed', reconciled: true });
  });

  test('a node write answered state_unknown reconciles through op_status too', async () => {
    let status = 'installed';
    const core = new FakeCore((method) => {
      if (method === 'nodes.write_identity') {
        throw coreError('state_unknown', "Freedom couldn't confirm whether that took effect.");
      }
      if (method === 'nodes.op_status') return { status };
      return {};
    });
    const { vaultBackend } = load(core);
    const write = () =>
      vaultBackend.writeNodeIdentity({ node: 'radicle', home: '/h', alias: 'A', custody: 'sealed' }, 'op-3');
    await expect(write()).resolves.toEqual({ status: 'installed', reconciled: true });
    status = 'not_committed';
    await expect(write()).rejects.toMatchObject({ code: 'state_unknown' });
  });

  test('mutations run one at a time, through reconciliation (M1)', async () => {
    let releaseImport;
    const order = [];
    const core = new FakeCore(async (method) => {
      order.push(method);
      if (method === 'vault.status') return { exists: true, fingerprint: FP };
      if (method === 'vault.import') {
        await new Promise((resolve) => (releaseImport = resolve));
        throw coreError('core_unavailable', 'The core exited');
      }
      if (method === 'vault.reconcile') return { status: 'committed', addresses: {} };
      return {};
    });
    const { vaultBackend } = load(core);
    const importing = vaultBackend.importVault('password1', 'abandon about', { overwrite: true });
    const changing = vaultBackend.changePassword('password1', 'password2');
    await new Promise((resolve) => setImmediate(resolve));
    // The change waits for the import, including its reconciliation.
    expect(order).not.toContain('vault.change_password');
    releaseImport();
    await expect(importing).resolves.toMatchObject({ addresses: {} });
    await changing;
    expect(order.indexOf('vault.reconcile')).toBeLessThan(order.indexOf('vault.change_password'));
  });

  test('whileVaultHeld runs between mutations: after one queued, before one queued later (0013 PRF-2b)', async () => {
    let releaseChange;
    const order = [];
    const core = new FakeCore(async (method) => {
      order.push(method);
      if (method === 'vault.status') return { exists: true, fingerprint: FP };
      if (method === 'vault.change_password')
        await new Promise((resolve) => (releaseChange = resolve));
      return {};
    });
    const { vaultBackend } = load(core);
    const changing = vaultBackend.changePassword('password1', 'password2');
    let releaseHeld;
    const held = vaultBackend.whileVaultHeld(async () => {
      order.push('held');
      await new Promise((resolve) => (releaseHeld = resolve));
      // Unlocks stay outside the queue: no deadlock inside the hold.
      await vaultBackend.unlock('password2');
      return 'done';
    });
    const deleting = vaultBackend.deleteVault('password2');
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).not.toContain('held');
    releaseChange();
    await changing;
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toContain('held');
    expect(order).not.toContain('vault.delete');
    releaseHeld();
    await expect(held).resolves.toBe('done');
    await deleting;
    expect(order.indexOf('vault.unlock')).toBeLessThan(order.indexOf('vault.delete'));
  });

  test('a pending mutation is settled as soon as the core is ready (M2)', async () => {
    let up = false;
    const onCommitted = jest.fn();
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      if (method === 'vault.import') throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') {
        if (!up) throw coreError('core_unavailable', 'The core is not running');
        return { status: 'committed', addresses: { user_wallet: '0x1' } };
      }
      return {};
    });
    const { vaultBackend, _internal } = load(core);
    await expect(
      vaultBackend.importVault('password1', 'abandon about', { onCommitted })
    ).rejects.toMatchObject({ code: 'core_unavailable' });
    expect(_internal.hasPending()).toBe(true);
    up = true;
    core.emit('ready', {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(onCommitted).toHaveBeenCalledWith(
      expect.objectContaining({ addresses: { user_wallet: '0x1' } })
    );
    expect(_internal.hasPending()).toBe(false);
  });

  test('a failed continuation stays pending and is retried (N1)', async () => {
    const onCommitted = jest
      .fn()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined);
    let reconciles = 0;
    let up = false;
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      if (method === 'vault.create') throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') {
        if (!up) throw coreError('core_unavailable', 'The core is not running');
        reconciles += 1;
        return { status: 'committed', mnemonic_b64: b64('m'), addresses: {} };
      }
      return {};
    });
    const { vaultBackend, _internal } = load(core);
    await expect(vaultBackend.createVault('password1', 256, { onCommitted })).rejects.toThrow();
    up = true;
    // The continuation fails: still pending, and the delete isn't sent.
    await expect(vaultBackend.deleteVault('password1')).rejects.toThrow('disk full');
    expect(_internal.hasPending()).toBe(true);
    expect(core.calls.some((c) => c.method === 'vault.delete')).toBe(false);
    // Retried without reconciling again; then the delete runs.
    await vaultBackend.deleteVault('password1');
    expect(onCommitted).toHaveBeenCalledTimes(2);
    expect(reconciles).toBe(1);
    expect(core.calls.some((c) => c.method === 'vault.delete')).toBe(true);
  });

  test('retrying the same lost request returns what it committed', async () => {
    let up = false;
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: !!up, fingerprint: up ? FP : null };
      if (method === 'vault.create') throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') {
        if (!up) throw coreError('core_unavailable', 'The core is not running');
        return { status: 'committed', mnemonic_b64: b64('abandon about'), addresses: {} };
      }
      return {};
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.createVault('password1', 128)).rejects.toThrow();
    up = true;
    // Not "vault exists": the same create, committed by the first attempt.
    await expect(vaultBackend.createVault('password1', 128)).resolves.toMatchObject({
      mnemonic: 'abandon about',
    });
    expect(core.calls.filter((c) => c.method === 'vault.create')).toHaveLength(1);
    // A different create still finds the vault.
    await expect(vaultBackend.createVault('other-pass1', 128)).rejects.toMatchObject({
      code: 'vault_exists',
    });
  });

  test('a same-request retry after the automatic settlement still gets its result', async () => {
    let up = false;
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: !!up, fingerprint: up ? FP : null };
      if (method === 'vault.create') throw coreError('core_unavailable', 'The core exited');
      if (method === 'vault.reconcile') {
        if (!up) throw coreError('core_unavailable', 'The core is not running');
        return { status: 'committed', mnemonic_b64: b64('abandon about'), addresses: {} };
      }
      return {};
    });
    const { vaultBackend, _internal } = load(core);
    await expect(vaultBackend.createVault('password1', 128)).rejects.toThrow();
    up = true;
    core.emit('ready', {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(_internal.hasPending()).toBe(false);
    await expect(vaultBackend.createVault('password1', 128)).resolves.toMatchObject({
      mnemonic: 'abandon about',
    });
    // Consumed: the next one sees the vault.
    await expect(vaultBackend.createVault('password1', 128)).rejects.toMatchObject({
      code: 'vault_exists',
    });
  });

  test('node writes: an unknown or uncommitted outcome throws; others report status', async () => {
    let status = 'pending_recovery';
    let ready = true;
    const core = new FakeCore((method) => {
      if (method === 'nodes.write_identity') throw coreError('core_unavailable', 'The core exited');
      if (method === 'nodes.op_status') {
        if (!ready) throw coreError('core_unavailable', 'The core is not running');
        return { status };
      }
      return {};
    });
    const { vaultBackend } = load(core);
    const write = () => vaultBackend.writeNodeIdentity(
        { node: 'radicle', home: '/h', alias: 'A', custody: 'sealed' },
        'op-2'
      );
    await expect(write()).resolves.toEqual({ status: 'pending_recovery', reconciled: true });
    status = 'corrupt';
    await expect(write()).resolves.toEqual({ status: 'corrupt', reconciled: true });
    status = 'not_committed';
    await expect(write()).rejects.toMatchObject({ code: 'core_unavailable' });
    ready = false;
    await expect(write()).rejects.toMatchObject({ code: 'core_unavailable' });
  });

  test("the Radicle node key, sealed to the service's recipient: only enc and the ciphertext come back", async () => {
    const recipient = Buffer.alloc(32, 7).toString('base64');
    const sealed = {
      enc: Buffer.alloc(32, 1).toString('base64'),
      ciphertext: Buffer.alloc(48, 2).toString('base64'),
    };
    const core = new FakeCore((method, params) => {
      if (method !== 'nodes.seal_radicle_key') return {};
      if (params.recipient !== recipient) throw coreError('invalid_argument', 'Invalid recipient');
      return { ...sealed, extra: 'ignored' };
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.sealRadicleKey(recipient)).resolves.toEqual(sealed);
    expect(core.calls.at(-1)).toMatchObject({
      method: 'nodes.seal_radicle_key',
      params: { recipient },
      context: { caller: 'shell' },
    });
  });

  // Design 0012, API: `approval.revoke` is open to a page (its own key), to
  // the chrome (its settings' narrowing) and to main itself.
  test("a revoke's caller: a page under its PageContext, the chrome's as chrome, main's own as shell", async () => {
    const core = new FakeCore(() => ({ revoked: true }));
    const { vaultBackend } = load(core);
    const page = {
      origin: 'https://app.example',
      top_origin: 'https://app.example',
      frame: 1,
      navigation: 1,
      agent: false,
    };
    const params = { store: 'dapp', key: 'https://app.example', what: 'grant' };
    await vaultBackend.approval.revoke(params, page);
    await vaultBackend.approval.revoke(params, 'chrome');
    await vaultBackend.approval.revoke(params);
    expect(core.calls.map(({ method, context }) => [method, context])).toEqual([
      ['approval.revoke', { caller: 'page', page }],
      ['approval.revoke', { caller: 'chrome' }],
      ['approval.revoke', { caller: 'shell' }],
    ]);
  });

  test.each([
    ['no_vault', 'No vault exists'],
    ['vault_locked', 'Vault is locked'],
  ])("the seal's %s keeps its code: the node decides what it means", async (code, message) => {
    const core = new FakeCore(() => {
      throw coreError(code, message);
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.sealRadicleKey('x')).rejects.toMatchObject({ code, message });
  });

  // Design 0013, "The re-wrap"; cored 0.17.0's callers: enroll is main's
  // own (`shell`), the other five the chrome's, after main's Touch ID.
  test('quick unlock: enroll as shell, the rest as chrome; secrets as base64', async () => {
    const core = new FakeCore((method) => {
      if (method === 'quick_unlock.status')
        return { enabled: true, policy: 'unattended', available: true };
      if (method === 'quick_unlock.unlock') return { addresses: { user_wallet: '0x1' } };
      if (method === 'quick_unlock.export_mnemonic')
        return { mnemonic_b64: b64('abandon about'), passphrase_b64: b64(' Café ') };
      if (method === 'quick_unlock.export_private_key') return { private_key_hex: '0xabc' };
      return {};
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.quickUnlockStatus()).resolves.toEqual({
      enabled: true,
      policy: 'unattended',
      available: true,
    });
    await expect(vaultBackend.quickUnlockEnroll('pässwörd1')).resolves.toBeUndefined();
    await expect(vaultBackend.quickUnlock()).resolves.toEqual({
      addresses: { user_wallet: '0x1' },
    });
    // A phrase comes with its passphrase, exactly as typed: the words alone
    // open another wallet.
    await expect(vaultBackend.quickExportRecoveryPhrase()).resolves.toEqual({
      mnemonic: 'abandon about',
      passphrase: ' Café ',
    });
    await expect(vaultBackend.quickExportPrivateKey(3)).resolves.toBe('0xabc');
    await expect(vaultBackend.quickUnlockDisable()).resolves.toBeUndefined();
    expect(core.calls.map(({ method, params, context }) => [method, params, context])).toEqual([
      ['quick_unlock.status', {}, { caller: 'chrome' }],
      ['quick_unlock.enroll', { password_b64: b64('pässwörd1') }, { caller: 'shell' }],
      ['quick_unlock.unlock', {}, { caller: 'chrome' }],
      ['quick_unlock.export_mnemonic', {}, { caller: 'chrome' }],
      ['quick_unlock.export_private_key', { account: 3 }, { caller: 'chrome' }],
      ['quick_unlock.disable', {}, { caller: 'chrome' }],
    ]);
  });

  test('import with quick unlock sends quick_unlock: true; without, no member at all', async () => {
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      return { addresses: { user_wallet: '0x1' } };
    });
    const { vaultBackend } = load(core);
    await vaultBackend.importVault('pw', 'abandon about', { quickUnlock: true });
    await vaultBackend.importVault('pw2', 'abandon about');
    const imports = core.calls.filter((c) => c.method === 'vault.import');
    expect(imports[0].params).toEqual({
      password_b64: b64('pw'),
      mnemonic_b64: b64('abandon about'),
      overwrite: false,
      user_knows_password: true,
      quick_unlock: true,
    });
    expect(imports[1].params).not.toHaveProperty('quick_unlock');
  });

  // The core's bare "Storage error" / "The key store is unavailable" /
  // "Cancelled" become main's wording; code and data stay.
  test.each([
    ['storage', { kind: 'malformed', file: 'secrets' }, /secrets\.json.*damaged/],
    ['key_store_unavailable', { reason: 'timeout' }, /didn't answer in time/],
    ['key_store_cancelled', undefined, /cancelled/],
  ])(
    'a %s refusal gets a cause and a way forward, its code and data kept',
    async (code, data, message) => {
      const core = new FakeCore(() => {
        throw Object.assign(coreError(code, 'Storage error'), { data });
      });
      const { vaultBackend } = load(core);
      const refused = await vaultBackend.changePassword('a', 'b').catch((err) => err);
      expect(refused).toMatchObject({ code, data });
      expect(refused.message).toMatch(message);
    }
  );

  test("other storage errors keep the core's message", async () => {
    const core = new FakeCore(() => {
      throw Object.assign(coreError('storage', 'Storage error'), { data: { kind: 'permission' } });
    });
    const { vaultBackend } = load(core);
    await expect(vaultBackend.verifyPassword('a')).rejects.toMatchObject({
      code: 'storage',
      message: 'Storage error',
    });
  });

  test("onVaultEvent: the core's vault events, until unsubscribed", async () => {
    const core = new FakeCore(() => ({}));
    const { vaultBackend } = load(core);
    const seen = [];
    const unsubscribe = vaultBackend.onVaultEvent((name, data) => seen.push([name, data]));
    core.emit('event', 'vault.unlocked', { epoch: 3 });
    core.emit('event', 'naming.changed', {});
    core.emit('event', 'vault.locked', { reason: 'auto', epoch: 3 });
    unsubscribe();
    core.emit('event', 'vault.unlocked', { epoch: 4 });
    expect(seen).toEqual([
      ['vault.unlocked', { epoch: 3 }],
      ['vault.locked', { reason: 'auto', epoch: 3 }],
    ]);
    expect(core.listenerCount('event')).toBe(0);
    // No core: nothing to subscribe to.
    expect(typeof load(null).vaultBackend.onVaultEvent(() => {})).toBe('function');
  });

  test("every request carries its method's hang watchdog (design 0001)", async () => {
    // 45 s on the vault queue (its 30 s deadline + 15 s), 135 s for a
    // session (120 s + 15 s: `phone.result`, which may read the network for
    // a payment's transaction, and the Safe methods that read the chain),
    // 15 s otherwise.
    const SESSION = new Set([
      'phone.result',
      'safe.status',
      'safe.deploy',
      'safe.deployed',
      'safe.prepare',
      'safe.propose',
      'safe.execute',
      'safe.message_start',
    ]);
    const VAULT_QUEUE = new Set([
      'vault.unlock',
      'vault.verify_password',
      'vault.change_password',
      'vault.delete',
      'vault.export_mnemonic',
      'vault.export_private_key',
      'vault.create',
      'vault.import',
      'vault.reconcile',
      'nodes.write_identity',
      'nodes.op_status',
      'quick_unlock.enroll',
      'quick_unlock.unlock',
      'quick_unlock.export_mnemonic',
      'quick_unlock.export_private_key',
      'quick_unlock.disable',
      'accounts.list',
      'accounts.meta',
      'accounts.active',
      'accounts.resolve',
      'accounts.add_mnemonic',
      'accounts.preview_path',
      'accounts.add_at_path',
      'accounts.preview_import',
      'accounts.import',
      'accounts.add_remote',
      'accounts.record_address_check',
      'accounts.add_safe',
      'accounts.mark_safe_deployed',
      'accounts.set_active',
      'accounts.rename',
      'accounts.remove',
      'secrets.rpc_api_keys',
      'secrets.rpc_api_key_status',
      'secrets.set_rpc_api_key',
      'secrets.remove_rpc_api_key',
      'safe.create',
    ]);
    let lose = true;
    const core = new FakeCore((method) => {
      if (method === 'vault.status') return { exists: false, fingerprint: null };
      // One lost reply each, so reconciliation's requests go too.
      if ((method === 'vault.import' || method === 'nodes.write_identity') && lose) {
        throw coreError('core_unavailable', 'The core exited');
      }
      if (method === 'vault.reconcile') return { status: 'committed', addresses: {} };
      if (method === 'nodes.op_status') return { status: 'installed' };
      return {
        mnemonic_b64: b64('abandon about'),
        addresses: {},
        valid: true,
        did: 'did:key:z',
        signature: '0x',
        hash: '0x',
        private_key_hex: '0x',
      };
    });
    const { vaultBackend } = load(core);
    const key = { kind: 'account', index: 0 };
    const page = {
      origin: 'https://app.example',
      top_origin: 'https://app.example',
      frame: 1,
      navigation: 1,
    };
    await vaultBackend.status();
    await vaultBackend.generateMnemonic(128);
    await vaultBackend.validateMnemonic('abandon about');
    await vaultBackend.createVault('password1', 128);
    await vaultBackend.importVault('password1', 'abandon about');
    await vaultBackend.writeNodeIdentity(
      { node: 'radicle', home: '/h', alias: 'A', custody: 'sealed' },
      'op-1'
    );
    lose = false;
    await vaultBackend.unlock('password1');
    await vaultBackend.lock();
    vaultBackend.touch();
    await vaultBackend.verifyPassword('password1');
    await vaultBackend.changePassword('password1', 'password2');
    await vaultBackend.exportRecoveryPhrase('password2');
    await vaultBackend.exportPrivateKey('password2', 0);
    await vaultBackend.addresses({ accounts: [0] });
    await vaultBackend.sealRadicleKey(Buffer.alloc(32, 9).toString('base64'));
    await vaultBackend.sign.transaction(key, {});
    await vaultBackend.sign.message(key, Uint8Array.from([1]));
    await vaultBackend.sign.typedData(key, {});
    await vaultBackend.approval.issue({ kind: 'wallet-send', account: 0, payload: { tx: {} } });
    await vaultBackend.approval.spend({ token: 't', kind: 'intent-close', payload: {} });
    await vaultBackend.approval.discard('t');
    await vaultBackend.approval.end('s');
    await vaultBackend.approval.check({ request: {} }, { ...page, agent: false });
    await vaultBackend.approval.grant({ store: 'dapp', change: {} }, { ...page, agent: false });
    await vaultBackend.approval.grant({ store: 'swarm', change: { op: 'connect' } }, page);
    await vaultBackend.approval.revoke({
      store: 'dapp',
      key: 'https://app.example',
      what: 'grant',
    });
    await vaultBackend.approval.revoke(
      { store: 'swarm', key: 'https://app.example', what: 'grant' },
      'chrome'
    );
    await vaultBackend.approval.touch({ store: 'dapp' }, { ...page, agent: false });
    await vaultBackend.approval.touch({ store: 'radicle' }, page);
    await vaultBackend.approval.radicleWrite(
      { key: 'https://app.example' },
      { ...page, agent: false }
    );
    await vaultBackend.approval.forgetAccount(0);
    await vaultBackend.approval.grants({ store: 'dapp' });
    await vaultBackend.approval.grants({ store: 'radicle' });
    await vaultBackend.typedDataHash({});
    await vaultBackend.phone.job(
      { account: 0, method: 'message', payload: {}, target: 7 },
      { ...page, agent: false }
    );
    await vaultBackend.phone.sent({ job: 'j', sender: 7 });
    await vaultBackend.phone.result({ job: 'j', sender: 7, result: null });
    await vaultBackend.previewImport('abandon about');
    await vaultBackend.quickUnlockStatus();
    await vaultBackend.quickUnlockEnroll('password2');
    await vaultBackend.quickUnlock();
    await vaultBackend.quickExportRecoveryPhrase();
    await vaultBackend.quickExportPrivateKey(0);
    await vaultBackend.quickUnlockDisable();
    await vaultBackend.deleteVault('password2');
    const { accounts } = vaultBackend;
    await accounts.list();
    await accounts.meta();
    await accounts.active();
    await accounts.resolve({ index: 0 });
    await accounts.addMnemonic('n');
    await accounts.previewPath("m/44'/60'/0'/0/2");
    await accounts.addAtPath('n', "m/44'/60'/0'/0/2");
    await vaultBackend.accounts.previewImport([]);
    await vaultBackend.accounts.importList([]);
    await accounts.addRemote({ address: '0xB' });
    await accounts.recordAddressCheck('ledger', 1, true);
    await accounts.setActive(0);
    await accounts.rename(0, 'm');
    await accounts.remove(1, []);
    const { safePending } = vaultBackend;
    await safePending.get(1);
    await safePending.list();
    await vaultBackend.secrets.rpcApiKeys();
    await vaultBackend.secrets.rpcApiKeyStatus('chrome');
    await vaultBackend.secrets.setRpcApiKey({ id: 'alchemy', api_key: 'k' }, 'chrome');
    await vaultBackend.secrets.removeRpcApiKey({ id: 'alchemy' }, 'chrome');
    // Design 0016, SAFE-3: the Safe methods but the owners' signatures,
    // which go through ledgerCall (vault-backend-safe.test.js).
    const { safe } = vaultBackend;
    const hash = '0x' + '1a'.repeat(32);
    await safe.create({ name: 'Team', owners: [0, 1], threshold: 1 });
    await safe.status({ safe: 7 });
    await safe.deploy({ safe: 7 });
    await safe.deployed({ safe: 7, hash });
    await safe.pending();
    await safe.discard({ safe: 7 });
    await safe.prepare({ safe: 7, chain_id: 100, tx: { to: '0xD', value: '0', data: '0x' } }, page);
    await safe.propose({ safe: 7, safe_tx_hash: hash, authorization: { token: 't' } });
    await safe.execute({ safe: 7 });
    await safe.executed({ safe: 7, safe_tx_hash: hash, hash });
    await safe.messageStart(
      { safe: 7, request: { method: 'personal_sign', params: [] }, authorization: { token: 't' } },
      page
    );
    await safe.messageState({ safe: 7, session: 's' });
    await safe.messageCancel({ safe: 7, session: 's' });
    await safe.messageComplete({ safe: 7, session: 's' });
    // Design 0013, 5.4c (cored-v0.38.0): Bee's hand-off, its done and the
    // adoption, under the key-store class.
    await vaultBackend.beeHandoff('/bee', 'run-12345678');
    await vaultBackend.beeHandoffDone('/run/ant-handoff/bee-x');
    await vaultBackend.adoptBeePassword('/bee', { fromConfig: true });

    const sent = new Set(core.calls.map((c) => c.method));
    // Every method vault-backend.js sends was sent above.
    const source = fs.readFileSync(path.join(__dirname, 'vault-backend.js'), 'utf8');
    const named = new Set(
      [...source.matchAll(/(?:call|mutate|accountsCall|safePendingCall|signCall|safeCall)\(\s*'([a-z_.]+)'/g)].map((m) => m[1])
    );
    expect([...named].sort()).toEqual([...sent].sort());
    // vault-meta.json's requests, and the create and import that write it
    // with the vault, require `vault_meta` (design 0013, PRF-6(a)).
    const metaWrites = (method, params) =>
      method.startsWith('accounts.') ||
      method === 'safe.create' ||
      method === 'vault.create' ||
      method === 'vault.import' ||
      (method === 'vault.reconcile' && ['create', 'import'].includes(params.op));
    for (const { method, params, options } of core.calls) {
      const { requires, ...rest } = options;
      expect([method, rest]).toEqual([
        method,
        {
          watchdogMs: VAULT_QUEUE.has(method)
            ? 45_000
            : SESSION.has(method)
              ? 135_000
              : method.startsWith('nodes.') && method.includes('bee')
                ? 85_000
                : 15_000,
        },
      ]);
      if (metaWrites(method, params)) {
        expect([method, requires({ store_moved: ['vault_meta'] })]).toEqual([method, true]);
        expect([method, requires({ store_moved: [] })]).toEqual([method, false]);
      } else if (method.startsWith('safe.')) {
        // A Safe's read its record (`vault_meta`), and the five that read or
        // write the pending store `safe_pending` too (design 0016, SAFE-3).
        const both = ['vault_meta', 'safe_pending'];
        const pending = ['safe.discard', 'safe.propose', 'safe.execute', 'safe.executed'];
        expect([method, requires({ store_moved: both })]).toEqual([method, true]);
        expect([method, requires({ store_moved: ['vault_meta'] })]).toEqual([
          method,
          !pending.includes(method),
        ]);
        expect([method, requires({ store_moved: ['safe_pending'] })]).toEqual([method, false]);
      } else if (method.startsWith('safe_pending.')) {
        // safe-pending.json's (PRF-6(d)) require `safe_pending`.
        expect([method, requires({ store_moved: ['safe_pending'] })]).toEqual([method, true]);
        expect([method, requires({ store_moved: ['vault_meta'] })]).toEqual([method, false]);
      } else if (method.startsWith('secrets.')) {
        // The RPC API keys' requests (PRF-6(e)) need a core that took the store.
        expect([method, requires({ store_moved: ['rpc_api_keys'] })]).toEqual([method, true]);
        expect([method, requires({ store_moved: ['vault_meta'] })]).toEqual([method, false]);
      } else {
        expect([method, requires]).toEqual([method, null]);
      }
    }
  });

  // Design 0013, "At each Ant start" (cored-v0.38.0): Bee's hand-off and its
  // done, and the adoption in its two forms, main's own (`shell`), the
  // seal's password as `password_b64` (0001's convention for secret fields).
  test("Bee's hand-off, its done and the adoption go as the core's shapes", async () => {
    const core = new FakeCore((method) =>
      method === 'nodes.bee_handoff' ? { handoff: '/root/run/ant-handoff/bee-r' } : {}
    );
    const { vaultBackend } = load(core);
    await expect(vaultBackend.beeHandoff('/bee', 'run-12345678')).resolves.toBe(
      '/root/run/ant-handoff/bee-r'
    );
    await vaultBackend.beeHandoffDone('/root/run/ant-handoff/bee-r');
    await vaultBackend.adoptBeePassword('/bee', { fromConfig: true });
    await vaultBackend.adoptBeePassword('/bee', { record: '{"version":2}', password: 'pässword' });
    expect(core.calls.map(({ method, params, context }) => [method, params, context])).toEqual([
      ['nodes.bee_handoff', { data_dir: '/bee', run: 'run-12345678' }, { caller: 'shell' }],
      ['nodes.bee_handoff_done', { handoff: '/root/run/ant-handoff/bee-r' }, { caller: 'shell' }],
      ['nodes.adopt_bee_password', { data_dir: '/bee', from_config: true }, { caller: 'shell' }],
      [
        'nodes.adopt_bee_password',
        {
          data_dir: '/bee',
          record: '{"version":2}',
          password_b64: Buffer.from('pässword', 'utf8').toString('base64'),
        },
        { caller: 'shell' },
      ],
    ]);
  });

  // Round 1 on #1425: the seal's password goes as base64, and the UTF-8
  // copy encoding makes is wiped, not left to the garbage collector.
  test("the seal's password bytes are wiped once encoded", async () => {
    const core = new FakeCore(() => ({}));
    const { vaultBackend } = load(core);
    const from = jest.spyOn(Buffer, 'from');
    await vaultBackend.adoptBeePassword('/bee', { record: '{}', password: 'seal-password-9' });
    const made = from.mock.calls
      .map(([value, encoding], i) => [value, encoding, from.mock.results[i].value])
      .filter(([value, encoding]) => value === 'seal-password-9' && encoding === 'utf8');
    from.mockRestore();
    expect(made).toHaveLength(1);
    expect(made[0][2].every((byte) => byte === 0)).toBe(true);
    expect(core.calls[0].params.password_b64).toBe(
      Buffer.from('seal-password-9', 'utf8').toString('base64')
    );
  });

  // Design 0013, "RPC API keys" (PRF-6(e)): each RPC-key request names its
  // caller and needs a core whose hello echoed `rpc_api_keys`.
  test("the RPC-key requests go as their caller, with the store's requires", async () => {
    const core = new FakeCore(() => ({ providers: [] }));
    const { vaultBackend } = load(core);
    await vaultBackend.secrets.rpcApiKeys();
    await vaultBackend.secrets.rpcApiKeyStatus('chrome');
    await vaultBackend.secrets.rpcApiKeyStatus();
    await vaultBackend.secrets.setRpcApiKey({ id: 'alchemy', api_key: 'k' }, 'chrome');
    await vaultBackend.secrets.removeRpcApiKey({ id: 'alchemy' });
    expect(core.calls.map(({ method, params, context }) => [method, params, context])).toEqual([
      ['secrets.rpc_api_keys', {}, { caller: 'shell' }],
      ['secrets.rpc_api_key_status', {}, { caller: 'chrome' }],
      ['secrets.rpc_api_key_status', {}, { caller: 'shell' }],
      ['secrets.set_rpc_api_key', { id: 'alchemy', api_key: 'k' }, { caller: 'chrome' }],
      ['secrets.remove_rpc_api_key', { id: 'alchemy' }, { caller: 'shell' }],
    ]);
    for (const { options } of core.calls) {
      expect(options.requires({ store_moved: ['rpc_api_keys'] })).toBe(true);
      expect(options.requires({ store_moved: ['vault_meta'] })).toBe(false);
      expect(options.requires({ store_moved: [] })).toBe(false);
    }
  });

  // Design 0012, APB-3: the moved files' write methods name their caller (a
  // page's own under `page`, the chrome's narrowing, main's own as `shell`).
  test('grant writes go as the page, the chrome or main itself', async () => {
    const core = new FakeCore(() => ({}));
    const { vaultBackend } = load(core);
    const page = {
      origin: 'https://app.example',
      top_origin: 'https://app.example',
      frame: 1,
      navigation: 2,
      agent: false,
    };
    await vaultBackend.approval.grant({ store: 'swarm', change: { op: 'connect' } }, page);
    await vaultBackend.approval.grant({
      store: 'swarm',
      change: { op: 'connect', key: page.origin },
    });
    await vaultBackend.approval.revoke(
      { store: 'radicle', key: page.origin, what: 'grant' },
      'chrome'
    );
    await vaultBackend.approval.touch({ store: 'radicle' }, page);
    await vaultBackend.approval.grants({ store: 'swarm' });
    await vaultBackend.approval.radicleWrite({ key: page.origin }, page);
    expect(
      core.calls.map(({ method, context, params }) => [method, context, params.authorization])
    ).toEqual([
      ['approval.grant', { caller: 'page', page }, undefined],
      ['approval.grant', { caller: 'shell' }, undefined],
      ['approval.revoke', { caller: 'chrome' }, undefined],
      ['approval.touch', { caller: 'page', page }, undefined],
      ['approval.grants', { caller: 'shell' }, undefined],
      // A page's Radicle write, counted in R-6 (design 0012, "A page's
      // Radicle write"): under its page, for its own key.
      ['approval.radicle_write', { caller: 'page', page }, undefined],
    ]);
  });

  // Design 0012, PHN-2: a phone job opens under the page it is for (main's
  // own as `shell`); the chrome's "sent" mark and answer go as `chrome`, and
  // main's own end of a job (its timeout) as `shell`.
  test('phone jobs go as the page or main, their marks and answers as the chrome or main', async () => {
    const core = new FakeCore(() => ({}));
    const { vaultBackend } = load(core);
    const page = {
      origin: 'https://app.example',
      top_origin: 'https://app.example',
      frame: 1,
      navigation: 2,
      agent: false,
    };
    const job = {
      account: 1,
      address: '0xabc',
      method: 'message',
      payload: { message: '0x00' },
      target: 7,
    };
    await vaultBackend.phone.job({ ...job, authorization: { token: 't' } }, page);
    await vaultBackend.phone.job(job);
    await vaultBackend.phone.sent({ job: 'j-1', sender: 7 });
    await vaultBackend.phone.result({ job: 'j-1', sender: 7, result: '0x' });
    await vaultBackend.phone.result(
      { job: 'j-1', sender: 7, error: { code: 'REMOTE_TIMEOUT' } },
      null
    );
    expect(core.calls.map(({ method, context, params }) => [method, context, params])).toEqual([
      ['phone.job', { caller: 'page', page }, { ...job, authorization: { token: 't' } }],
      ['phone.job', { caller: 'shell' }, job],
      ['phone.sent', { caller: 'chrome' }, { job: 'j-1', sender: 7 }],
      ['phone.result', { caller: 'chrome' }, { job: 'j-1', sender: 7, result: '0x' }],
      [
        'phone.result',
        { caller: 'shell' },
        { job: 'j-1', sender: 7, error: { code: 'REMOTE_TIMEOUT' } },
      ],
    ]);
  });

  // fc-protocol's PageContext: a null origin (or any field the core can't
  // decode) is a protocol error, and the core exits. Main never sends one.
  test("a PageContext the core can't decode is refused invalid_argument, never sent", async () => {
    const core = new FakeCore(() => ({}));
    const { vaultBackend } = load(core);
    const page = {
      origin: 'https://app.example',
      top_origin: 'https://app.example',
      frame: 1,
      navigation: 2,
      agent: false,
    };
    const undecodable = [
      { ...page, origin: null },
      { ...page, top_origin: null },
      { ...page, origin: undefined, top_origin: undefined },
      { ...page, origin: 7 },
      { ...page, frame: null },
      { ...page, frame: -1 },
      { ...page, navigation: undefined },
      { ...page, navigation: 1.5 },
      { ...page, agent: 'yes' },
      // cored 0.21.0 exits on a transport key that isn't a string or null.
      { ...page, transport_key: 7 },
      { ...page, transport_key: false },
      { ...page, transport_key: ['ipns://k51'] },
      { ...page, transport_key: { key: 'ipns://k51' } },
      'https://app.example',
    ];
    for (const bad of undecodable) {
      for (const send of [
        () => vaultBackend.approval.touch({ store: 'dapp', chain_id: 1 }, bad),
        () => vaultBackend.approval.radicleWrite({ key: page.origin }, bad),
      ]) {
        await expect(send()).rejects.toMatchObject({
          name: 'VaultBackendError',
          code: 'invalid_argument',
        });
      }
    }
    expect(core.calls).toEqual([]);
    // An empty origin decodes: the core answers it (from 0.18.0, with its
    // own invalid_argument). No agent field, or a null one, decodes too:
    // the core then lets no standing rule answer.
    // A transport key absent, null or a string decodes (cored 0.21.0).
    const named = {
      ...page,
      origin: 'docs.example.org',
      top_origin: 'docs.example.org',
      transport_key: 'ipns://k51abc',
    };
    const goods = [
      { ...page, origin: '', top_origin: '' },
      { ...page, agent: undefined },
      { ...page, agent: null },
      named,
      { ...page, transport_key: null },
      { ...page, transport_key: undefined },
    ];
    for (const good of goods) {
      await vaultBackend.approval.touch({ store: 'dapp', chain_id: 1 }, good);
    }
    expect(core.calls.map(({ context }) => context)).toEqual(
      goods.map((good) => ({ caller: 'page', page: good }))
    );
  });

  // A Safe approval lives in the memory of the core process that gave it
  // (freedom-core design 0012): main tells that process's end from another
  // failure of `approval.end` (safe-approvals.js).
  test("the core process's mark: ended once it exits, or once main stops its client", () => {
    let current = null;
    jest.resetModules();
    const gen = { exited: false };
    const core = new FakeCore(() => ({}));
    core.current = gen;
    core.serves = (g) => g === gen && !g.exited;
    jest.doMock('./core-process', () => ({ getCoreClient: () => current }));
    const { vaultBackend } = require('./vault-backend');
    expect(vaultBackend.coreProcess()).toBeNull();
    current = core;
    const mark = vaultBackend.coreProcess();
    expect(mark).not.toBeNull();
    expect(vaultBackend.coreProcessEnded(mark)).toBe(false);
    // None answered: ended. Not a mark: not proof of anything.
    expect(vaultBackend.coreProcessEnded(null)).toBe(true);
    expect(vaultBackend.coreProcessEnded(undefined)).toBe(false);
    expect(vaultBackend.coreProcessEnded({})).toBe(false);
    // Exited (a crash, a hang killed, a restart under way).
    gen.exited = true;
    expect(vaultBackend.coreProcessEnded(mark)).toBe(true);
    expect(vaultBackend.coreProcess()).toBeNull();
    // Stopped by main, the process still winding down.
    gen.exited = false;
    expect(vaultBackend.coreProcessEnded(mark)).toBe(false);
    current = null;
    expect(vaultBackend.coreProcessEnded(mark)).toBe(true);
  });
});
