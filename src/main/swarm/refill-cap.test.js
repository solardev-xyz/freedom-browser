// The standing cap on Ant's own chequebook refills (refill-cap.js): set or
// raised only through the approvals panel; lowered or removed without it.

const { setRefillCap, readRefillCap, CAP_CHOICES, WEEK_SECONDS } = require('./refill-cap');

function store(initial = {}) {
  let settings = { antRefillCap: null, ...initial };
  return {
    loadSettings: () => settings,
    saveSettings: (patch) => {
      settings = { ...settings, ...patch };
    },
    read: () => settings.antRefillCap,
  };
}

test('no cap by default; a malformed one reads as none', () => {
  expect(readRefillCap({ loadSettings: () => ({ antRefillCap: null }) })).toBeNull();
  for (const bad of [{ capPlur: '0', windowSeconds: WEEK_SECONDS }, { capPlur: '5', windowSeconds: 60 }, { capPlur: 5, windowSeconds: WEEK_SECONDS }, 'all']) {
    expect(readRefillCap({ loadSettings: () => ({ antRefillCap: bad }) })).toBeNull();
  }
});

test('setting or raising it asks the panel and saves only on its approval; lowering or removing asks nothing', async () => {
  const s = store();
  const confirm = jest.fn(async () => ({ approved: false, code: 'USER_REJECTED' }));
  const sender = { id: 501 };
  expect(await setRefillCap({ sender, capPlur: CAP_CHOICES[1] }, { ...s, confirm })).toEqual({ ok: false, error: null });
  expect(s.read()).toBeNull();
  expect(confirm).toHaveBeenCalledWith({ sender, signal: null, action: 'refill-cap', capPlur: CAP_CHOICES[1], windowSeconds: WEEK_SECONDS, wallet: null });

  confirm.mockResolvedValue({ approved: true });
  expect(await setRefillCap({ sender, capPlur: CAP_CHOICES[1] }, { ...s, confirm })).toMatchObject({ ok: true });
  expect(s.read()).toEqual({ capPlur: CAP_CHOICES[1], windowSeconds: WEEK_SECONDS });

  confirm.mockClear();
  expect(await setRefillCap({ sender, capPlur: CAP_CHOICES[0] }, { ...s, confirm })).toMatchObject({ ok: true });
  expect(await setRefillCap({ sender, capPlur: null }, { ...s, confirm })).toEqual({ ok: true, cap: null });
  expect(confirm).not.toHaveBeenCalled();
  expect(s.read()).toBeNull();

  // Only the limits offered.
  expect(await setRefillCap({ sender, capPlur: '99999999999999999999' }, { ...s, confirm })).toMatchObject({ ok: false });
  expect(confirm).not.toHaveBeenCalled();
});

describe('a save that fails (Codex on #1565)', () => {
  test('keeps the limit in force and says so, for a removal and for a new limit', async () => {
    const { setRefillCap } = require('./refill-cap');
    const settings = { antRefillCap: { capPlur: '100000000000000', windowSeconds: 604800 } };
    const deps = {
      loadSettings: () => settings,
      saveSettings: () => false,
      confirm: async () => ({ approved: true }),
    };
    const off = await setRefillCap({ sender: null, capPlur: null }, deps);
    expect(off).toMatchObject({ ok: false, error: expect.stringContaining('still in force'), cap: { capPlur: 100000000000000n } });
    expect(settings.antRefillCap.capPlur).toBe('100000000000000');
    const raised = await setRefillCap({ sender: null, capPlur: '1000000000000000' }, deps);
    expect(raised).toMatchObject({ ok: false, cap: { capPlur: 100000000000000n } });
  });
});
