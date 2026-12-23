/**
 * Settings → Swarm publishing status line (settings-publishing.js): only a
 * figure main asks for now is a wait for the user's payment (Codex round 17
 * on #1571).
 */

const { describePublishingStatus, describePublishingRow, publishingRoute } = require('./settings-publishing.js');

const quote = { walletAddress: '0x' + '2'.repeat(40), sufficientFunds: false, xdaiToSendWei: '1', send: { display: '0.1' } };

describe('the Swarm publishing status line', () => {
  test('a payable figure is a wait for the payment', () => {
    expect(describePublishingStatus({ operation: { phase: 'awaiting-funds', payable: true, quote } })).toBe('Waiting for your payment to the Swarm node.');
  });

  test('a figure main does not ask for (payable false, the full quote still there) is no wait for a payment', () => {
    const line = describePublishingStatus({ readiness: { message: 'Publishing is not set up.' }, operation: { phase: 'awaiting-funds', payable: false, quote } });
    expect(line).not.toMatch(/payment/);
  });

  // Round 26 on #1571: the action under way by its kind, and a purchase
  // that may have paid outranks readiness. Round 27: the text and the
  // button's screen are one decision.
  test('an extension or a top-up under way is named as that; a purchase that may have paid, or one still priced, is said first', () => {
    expect(describePublishingStatus({ operation: { phase: 'executing', request: { kind: 'deposit' } } })).toBe('Topping up the deposit…');
    expect(describePublishingStatus({ operation: { phase: 'executing', request: { kind: 'extend' } } })).toBe('Extending storage…');
    expect(describePublishingStatus({ operation: { phase: 'executing', request: { kind: 'buy' } } })).toBe('Buying storage…');
    const ready = { readiness: { ok: true, key: 'ready', message: 'Ready to publish.' } };
    for (const phase of ['failed', 'cancelled']) {
      expect(describePublishingRow({ ...ready, operation: { phase, outcome: 'may-have-gone-out' } })).toEqual({ text: 'A payment of the last purchase may have gone out. Publishing setup shows what Freedom recorded of it.', action: 'setup' });
    }
    expect(describePublishingRow({ ...ready, operation: { phase: 'failed', outcome: 'nothing-sent' } })).toEqual({ text: 'Ready to publish.', action: 'storage' });
    expect(describePublishingRow({ ...ready, operation: { phase: 'quoting', payable: false } })).toEqual({ text: 'Freedom is getting a price for the purchase.', action: 'setup' });
    expect(describePublishingRow({ ...ready, operation: { phase: 'confirming' } })).toEqual({ text: 'Freedom is checking the storage your node bought.', action: 'setup' });
    expect(describePublishingRow({ ...ready, operation: null })).toEqual({ text: 'Ready to publish.', action: 'storage' });
  });

  // Round 28: a bought batch not usable now is Storage's, whatever the
  // readiness key says.
  test('a done buy whose batch is not usable now sends the row to Storage', () => {
    const unlisted = { readiness: { ok: false, key: 'needs-storage', action: 'buy', message: 'Publishing needs storage. Pick a storage plan to start.' }, operation: { phase: 'done', request: { kind: 'buy' }, result: { batchId: 'a'.repeat(64), slow: true, seen: 'unlisted' } } };
    // Its own words, never readiness's purchase advice from before it.
    expect(describePublishingRow(unlisted)).toEqual({ text: 'Your node answered that it bought storage. Storage shows the batch as your node lists it.', action: 'storage' });
  });

  // Round 28: the Publish page takes the same route.
  test('one route for Settings and the Publish page', () => {
    expect(publishingRoute({ ok: false, key: 'needs-storage', action: 'storage' })).toBe('storage');
    expect(publishingRoute({ ok: false, key: 'needs-storage', action: 'unresolved' })).toBe('storage');
    expect(publishingRoute({ ok: false, key: 'storage-pending' })).toBe('storage');
    expect(publishingRoute({ ok: false, key: 'needs-storage', action: 'none-listed' })).toBe('setup');
    expect(publishingRoute({ ok: false, key: 'needs-storage', action: 'check-scan' })).toBe('setup');
    expect(publishingRoute({ ok: false, key: 'connecting' })).toBe('setup');
    const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'publish.html'), 'utf8');
    expect(html.indexOf('scripts/settings-publishing.js')).toBeGreaterThan(-1);
    expect(html.indexOf('scripts/settings-publishing.js')).toBeLessThan(html.indexOf('scripts/publish.js'));
    const page = require('node:fs').readFileSync(require('node:path').join(__dirname, 'publish.js'), 'utf8');
    expect(page).toContain('target: publishingRoute(readiness)');
    expect(page).not.toContain("openPublishSetup?.('setup')");
  });

  test("readiness's own action picks the screen: a batch that exists is Storage's, none is the setup's", () => {
    const needs = (action, message) => ({ readiness: { ok: false, key: 'needs-storage', action, message } });
    expect(describePublishingRow(needs('storage', "None of your storage can be used to publish now. Storage shows each batch's state."))).toEqual({ text: "None of your storage can be used to publish now. Storage shows each batch's state.", action: 'storage' });
    expect(describePublishingRow(needs('none-listed', 'Your node lists no storage for this wallet now.'))).toMatchObject({ action: 'setup', text: 'Your node lists no storage for this wallet now.' });
    expect(describePublishingRow(needs('check-scan', 'The Swarm node could not finish looking…'))).toMatchObject({ action: 'setup' });
    expect(describePublishingRow({ readiness: { ok: false, key: 'storage-pending', message: "A batch your node lists isn't usable yet." } })).toMatchObject({ action: 'storage' });
  });

  test('a held payment says why', () => {
    expect(describePublishingStatus({ operation: { phase: 'quoting', withheld: 'locked', notice: 'Unlock your wallet…' } })).toBe('Unlock your wallet…');
    expect(describePublishingStatus({ operation: { phase: 'quoting', withheld: 'setting-up' } })).toBe("Freedom is still setting up this node's wallet.");
  });
});
