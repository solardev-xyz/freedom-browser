/**
 * The Safe review's "Paid by" line (wallet-utils.js renderSafeFeePayer):
 * the executor's name, looked up after the line is drawn, goes only on the
 * review that asked for it. A newer Send, or another screen, has its own
 * line (Codex round 17 on #1571).
 */

jest.mock('./wallet-state.js', () => ({
  walletState: { activeWalletIndex: 0, derivedWallets: [{ index: 4, name: 'Owner Phone' }] },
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
});
