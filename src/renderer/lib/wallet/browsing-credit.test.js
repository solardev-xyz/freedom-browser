let mod;

beforeAll(async () => {
  mod = await import('./browsing-credit.js');
});

const XBZZ = 10n ** 16n;
const plur = (micro) => ((BigInt(micro) * XBZZ) / 1_000_000n).toString();

function credit(overrides = {}) {
  return {
    node: 'running',
    support: 'supported',
    swapEnable: true,
    // An Ant with freedom-hq/ant#126: `/node` says it pays, and deposits take an amount.
    paying: true,
    depositAmount: true,
    toggle: { inProgress: false, error: null },
    chequebook: {
      address: '0x' + 'ab'.repeat(20),
      total: '0.001',
      available: '0.0008',
      totalPlur: plur(1000),
      availablePlur: plur(800),
      availableExact: true,
    },
    spend: { day: '0.0002', week: '0.0005', dayPlur: plur(200), weekPlur: plur(500), since: 1 },
    ...overrides,
    // As the credit service gives it, from the one normalizer, unless a
    // test says otherwise (round 28).
    chequebookState: overrides.chequebookState ?? (overrides.chequebook === null ? 'absent' : overrides.chequebook === undefined && 'chequebook' in overrides ? 'unknown' : overrides.chequebook?.unknown ? 'unknown' : 'present'),
  };
}

function setup(chequebook = {}) {
  return {
    canBuy: true,
    account: {
      chequebook: {
        address: '0x' + 'ab'.repeat(20),
        deposit: '0.001',
        target: '0.001',
        needsTopUp: false,
        managed: true,
        ...chequebook,
      },
    },
  };
}

const withBalance = (micro, total = 1000, overrides = {}) =>
  credit({
    ...overrides,
    chequebook: {
      ...credit().chequebook,
      available: String(micro / 1e6),
      availablePlur: plur(micro),
      total: String(total / 1e6),
      totalPlur: plur(total),
    },
  });

