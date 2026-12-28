const PLANS = [
  { id: 'starter', title: 'Starter', depth: 20, days: 30, usableBytes: 687_620_000 },
  { id: 'advanced', title: 'Advanced', depth: 21, days: 180, usableBytes: 2_600_000_000 },
  { id: 'plus', title: 'Plus', depth: 22, days: 365, usableBytes: 7_730_000_000 },
];
// The setup state's custom sizes (a slice of them).
const SIZES = [
  { depth: 19, usableBytes: 112_060_000 },
  { depth: 20, usableBytes: 687_620_000 },
  { depth: 23, usableBytes: 19_940_000_000 },
  { depth: 28, usableBytes: 993_650_000_000 },
];
const STATE = { plans: PLANS, sizes: SIZES };

const ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';

function stateWith(overrides = {}) {
  return {
    node: { status: 'running', error: null, registryMode: 'bundled' },
    readiness: { ok: false, key: 'needs-storage', reason: 'no-usable-stamps', message: '' },
    operation: null,
    plans: PLANS,
    ...overrides,
  };
}

describe('swarm-readiness view helpers', () => {
  let mod;
  beforeAll(async () => {
    mod = await import('./swarm-readiness.js');
  });

  test('formats node modes and leaves an unknown one blank', () => {
    expect(mod.formatSwarmMode('light')).toBe('Light');
    expect(mod.formatSwarmMode('ultraLight')).toBe('Ultra-light');
    expect(mod.formatSwarmMode('full')).toBe('Full');
    expect(mod.formatSwarmMode(null)).toBeNull();
    expect(mod.formatSwarmMode('ultra-light')).toBeNull();
  });

  test('formats plan sizes in decimal units, like the effective-volume table', () => {
    expect(mod.formatStorageSize(100_000_000)).toBe('100 MB');
    expect(mod.formatStorageSize(1_000_000_000)).toBe('1 GB');
    expect(mod.formatStorageSize(5_000_000_000)).toBe('5 GB');
    expect(mod.formatStorageSize(2_600_000_000)).toBe('2.6 GB');
    expect(mod.formatStorageSize(687_620_000)).toBe('688 MB');
    expect(mod.formatStorageSize(105_510_000_000)).toBe('106 GB');
    expect(mod.formatStorageSize(993_650_000_000)).toBe('994 GB');
    expect(mod.formatStorageSize(2_040_000_000_000)).toBe('2 TB');
    expect(mod.formatStorageSize(0)).toBe('--');
  });

  test('steps down to kB and B below a megabyte instead of reading "0 MB"', () => {
    // Depth 17, the smallest batch swarm_addBatch accepts.
    expect(mod.formatStorageSize(44_700)).toBe('45 kB');
    expect(mod.formatStorageSize(1_000_000)).toBe('1 MB');
    expect(mod.formatStorageSize(999_499)).toBe('999 kB');
    expect(mod.formatStorageSize(999_500)).toBe('1 MB');
    expect(mod.formatStorageSize(1_000)).toBe('1 kB');
    expect(mod.formatStorageSize(999.4)).toBe('999 B');
    expect(mod.formatStorageSize(999.5)).toBe('1 kB');
    expect(mod.formatStorageSize(1)).toBe('1 B');
  });

  test('formats durations the way the plans and extend options name them', () => {
    expect(mod.formatDays(30)).toBe('1 month');
    expect(mod.formatDays(90)).toBe('3 months');
    expect(mod.formatDays(180)).toBe('6 months');
    expect(mod.formatDays(365)).toBe('1 year');
    expect(mod.formatDays(730)).toBe('2 years');
    expect(mod.formatDays(7)).toBe('7 days');
    expect(mod.formatDays(1)).toBe('1 day');
  });

  // #1609: never more than is left, and hours beside the days under a week.
  test.each([
    [1, 'less than a minute'],
    [59, 'less than a minute'],
    [60, '1 minute'],
    [3_599, '59 minutes'],
    [3_600, '1 hour'],
    [86_399, '23 hours'],
    [86_400, '1 day'],
    [90_000, '1 day 1 hour'],
    [2 * 86_400 - 60, '1 day 23 hours'],
    [2 * 86_400, '2 days'],
    [7 * 86_400 - 1, '6 days 23 hours'],
    [7 * 86_400, '7 days'],
    [30 * 86_400 + 3_600, '30 days'],
  ])('formatTimeLeft(%i) is %s', (seconds, text) => {
    expect(mod.formatTimeLeft(seconds)).toBe(text);
  });

  test('describes plans and the armed operation', () => {
    expect(mod.describePlan(PLANS[0])).toBe('Up to 688 MB for 1 month');
    expect(
      mod.describeOperationTarget({ request: { kind: 'buy', planId: 'advanced' } }, STATE)
    ).toBe('Advanced: up to 2.6 GB for 6 months');
    expect(
      mod.describeOperationTarget({ request: { kind: 'extend', batchId: 'ab', days: 90 } }, STATE)
    ).toBe('Keep your storage 3 months longer');
    expect(
      mod.describeOperationTarget(
        { request: { kind: 'extend', batchId: 'ab', days: 0, depth: 22 } },
        STATE
      )
    ).toBe('Grow your storage to 7.7 GB');
    expect(
      mod.describeOperationTarget(
        { request: { kind: 'deposit', amountPlur: '5000000000000000' } },
        STATE
      )
    ).toBe('Add 0.5 xBZZ to the chequebook deposit');
    expect(mod.describeOperationTarget({ request: { kind: 'deposit' } }, STATE)).toBe(
      'Top up the chequebook deposit'
    );
  });

  test('describes a custom size and duration, and growing past the plans (#1257)', () => {
    expect(mod.describeSize(SIZES[0])).toBe('Depth 19 · up to 112 MB');
    expect(mod.describeSize(SIZES[3])).toBe('Depth 28 · up to 994 GB');
    expect(
      mod.describeOperationTarget({ request: { kind: 'buy', depth: 23, days: 45 } }, STATE)
    ).toBe('Custom: up to 19.9 GB for 45 days');
    expect(
      mod.describeOperationTarget({ request: { kind: 'buy', depth: 31, days: 45 } }, STATE)
    ).toBe('Custom storage');
    expect(
      mod.describeOperationTarget(
        { request: { kind: 'extend', batchId: 'ab', days: 0, depth: 28 } },
        STATE
      )
    ).toBe('Grow your storage to 994 GB');
    expect(
      mod.describeOperationTarget({ request: { kind: 'extend', batchId: 'ab', days: 400 } }, STATE)
    ).toBe('Keep your storage 400 days longer');
  });

  test('titles and copy follow the operation kind', () => {
    expect(mod.describeOperationTitle(null)).toBe('Publish Setup');
    expect(mod.describeOperationTitle({ request: { kind: 'extend' } })).toBe('Extend Storage');
    expect(mod.describeExecuting({ request: { kind: 'buy' } }).title).toBe(
      'Activating Your Storage'
    );
    // Whatever the kind, the approvals panel decides before anything is paid.
    for (const kind of ['buy', 'extend', 'deposit']) {
      expect(mod.describeExecuting({ phase: 'approving', request: { kind } })).toEqual({
        title: 'Review the Purchase',
        text: 'Review it in the approvals panel of the window where you chose it. Your Swarm node pays nothing more for it unless you approve it there; rejecting it there, or Cancel here, cancels it.',
      });
    }
    // A buy whose chequebook deposit Freedom didn't let through says so,
    // and why (Codex round 38); one opened or not due says nothing of it.
    expect(mod.describeDone({ request: { kind: 'buy' }, result: { seen: 'usable', settlement: 'unconfirmed' } })).toContain(
      "Freedom didn't let its chequebook deposit through: it couldn't confirm the deposit was still due."
    );
    expect(mod.describeDone({ request: { kind: 'buy' }, result: { settlement: 'withheld' } })).toContain(
      "Freedom didn't let its chequebook deposit through: what the purchase was approved for changed."
    );
    expect(mod.describeDone({ request: { kind: 'buy' }, result: {} })).not.toMatch(/chequebook deposit/);
    expect(
      mod.describeDone({ request: { kind: 'deposit', amountPlur: '1000000000000000' }, result: {} })
    ).toBe('Freedom verified a credit of 0.1 xBZZ to the chequebook deposit.');
    // Sent in the node's word, with no verified receipt yet (#1571): never "Added".
    expect(mod.describeDone({ request: { kind: 'deposit', amountPlur: '1000000000000000' }, result: { deposit: true, pending: true } })).toBe(
      "Your node answered the top-up of 0.1 xBZZ. Freedom hasn't verified its transfer yet."
    );
    expect(mod.describeDone({ request: { kind: 'deposit', amountPlur: '1000000000000000' }, result: { deposit: true, pending: true } })).not.toMatch(/Added/);
    // A 2xx with no transfer of its own, for a chosen amount or the target (round 11): never "Added".
    for (const request of [{ kind: 'deposit', amountPlur: '1000000000000000' }, { kind: 'deposit' }]) {
      const copy = mod.describeDone({ request, result: { deposit: true, noTransfer: true } });
      // No promise of another list's rows (round 27).
      expect(copy).toBe('Your node answered the top-up without a transfer through Freedom.');
      expect(copy).not.toMatch(/Added|topped up|credit/);
    }
    expect(mod.describeDone({ request: { kind: 'deposit' }, result: { alreadyFull: true } })).toBe(
      "Your node's figures show the chequebook deposit at its target."
    );
    // A verified credit of a top-up to the target: that, and no claim that
    // uploads can pay again (round 25).
    expect(mod.describeDone({ request: { kind: 'deposit' }, result: { deposit: true } })).toBe(
      "Freedom verified the top-up's credit to the chequebook deposit. Check Deposit shows the balance of the account read now: match its chequebook with this result's."
    );
  });

  // Round 27: Freedom checks the batch and says only the last thing the node
  // said; what to do now comes from readiness now, its action decided once.
  test('a bought batch is checked, said by the last observation only, through a failed read, a recovery, a loss of peers and dismissal', () => {
    const checking = (seen) => ({ phase: 'confirming', request: { kind: 'buy', planId: 'starter' }, result: { batchId: 'a'.repeat(64), seen } });
    expect(mod.describeExecuting(checking(null))).toEqual({
      title: 'Checking Your Storage',
      text: 'Your node answered that it bought this storage. Freedom is checking it with your node: nothing read yet. You can close this screen.',
    });
    expect(mod.describeExecuting(checking('unreadable')).text).toMatch(/: Freedom couldn't read your node's storage just now\./);
    expect(mod.describeExecuting(checking('unlisted')).text).toMatch(/: your node doesn't list it yet\./);
    expect(mod.describeExecuting(checking('pending')).text).toMatch(/: your node lists it as not usable yet\./);
    expect(mod.describeExecuting(checking(null)).text).not.toMatch(/network/i);
    expect(mod.describePublishCta(stateWith({ operation: checking(null) }))).toMatchObject({ label: 'Checking Storage…', hint: 'Freedom is checking your new storage', target: 'setup' });
    const buy = (result) => ({ request: { kind: 'buy' }, result: { batchId: 'a'.repeat(64), ...result } });
    const ready = { readiness: { ok: true, key: 'ready' } };
    const lostPeers = { readiness: { ok: false, key: 'connecting' } };
    // Usable at the last poll; then the node loses its peers: no "publish now".
    expect(mod.describeDone(buy({ seen: 'usable' }), ready)).toBe('Your storage is bought; your node reported it usable. You can publish on Swarm now.');
    expect(mod.describeDone(buy({ seen: 'usable' }), lostPeers)).toBe('Your storage is bought; your node reported it usable. Storage shows whether it can be used.');
    // The deadline after a failed read, then a recovery that makes it usable.
    expect(mod.describeDone(buy({ slow: true, seen: 'unreadable' }), lostPeers)).toBe("Your storage is bought; Freedom couldn't read your node's storage when it last checked. Storage shows whether it can be used.");
    expect(mod.describeDone(buy({ slow: true, seen: 'unreadable' }), ready)).toBe("Your storage is bought; Freedom couldn't read your node's storage when it last checked. You can publish on Swarm now.");
    expect(mod.describeDone(buy({ slow: true, seen: 'pending' }), lostPeers)).toBe('Your storage is bought; your node listed it as not usable yet when Freedom last checked. Storage shows whether it can be used.');
    // The node's report, never a diagnosis.
    expect(mod.describeDone(buy({ slow: true, seen: 'not-propagating' }), lostPeers)).toBe("Your storage is bought; your node reports it isn't propagating it. Storage shows whether it can be used.");
    expect(mod.describeDone(buy({ slow: true, seen: 'not-propagating' }), lostPeers)).not.toMatch(/didn't take|rejected|network/);
    expect(mod.describeDone(buy({ slow: true, seen: 'full' }), lostPeers)).toBe('Your storage is bought; your node reports it has no room left. Storage shows whether it can be used.');
    expect(mod.describeDone(buy({ seen: 'usable' }))).not.toMatch(/publish on Swarm now/);
    // On screen, not ready: where to look, nothing more.
    expect(mod.describePublishCta(stateWith({ operation: { phase: 'done', request: { kind: 'buy' }, result: { batchId: 'a'.repeat(64), slow: true, seen: 'not-propagating' } }, readiness: { ok: false, key: 'needs-storage', action: 'storage' } }))).toMatchObject({ label: 'Manage Storage', hint: 'Storage shows your new batch as your node lists it', target: 'storage' });
    // Dismissed: readiness's own action, never a purchase over a batch that exists.
    expect(mod.describePublishCta(stateWith({ operation: null, readiness: { ok: false, key: 'needs-storage', action: 'storage' } }))).toMatchObject({ label: 'Manage Storage', target: 'storage' });
  });

  // Round 28: the publishing hint takes the credit's tier, as the card does.
  test("the ready card's paying-peers hint follows the credit's tier, never the raw switch; a purchase being priced says so", () => {
    const ready = stateWith({ readiness: { ok: true, key: 'ready' } });
    const credit = (over) => ({ node: 'running', support: 'supported', swapEnable: true, paying: true, toggle: { inProgress: false }, chequebookState: 'present', chequebook: { address: '0x' + 'ab'.repeat(20) }, ...over });
    expect(mod.describePublishCta(ready, credit({ swapEnable: false, paying: false }))).toMatchObject({ hint: 'Paying peers is off, so large uploads can stall' });
    // Off beside a paying report: no tier, so no claim either way.
    expect(mod.describePublishCta(ready, credit({ swapEnable: false, paying: true }))).toMatchObject({ hint: 'View and extend your storage' });
    // A switch still changing says nothing yet.
    expect(mod.describePublishCta(ready, credit({ swapEnable: false, paying: false, toggle: { inProgress: true } }))).toMatchObject({ hint: 'View and extend your storage' });
    expect(mod.describePublishCta(stateWith({ readiness: { ok: false, key: 'needs-storage', action: 'none-listed' }, operation: { phase: 'quoting', payable: false } }))).toMatchObject({ label: 'Publishing Setup', hint: 'Freedom is getting a price for the purchase' });
  });

  test("readiness's action picks the card's button, its hint a fact (round 35): nothing listed, a search that couldn't finish, a batch that exists, a purchase that may have paid", () => {
    const needs = (action) => stateWith({ readiness: { ok: false, key: 'needs-storage', action } });
    // Nothing listed: never a plain "buy", as storage a site bought for this
    // wallet can still appear (round 30).
    expect(mod.describePublishCta(needs('none-listed'))).toMatchObject({ label: 'Set Up Publishing', hint: 'Your node lists no storage now', target: 'setup' });
    expect(mod.describePublishCta(needs('check-scan'))).toMatchObject({ label: 'Publishing Setup', hint: "The node couldn't finish looking for storage this wallet owns", target: 'setup' });
    expect(mod.describePublishCta(needs('storage'))).toMatchObject({ label: 'Manage Storage', hint: 'None of your storage can be used now', target: 'storage' });
    // A purchase that may have paid for a batch the node doesn't list: Storage first (round 29).
    expect(mod.describePublishCta(needs('unresolved'))).toMatchObject({ label: 'Manage Storage', hint: "A purchase may have been paid: Freedom can't confirm a batch", target: 'storage' });
    for (const action of ['none-listed', 'check-scan', 'unresolved', 'storage']) expect(mod.describePublishCta(needs(action)).hint).not.toMatch(/\bbuy|before buying|first\b/i);
    // A batch still propagating takes uploads (ok); one without the flag may be new or rejected.
    expect(mod.describePublishCta(stateWith({ readiness: { ok: true, key: 'storage-pending' } }))).toMatchObject({ label: 'Manage Storage', hint: 'Uploads wait until your new batch is usable', target: 'storage' });
    expect(mod.describePublishCta(stateWith({ readiness: { ok: false, key: 'storage-pending' } }))).toMatchObject({ label: 'Manage Storage', hint: "A batch isn't usable yet", target: 'storage' });
  });

  test('builds an EIP-681 payment request for a plain xDAI transfer on Gnosis', () => {
    expect(mod.buildPaymentUri(ADDRESS, '460000000000000000')).toBe(
      `ethereum:${ADDRESS}@100?value=460000000000000000`
    );
  });

  test('pre-fills fund.ethswarm.org with the node address and the xDAI to deliver', () => {
    const url = new URL(mod.buildFundUrl(ADDRESS, '0.46'));
    expect(url.origin).toBe('https://fund.ethswarm.org');
    expect(url.searchParams.get('destination')).toBe(ADDRESS);
    expect(url.searchParams.get('dai')).toBe('0.46');
    expect(url.searchParams.get('bzz')).toBe('0');
  });

  describe('describePublishCta', () => {
    test('is hidden without state, for a stopped node and with Swarm off', () => {
      expect(mod.describePublishCta(null).visible).toBe(false);
      expect(
        mod.describePublishCta(stateWith({ node: { status: 'stopped', registryMode: 'none' } }))
          .visible
      ).toBe(false);
      expect(
        mod.describePublishCta(stateWith({ node: { status: 'running', registryMode: 'disabled' } }))
          .visible
      ).toBe(false);
    });

    test('offers setup when storage is missing and storage management when ready', () => {
      expect(mod.describePublishCta(stateWith())).toMatchObject({
        visible: true,
        disabled: false,
        label: 'Set Up Publishing',
        target: 'setup',
      });
      expect(
        mod.describePublishCta(stateWith({ readiness: { ok: true, key: 'ready' } }))
      ).toMatchObject({ label: 'Manage Storage', target: 'storage' });
    });

    test('warns on the ready CTA that uploads can stall while paying peers is off (#488)', () => {
      const ready = stateWith({ readiness: { ok: true, key: 'ready' } });
      expect(
        mod.describePublishCta(ready, { support: 'supported', swapEnable: false })
      ).toMatchObject({
        label: 'Manage Storage',
        target: 'storage',
        hint: 'Paying peers is off, so large uploads can stall',
      });
      // On, or a node that does not honour the switch: the usual hint.
      for (const credit of [
        { support: 'supported', swapEnable: true },
        { support: 'unsupported', swapEnable: false },
        null,
      ]) {
        expect(mod.describePublishCta(ready, credit).hint).toBe('View and extend your storage');
      }
    });

    test('shows the payment it is waiting for, and a purchase in flight', () => {
      const awaiting = stateWith({
        operation: { phase: 'awaiting-funds', payable: true, quote: { send: { display: '0.46' }, sufficientFunds: false, xdaiToSendWei: '455000000000000000' } },
      });
      expect(mod.describePublishCta(awaiting)).toMatchObject({
        label: 'Waiting for Payment',
        hint: 'Send 0.46 xDAI to your node (rounded up to the cent)',
        target: 'setup',
      });
      expect(
        mod.describePublishCta(stateWith({ operation: { phase: 'executing' } }))
      ).toMatchObject({ label: 'Buying Storage…', disabled: false });
      // Asking the approvals panel: the decision is there.
      expect(
        mod.describePublishCta(
          stateWith({ operation: { phase: 'approving', quote: { send: { display: '0.46' } } } })
        )
      ).toMatchObject({
        label: 'Review the Purchase',
        hint: 'Waiting for you in the approvals panel',
        target: 'setup',
      });
    });

    // Round 25: a failure that may have sent a payment says so whatever is
    // ready; one that sent nothing yields to storage that works.
    test('an attempt that sent nothing yields to storage that works; one that may have paid says so', () => {
      const failed = { phase: 'failed', outcome: 'nothing-sent' };
      expect(mod.describePublishCta(stateWith({ operation: failed }))).toMatchObject({
        hint: 'The last purchase failed; nothing was sent',
        target: 'setup',
      });
      expect(
        mod.describePublishCta(
          stateWith({ operation: failed, readiness: { ok: true, key: 'ready' } })
        )
      ).toMatchObject({ label: 'Manage Storage', target: 'storage' });
      for (const operation of [{ phase: 'failed', outcome: 'may-have-gone-out' }, { phase: 'cancelled', outcome: 'may-have-gone-out' }, { phase: 'failed' }]) {
        expect(mod.describePublishCta(stateWith({ operation, readiness: { ok: true, key: 'ready' } }))).toMatchObject({
          hint: 'A payment of the last purchase may have gone out',
          target: 'setup',
        });
      }
      // A top-up or an extension on its way says what it is doing.
      expect(mod.describePublishCta(stateWith({ operation: { phase: 'executing', request: { kind: 'deposit' } } }))).toMatchObject({ label: 'Topping Up the Deposit…' });
      expect(mod.describePublishCta(stateWith({ operation: { phase: 'executing', request: { kind: 'extend' } } }))).toMatchObject({ label: 'Extending Storage…' });
      // A bought batch not usable now offers no new plan.
      expect(mod.describePublishCta(stateWith({ operation: { phase: 'done', request: { kind: 'buy' }, result: { batchId: 'a'.repeat(64), slow: true } }, readiness: { ok: false, key: 'needs-storage' } }))).toMatchObject({ label: 'Manage Storage', target: 'storage' });
    });

    test('stays reachable while the node connects or has failed, so setup can explain', () => {
      expect(
        mod.describePublishCta(stateWith({ readiness: { ok: false, key: 'chain-syncing' } }))
      ).toMatchObject({ disabled: false, hint: 'Connecting to Gnosis Chain…' });
      expect(
        mod.describePublishCta(
          stateWith({
            node: { status: 'error', error: 'Exited with code 1', registryMode: 'none' },
            readiness: { ok: false, key: 'error' },
          })
        )
      ).toMatchObject({ visible: true, disabled: false, target: 'setup' });
      expect(
        mod.describePublishCta(stateWith({ readiness: { ok: false, key: 'checking' } }))
      ).toMatchObject({ disabled: true, target: 'setup' });
    });

    test('opens setup while Ant looks for the wallet storage, with its progress (#510, #484)', () => {
      const card = (readiness) =>
        mod.describePublishCta(
          stateWith({ readiness: { ok: false, key: 'checking', ...readiness } })
        );
      expect(card({ rediscovery: 'running', progress: null })).toMatchObject({
        visible: true,
        disabled: false,
        target: 'setup',
        hint: 'Looking for your existing storage…',
      });
      expect(card({ rediscovery: 'running', progress: 42 })).toMatchObject({
        disabled: false,
        hint: 'Looking for your existing storage… 42%',
      });
      expect(card({ rediscovery: 'retrying', progress: 7 })).toMatchObject({
        visible: true,
        disabled: false,
        target: 'setup',
        hint: 'Looking for your existing storage… 7% (retrying)',
      });
    });
  });

  test('round 16: no "Waiting for Payment" or amount for a figure main does not ask for; the reason instead', () => {
    const quote = { send: { display: '0.46' }, sufficientFunds: false, xdaiToSendWei: '455000000000000000' };
    const withheld = (extra) => mod.describePublishCta(stateWith({ operation: { phase: 'awaiting-funds', payable: false, quote, ...extra } }));
    expect(withheld({})).not.toMatchObject({ label: 'Waiting for Payment' });
    expect(withheld({ withheld: 'setting-up' })).toMatchObject({ label: 'Publishing Setup', hint: "Setting up this node's wallet" });
    expect(withheld({ withheld: 'locked' })).toMatchObject({ label: 'Publishing Setup', hint: 'Unlock your wallet to go on' });
    expect(JSON.stringify(withheld({ withheld: 'setting-up' }))).not.toContain('0.46');
    // A key Freedom couldn't read is said so, not as setup under way.
    expect(withheld({ withheld: 'unavailable' })).toMatchObject({ label: 'Publishing Setup', hint: "Freedom couldn't read your wallet's address" });
  });

  test('round 17, B9: with another wallet\'s balances on the card, the payable hint names no figure beside it', () => {
    const A = '0x' + 'aa'.repeat(20);
    const B = '0x' + 'bb'.repeat(20);
    const quote = { walletAddress: A, send: { display: '0.46' }, sufficientFunds: false, xdaiToSendWei: '455000000000000000' };
    const at = (walletAddress) => mod.describePublishCta(stateWith({ account: { walletAddress }, operation: { phase: 'awaiting-funds', payable: true, quote } }));
    expect(at(B)).toMatchObject({ label: 'Waiting for Payment', hint: 'Open Setup to pay' });
    expect(JSON.stringify(at(B))).not.toContain('0.46');
    // The same wallet, whatever its case: the figure.
    expect(at(A.toUpperCase().replace('0X', '0x'))).toMatchObject({ hint: 'Send 0.46 xDAI to your node (rounded up to the cent)' });
  });

  test('on a Swarm node Freedom does not run, the button only opens its storage to look at, whatever an operation says (#1571)', () => {
    const payable = { id: 3, phase: 'awaiting-funds', quote: { sufficientFunds: false, xdaiToSendWei: '1000', send: { display: '0.01' } } };
    for (const registryMode of ['external', 'reused']) {
      for (const extra of [{}, { operation: payable }, { readiness: { key: 'ready', ok: true, message: 'Ready.' } }]) {
        expect(mod.describePublishCta(stateWith({ node: { status: 'running', registryMode }, ...extra }))).toMatchObject({
          visible: true,
          disabled: false,
          label: 'View Storage',
          target: 'storage',
        });
      }
      // Its hint a fact, never where else to buy (round 36).
      expect(mod.describePublishCta(stateWith({ node: { status: 'running', registryMode } })).hint).toBe("Freedom doesn't buy storage for a node it doesn't run");
      // Not while it doesn't run.
      expect(mod.describePublishCta(stateWith({ node: { status: 'error', registryMode } })).visible).toBe(false);
    }
  });
});

// Round 24 (#1571): a done result says what its own answer did, with no
// account of other attempts or counts of payments: the payment list on
// Check Deposit is the one place for those.
describe('a done result says what its own answer did, nothing of other attempts', () => {
  let describeDone;
  let describeExecuting;
  beforeAll(async () => {
    ({ describeDone, describeExecuting } = await import('./swarm-readiness.js'));
  });
  test('no retry narrative or payment count, whatever fields a result carries', () => {
    const deposit = { request: { kind: 'deposit', amountPlur: '1000000000000000' }, result: { deposit: true, supersededBy: 1, verifiedPayments: 2, othersMayHavePaid: true } };
    expect(describeDone(deposit)).toBe('Freedom verified a credit of 0.1 xBZZ to the chequebook deposit.');
  });
  test('an extension or a top-up in progress names what Freedom is sending, never a payment under way (round 26)', () => {
    expect(describeExecuting({ phase: 'executing', request: { kind: 'extend' } }).text).toBe('Freedom is checking your Swarm node and sending it the extension. This takes about a minute. You can close this screen.');
    expect(describeExecuting({ phase: 'executing', request: { kind: 'deposit' } }).text).toBe('Freedom is checking your Swarm node and sending it the top-up. This takes about a minute. You can close this screen.');
  });

  test('a buy in progress never says it is swapping before it knows it needs to', () => {
    expect(describeExecuting({ phase: 'executing', request: { kind: 'buy' } }).text).toBe(
      'Freedom is checking your Swarm node and sending it the purchase. This takes about a minute. You can close this screen.'
    );
  });
});
