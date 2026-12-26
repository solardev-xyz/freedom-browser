/**
 * The Safe review's "Paid by" line (wallet-utils.js renderSafeFeePayer):
 * the executor's name, looked up after the line is drawn, goes only on the
 * review that asked for it. A newer Send, or another screen, has its own
 * line (Codex round 17 on #1571).
 */

jest.mock('./wallet-state.js', () => ({
  walletState: {
    activeWalletIndex: 0,
    derivedWallets: [
      { index: 4, name: 'Owner Phone' },
      { index: 5, name: 'Old Owner' },
    ],
  },
}));

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('the Safe fee payer line', () => {
  afterEach(() => {
    delete global.window;
  });

  test.each([
    [true, 'Paid by Owner Phone'],
    [false, 'Paid by an owner account'],
  ])('the looked-up name is written only while its review is current (%s)', async (current, text) => {
    let answer;
    global.window = { wallet: { getSafeStatus: jest.fn(() => new Promise((resolve) => (answer = resolve))) } };
    const { renderSafeFeePayer } = await import('./wallet-utils.js');
    const el = { textContent: '' };
    let isCurrent = true;
    renderSafeFeePayer(el, 100 + Number(current), () => isCurrent);
    expect(el.textContent).toBe('Paid by an owner account');
    isCurrent = current;
    answer({ success: true, status: { executorIndex: 4 } });
    await flush();
    expect(el.textContent).toBe(text);
  });

  // Codex round 18 on #1571: the shared cache was filled before the
  // predicate, so a stale answer stood in for the current one on every
  // later line.
  test("a lookup no longer wanted doesn't fill the executor cache: a later line shows the current answer", async () => {
    const answers = [];
    global.window = { wallet: { getSafeStatus: jest.fn(() => new Promise((resolve) => answers.push(resolve))) } };
    const { renderSafeFeePayer } = await import('./wallet-utils.js');
    const stale = { textContent: '' };
    const current = { textContent: '' };
    let staleWanted = true;
    renderSafeFeePayer(stale, 300, () => staleWanted);
    staleWanted = false;
    renderSafeFeePayer(current, 300, () => true);
    answers[1]({ success: true, status: { executorIndex: 4 } });
    await flush();
    answers[0]({ success: true, status: { executorIndex: 5 } });
    await flush();
    expect(stale.textContent).toBe('Paid by an owner account');
    expect(current.textContent).toBe('Paid by Owner Phone');
    const later = { textContent: '' };
    renderSafeFeePayer(later, 300, () => true);
    await flush();
    expect(window.wallet.getSafeStatus).toHaveBeenCalledTimes(2);
    expect(later.textContent).toBe('Paid by Owner Phone');
  });
});