describe('describeBrowsingCredit', () => {
  test('hidden until the node runs', () => {
    expect(mod.describeBrowsingCredit(null, null).visible).toBe(false);
    expect(mod.describeBrowsingCredit(credit({ node: 'stopped' }), null).visible).toBe(false);
  });

  test('a funded chequebook on a supporting node pays peers', () => {
    const view = mod.describeBrowsingCredit(credit(), setup());
    expect(view).toMatchObject({
      visible: true,
      available: '0.0008',
      detail: 'Of 0.001 xBZZ deposited',
      spend: 'Spent 0.0002 xBZZ in 24 h · 0.0005 xBZZ in 7 days',
      tier: { text: 'Paying peers', value: 'paying' },
      level: 'ok',
      status: '',
      // Any amount can be added, so the top-up is always on offer.
      showTopUp: true,
      toggle: { checked: true, disabled: false },
    });
    // freedom-hq/ant#126's measured figures, downloads and uploads.
    expect(view.costNote).toMatch(/faster downloads and for uploads/);
    expect(view.costNote).toMatch(/0\.59 xBZZ per GB/);
    expect(view.costNote).toMatch(/0\.16 xBZZ per hour of HD video/);
    expect(view.costNote).toMatch(/\(an estimate\)/);
    expect(view.costNote).toMatch(/Uploads cost about 0\.22 xBZZ per GB/);
    expect(view.costNote).not.toMatch(/0\.75|0\.35/);
    expect(view.costNote).toMatch(/never goes past what is deposited/);
  });

  test('the badge follows the node’s own word on paying', () => {
    // Switch on, credit left, but the node has not seen the funds yet.
    const view = mod.describeBrowsingCredit(credit({ paying: false }), setup());
    expect(view.tier.value).toBe('free');
    expect(view.status).toBe('The node is not paying peers yet, so downloads use the free tier and may be slow.');
  });

  test('switched off: free tier, the switch still on hand', () => {
    const view = mod.describeBrowsingCredit(credit({ swapEnable: false, paying: false }), setup());
    expect(view.tier.value).toBe('free');
    expect(view.status).toBe(
      'Paying peers is off, so downloads use the free tier and may be slow, and large uploads can stall.'
    );
    expect(view.toggle).toMatchObject({ checked: false, disabled: false });
    // The switch is node-wide: its hint names uploads too.
    expect(view.toggle.hint).toMatch(/faster downloads and for uploads/);
  });

  test('a node version without the switch: disabled, and says so', () => {
    const view = mod.describeBrowsingCredit(
      credit({ support: 'unsupported', paying: null, depositAmount: false }),
      setup()
    );
    expect(view.tier.value).toBe('free');
    expect(view.status).toMatch(/not supported by this node version/);
    expect(view.toggle).toEqual({
      checked: false,
      disabled: true,
      hint: 'Not supported by this node version.',
    });
    // The balance still shows: the chequebook reads are bee's API.
    expect(view.available).toBe('0.0008');
    // It never spends on downloads, so no cost note.
    expect(view.costNote).toBe('');
  });

  test('an ultra-light node reports the switch but cannot pay: disabled, and says why', () => {
    const view = mod.describeBrowsingCredit(
      credit({ support: 'no-settlement', paying: false }),
      setup()
    );
    expect(view.tier.value).toBe('free');
    expect(view.status).toMatch(/cannot pay peers .*ultra-light/);
    expect(view.toggle).toEqual({
      checked: false,
      disabled: true,
      hint: 'This node cannot pay peers in the mode it runs in (ultra-light).',
    });
    expect(view.costNote).toBe('');
  });

  test('a node Freedom does not run: no tier claim, switch disabled', () => {
    const view = mod.describeBrowsingCredit(credit({ support: 'unmanaged', paying: null }), setup());
    expect(view.tier).toBeNull();
    expect(view.toggle.disabled).toBe(true);
    expect(view.toggle.hint).toMatch(/own configuration/);
  });

  test('a node Freedom does not run but that says it pays: the badge, still no switch', () => {
    const view = mod.describeBrowsingCredit(credit({ support: 'unmanaged' }), setup());
    expect(view.tier.value).toBe('paying');
    expect(view.toggle.disabled).toBe(true);
  });

  test('switching: switch disabled with a hint', () => {
    const view = mod.describeBrowsingCredit(
      credit({ toggle: { inProgress: true, error: null } }),
      setup()
    );
    expect(view.toggle).toMatchObject({ disabled: true, hint: 'Switching…' });
  });

  test('a failed flip shows its error under the switch', () => {
    const view = mod.describeBrowsingCredit(
      credit({ toggle: { inProgress: false, error: 'Wait for the purchase to finish.' } }),
      setup()
    );
    expect(view.toggle.hint).toBe('Wait for the purchase to finish.');
  });

  test('low credit says so, and offers the top-up', () => {
    const view = mod.describeBrowsingCredit(withBalance(300), setup());
    expect(view.level).toBe('low');
    expect(view.tier.value).toBe('paying');
    expect(view.status).toMatch(/credit is low.*downloads and uploads/);
    expect(view.showTopUp).toBe(true);
  });

  test('empty credit falls back to the free tier, for uploads too, with the top-up', () => {
    // The node's last funds read may still say it pays; an empty credit can't.
    const view = mod.describeBrowsingCredit(withBalance(0), setup());
    expect(view.level).toBe('empty');
    expect(view.tier.value).toBe('free');
    expect(view.status).toBe(
      'The credit is used up, so downloads use the free tier and may be slow, and large uploads can stall.'
    );
    // Spent but uncashed doesn't matter: an amount is added whatever the
    // on-chain balance reads.
    expect(view.showTopUp).toBe(true);
  });

  test('an empty or low credit beside a top-up waiting for confirmation: never "used up" or "low" (#1571)', () => {
    const open = { id: 'deposit|a', kind: 'deposit', amountPlur: '1000000000000000', at: 1, hash: null };
    for (const micro of [0, 300]) {
      const view = mod.describeBrowsingCredit(withBalance(micro), { ...setup(), payments: { open: [open], notes: [], landed: null } });
      // The badge and the status from one tier (round 26), and a balance
      // that may be out of date settles none (round 27): the node's report
      // that it pays decides.
      expect(view.status).toBe('A top-up is waiting for confirmation, so the credit shown may be out of date.');
      expect(view.tier.value).toBe('paying');
      // A node that reports it doesn't pay: the free tier, said once.
      const notPaying = mod.describeBrowsingCredit(withBalance(micro, 1000, { paying: false }), { ...setup(), payments: { open: [open], notes: [], landed: null } });
      expect([notPaying.tier.value, notPaying.status]).toEqual(['free', 'A top-up is waiting for confirmation, so the credit shown may be out of date. The node is not paying peers yet, so downloads use the free tier and may be slow.']);
      // Its Top Up opens the deposit screen, which lists it and asks the user to say they checked.
      expect(view.showTopUp).toBe(true);
    }
  });

  test("the card's own credit read must have started after the landing's receipt: one out at the confirmation, or a cached one after a failed refresh, doesn't count (#1571, round 9)", () => {
    const LANDED_AT = 5_000;
    const landed = (book = {}) => ({ ...setup(book), payments: { open: [], notes: [], landed: { amountPlur: '1', at: LANDED_AT, fresh: true } } });
    // A credit read of `micro`, started at `readAt` (main's `chequebook.readAt`).
    const withRead = (micro, readAt) => {
      const view = withBalance(micro);
      view.chequebook = { ...view.chequebook, ...(readAt === undefined ? {} : { readAt }) };
      return view;
    };
    // A verification time says nothing of when it landed (round 27).
    const SINCE = 'Freedom verified a top-up, so the credit shown may be out of date.';
    // The setup's balance read is fresh, but the card's credit read started at or before the
    // receipt (it was out at the confirmation, or it is the cached one a failed refresh kept):
    // neither "used up" nor "low".
    for (const readAt of [LANDED_AT - 1, LANDED_AT, undefined]) {
      for (const micro of [0, 300]) {
        const view = mod.describeBrowsingCredit(withRead(micro, readAt), landed());
        expect(view.status).toBe(SINCE);
        expect(view.tier.value).toBe('paying');
      }
    }
    // A credit read started since: it decides.
    expect(mod.describeBrowsingCredit(withRead(0, LANDED_AT + 1), landed()).status).toMatch(/^The credit is used up/);
    expect(mod.describeBrowsingCredit(withRead(300, LANDED_AT + 1), landed()).status).toMatch(/^The credit is low/);
    // The account now shows another book: this credit is of an older one,
    // last known, deciding nothing (round 29).
    const other = mod.describeBrowsingCredit(withRead(0, 1), landed({ address: '0x' + 'cd'.repeat(20) }));
    expect(other.status).toBe('The credit shown was read earlier, so it may be out of date.');
    expect(other.detail).toMatch(/last known$/);
  });

  // Round 29: an old zero after a failed address lookup isn't current, even
  // with the account showing a book.
  test('a zero kept after a failed lookup of the book is last known: no "used up", the tier from the paying report', () => {
    const kept = withBalance(0);
    kept.chequebook = { ...kept.chequebook, stale: true };
    kept.chequebookState = 'unknown';
    const fresh = { ...setup(), account: { ...setup().account, chequebookState: 'present', stale: false } };
    const view = mod.describeBrowsingCredit(kept, fresh);
    expect(view.status).toBe('The credit shown was read earlier, so it may be out of date.');
    expect(view.status).not.toMatch(/used up|low/);
    expect(view.tier.value).toBe('paying');
    expect(view.detail).toMatch(/last known$/);
    // Even unmarked: a lookup of the book that didn't answer leaves its
    // figures last known.
    const unmarked = withBalance(0);
    unmarked.chequebookState = 'unknown';
    expect(mod.describeBrowsingCredit(unmarked, fresh).status).toBe('The credit shown was read earlier, so it may be out of date.');
  });

  test('on a Swarm node Freedom does not run, the card offers no top-up and says so as a fact, only where one would be offered (#1571, round 36)', () => {
    for (const registryMode of ['external', 'reused']) {
      const outside = { ...setup(), canBuy: false, node: { status: 'running', registryMode } };
      const empty = mod.describeBrowsingCredit(withBalance(0), outside);
      expect(empty.showTopUp).toBe(false);
      expect(empty.status).toMatch(/Freedom doesn't buy storage or top up a Swarm node it doesn't run\.$/);
      expect(empty.status).not.toMatch(/where it runs/);
      // At full credit no top-up is offered, so nothing is said of one.
      const full = mod.describeBrowsingCredit(withBalance(2000), outside);
      expect(full.showTopUp).toBe(false);
      expect(full.level).toBe('ok');
      expect(full.status ?? '').not.toMatch(/top up/i);
    }
  });

  describe('an Ant from before freedom-hq/ant#126 (top-up only to the target)', () => {
    const legacy = { paying: null, depositAmount: false, support: 'unsupported' };

    test('low or empty credit offers the top-up when the deposit is short', () => {
      expect(
        mod.describeBrowsingCredit(withBalance(300, 1000, legacy), setup({ needsTopUp: true }))
          .showTopUp
      ).toBe(true);
      expect(
        mod.describeBrowsingCredit(withBalance(0, 1000, legacy), setup({ needsTopUp: true }))
          .showTopUp
      ).toBe(true);
      // A full credit has nothing to top up to.
      expect(
        mod.describeBrowsingCredit(credit(legacy), setup({ needsTopUp: true })).showTopUp
      ).toBe(false);
    });

    test('spent but uncashed: no top-up, and says why', () => {
      // availableBalance counts every cheque written; the deposit route only
      // sees the on-chain balance, which drops once peers cash them.
      const view = mod.describeBrowsingCredit(
        withBalance(0, 1000, legacy),
        setup({ needsTopUp: false })
      );
      expect(view.showTopUp).toBe(false);
      // The node's report of its deposit, nothing of cheques (round 27).
      expect(view.status).toMatch(/Your node reports the deposit at its target, so there is nothing to top up now\.$/);
      expect(view.status).not.toMatch(/cheques|cash/);
      // Figures that don't say (an absent flag, contradicting figures) are no
      // full deposit (round 25 on #1571).
      const unsaid = mod.describeBrowsingCredit(withBalance(0, 1000, legacy), setup({ needsTopUp: null }));
      expect(unsaid.status).not.toMatch(/reads full/);
      // Nor a read that failed or is stale, or another chequebook's (round 26).
      for (const state of [{ ...setup({ needsTopUp: false }), accountError: true }, { ...setup({ needsTopUp: false }), account: { ...setup({ needsTopUp: false }).account, stale: true } }, setup({ needsTopUp: false, address: '0x' + 'cd'.repeat(20) })]) {
        expect(mod.describeBrowsingCredit(withBalance(0, 1000, legacy), state).status).not.toMatch(/reads full|nothing to top up/);
      }
    });
  });

  test('no top-up where the node cannot buy or manages its own deposit', () => {
    expect(
      mod.describeBrowsingCredit(withBalance(0), { ...setup({ needsTopUp: true }), canBuy: false })
        .showTopUp
    ).toBe(false);
    expect(
      mod.describeBrowsingCredit(withBalance(0), setup({ needsTopUp: true, managed: false }))
        .showTopUp
    ).toBe(false);
    expect(mod.describeBrowsingCredit(credit(), { canBuy: true, account: { chequebook: null } }).showTopUp).toBe(false);
  });

  test('no chequebook yet', () => {
    const view = mod.describeBrowsingCredit(credit({ chequebook: null, spend: null }), setup());
    expect(view.status).toBe('Your node reports no chequebook yet, so downloads use the free tier and may be slow. Buying storage normally sets one up.');
    expect(view.tier.value).toBe('free');
    expect(view.spend).toBe('');
    // A node Freedom doesn't buy through: no purchase promised (round 27).
    expect(mod.describeBrowsingCredit(credit({ chequebook: null, support: 'unmanaged' }), setup()).status).not.toMatch(/purchase/);
    // An address the node gave in no readable form: unknown, never none.
    const unread = mod.describeBrowsingCredit(credit({ chequebook: { unknown: true } }), setup());
    expect(unread).toMatchObject({ tier: null, status: "Freedom couldn't read the node's chequebook just now." });
  });

  // Codex round 28: existence from the one chequebook state, a fresh
  // account read beside it winning a disagreement; a balance unread or old
  // decides nothing.
  test('a book the fresh account shows beside an old "none" is read, never "no chequebook yet"; an unread or old balance decides no tier', () => {
    const fresh = { ...setup(), account: { ...setup().account, chequebookState: 'present', stale: false } };
    const oldNone = mod.describeBrowsingCredit(credit({ chequebook: null }), fresh);
    expect(oldNone.status).toBe("Freedom couldn't read the credit just now.");
    expect(oldNone.status).not.toMatch(/no chequebook/);
    // The account's own read failed: the credit's reading stands.
    expect(mod.describeBrowsingCredit(credit({ chequebook: null }), { ...fresh, accountError: true }).status).toMatch(/^Your node reports no chequebook yet/);
    // Zero, then present while its balance fails.
    const unread = mod.describeBrowsingCredit(credit({ chequebook: { address: '0x' + 'ab'.repeat(20), unreadBalance: true, readAt: 1 } }), setup());
    expect(unread.status).toBe("Freedom couldn't read the credit just now.");
    expect(unread.level).toBe('none');
    // A balance kept after a read failed is old: a zero there settles no tier.
    const kept = withBalance(0);
    kept.chequebook = { ...kept.chequebook, stale: true };
    expect(mod.describeBrowsingCredit(kept, setup()).tier.value).toBe('paying');
    expect(mod.describeBrowsingCredit(withBalance(0), setup()).tier.value).toBe('free');
  });

  // Codex round 27: one tier, its badge and its words from the same facts.
  test('a switch that reads off beside a node reporting it pays is no tier; a switch on, not paying yet, is the free tier with no "go back"', () => {
    const inconsistent = mod.describeBrowsingCredit(withBalance(300, 1000, { swapEnable: false, paying: true }), setup());
    expect(inconsistent.tier).toBeNull();
    expect(inconsistent.status).toBe("Freedom can't tell whether this node pays peers: its switch reads off while the node reports paying.");
    const notYet = mod.describeBrowsingCredit(withBalance(300, 1000, { paying: false }), setup());
    expect([notYet.tier.value, notYet.status]).toEqual(['free', 'The node is not paying peers yet, so downloads use the free tier and may be slow.']);
    expect(notYet.status).not.toMatch(/go back/);
    const low = mod.describeBrowsingCredit(withBalance(300), setup());
    expect([low.tier.value, low.status]).toEqual(['paying', 'The credit is low. When it runs out, downloads and uploads go back to the free tier.']);
    // The tier decided once is the one exported.
    expect(mod.creditTier(credit({ swapEnable: false, paying: true }), { level: 'ok', balanceCurrent: true })).toEqual({ value: 'unknown', reason: 'inconsistent' });
    expect(mod.creditTier(credit({ paying: true }), { level: 'empty', balanceCurrent: false })).toEqual({ value: 'paying', reason: 'paying' });
    expect(mod.creditTier(credit({ paying: true }), { level: 'empty', balanceCurrent: true })).toEqual({ value: 'free', reason: 'empty' });
  });

  test('chequebook not read yet', () => {
    const view = mod.describeBrowsingCredit(credit({ chequebook: undefined }), setup());
    expect(view).toMatchObject({ tier: null, available: '--', status: 'Reading the chequebook…' });
  });

  test('an upper-bound balance says so', () => {
    const c = credit();
    c.chequebook = { ...c.chequebook, availableExact: false };
    expect(mod.describeBrowsingCredit(c, setup()).detail).toMatch(/upper bound/);
  });

  test('top-up amounts: presets, and a typed amount within the node’s range', () => {
    expect(mod.DEPOSIT_PRESETS.map((p) => p.xbzz)).toEqual(['0.05', '0.1', '0.5']);
    for (const preset of mod.DEPOSIT_PRESETS) {
      expect(mod.parseXbzzAmount(preset.xbzz).plur).toBeDefined();
    }
    expect(mod.parseXbzzAmount('0.1')).toEqual({ plur: '1000000000000000' });
    expect(mod.parseXbzzAmount(' 0,25 ')).toEqual({ plur: '2500000000000000' });
    expect(mod.parseXbzzAmount('.5')).toEqual({ plur: '5000000000000000' });
    expect(mod.parseXbzzAmount('2')).toEqual({ plur: '20000000000000000' });
    expect(mod.parseXbzzAmount('0.001')).toEqual({ plur: '10000000000000' });
    expect(mod.parseXbzzAmount('10')).toEqual({ plur: '100000000000000000' });
    expect(mod.parseXbzzAmount('0.0009').error).toMatch(/between 0\.001 and 10/);
    expect(mod.parseXbzzAmount('10.0000000000000001').error).toMatch(/between/);
    for (const bad of ['', 'abc', '1e3', '-1', '0.1.2', '.', '0.12345678901234567']) {
      expect(mod.parseXbzzAmount(bad).error).toBeTruthy();
    }
    expect(mod.formatXbzz('1000000000000000')).toBe('0.1');
    expect(mod.formatXbzz('20000000000000000')).toBe('2');
    expect(mod.formatXbzz('nope')).toBeNull();
  });

  test('thresholds', () => {
    expect(mod.EMPTY_BELOW_PLUR).toBe(9_000_000_000n);
    expect(mod.LOW_BELOW_PLUR).toBe(5n * 10n ** 12n);
  });
});
