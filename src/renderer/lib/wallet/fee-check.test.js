/**
 * The chrome's fee check at confirmation (freedom-core design 0005, A):
 * what it shows of main's verdict. A fee above the threshold is confirmed
 * twice in the approvals panel (design 0011, APS-4), never on these screens.
 */

const { createElement } = require('../../../../test/helpers/fake-dom');

const VERDICT = {
  maxCost: '1050000000000001',
  comparable: true,
  ratio: '1.2',
  above: false,
  oneEndpoint: false,
  basis: 'header',
  autoApprove: true,
};

let feeCheck;

beforeEach(async () => {
  global.window = {
    wallet: { feeCheck: jest.fn(async () => ({ success: true, feeCheck: VERDICT })) },
  };
  feeCheck = await import('./fee-check.js');
});

afterEach(() => {
  delete global.window;
});

function screen() {
  const elements = {
    maxEl: createElement('span'),
    noteEl: createElement('span'),
    warningEl: createElement('div'),
    warningTextEl: createElement('span'),
  };
  for (const element of Object.values(elements)) element.classList.add('hidden');
  return { elements, confirmation: new feeCheck.FeeConfirmation(elements) };
}

const shown = (element) => !element.classList.contains('hidden');

test('the most a payment can cost is rounded up at a gwei, never understated', () => {
  expect(feeCheck.formatMaxCost('1050000000000001')).toBe('0.001050001');
  expect(feeCheck.formatMaxCost('2000000000000000000')).toBe('2');
  expect(feeCheck.formatMaxCost('1')).toBe('0.000000001');
});

test('main is asked for the fields as they will be signed', async () => {
  const { confirmation } = screen();
  await confirmation.load(
    {
      chainId: 1,
      gasLimit: '21000',
      maxFeePerGas: '30',
      maxPriorityFeePerGas: '2',
      gasPrice: '9',
      to: '0x1',
    },
    'ETH'
  );
  expect(window.wallet.feeCheck).toHaveBeenLastCalledWith({
    chainId: 1,
    gasLimit: '21000',
    maxFeePerGas: '30',
    maxPriorityFeePerGas: '2',
  });
  await confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '9' }, 'ETH');
  expect(window.wallet.feeCheck).toHaveBeenLastCalledWith({
    chainId: 1,
    gasLimit: '21000',
    gasPrice: '9',
  });
});

test('a fee like today’s: the most it can cost, and how it compares', async () => {
  const { elements, confirmation } = screen();
  await confirmation.load({ chainId: 100, gasLimit: '21000', gasPrice: '50000000000' }, 'xDAI');
  expect(elements.maxEl.textContent).toBe('Up to 0.001050001 xDAI');
  expect(elements.noteEl.textContent).toBe("About 1.2× today's network fee");
  expect(shown(elements.maxEl) && shown(elements.noteEl)).toBe(true);
  expect(shown(elements.warningEl)).toBe(false);
  expect(confirmation.proceed()).toBe(true);
});

test("one endpoint's reference says so", async () => {
  window.wallet.feeCheck.mockResolvedValue({
    success: true,
    feeCheck: { ...VERDICT, ratio: '1', oneEndpoint: true, autoApprove: false },
  });
  const { elements, confirmation } = screen();
  await confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '1' });
  expect(elements.noteEl.textContent).toBe(
    "About 1× today's network fee, as one network source reports it"
  );
});

test("no reference: the most it can cost, and that it couldn't be compared", async () => {
  window.wallet.feeCheck.mockResolvedValue({
    success: true,
    feeCheck: { ...VERDICT, comparable: false, ratio: null, autoApprove: false },
  });
  const { elements, confirmation } = screen();
  await confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '1' });
  expect(elements.maxEl.textContent).toBe('Up to 0.001050001 ETH');
  expect(elements.noteEl.textContent).toBe("Couldn't compare this fee with today's network fee");
  expect(confirmation.proceed()).toBe(true);
});

test("no verdict at all (main unreachable): the most it can cost, and couldn't compare", async () => {
  window.wallet.feeCheck.mockRejectedValue(new Error('gone'));
  const { elements, confirmation } = screen();
  const verdict = await confirmation.load({
    chainId: 1,
    gasLimit: '21000',
    gasPrice: '1000000000',
  });
  expect(verdict).toMatchObject({ maxCost: '21000000000000', comparable: false, above: false });
  expect(elements.maxEl.textContent).toBe('Up to 0.000021 ETH');
  expect(elements.noteEl.textContent).toBe("Couldn't compare this fee with today's network fee");
  expect(shown(elements.warningEl)).toBe(false);
  // Main still judges the fee at the press.
  expect(confirmation.proceed()).toBe(true);
  // Fields it can't price show only that the fee couldn't be compared.
  window.wallet.feeCheck.mockResolvedValue({ success: false, error: 'no' });
  await confirmation.load({ chainId: 1 });
  expect(shown(elements.maxEl)).toBe(false);
  expect(elements.noteEl.textContent).toBe("Couldn't compare this fee with today's network fee");
});

// Review of #794, round 1: nothing is confirmed before the verdict is shown.
test('a pending or missing verdict never lets Confirm go on', async () => {
  let answer;
  window.wallet.feeCheck.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      })
  );
  const { elements, confirmation } = screen();
  // No check asked for yet.
  expect(confirmation.pending()).toBe(false);
  expect(confirmation.proceed()).toBe(false);
  const loading = confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '1' });
  expect(confirmation.pending()).toBe(true);
  expect(confirmation.proceed()).toBe(false);
  expect(Object.values(elements).filter(shown)).toEqual([]);
  answer({ success: true, feeCheck: VERDICT });
  await loading;
  expect(confirmation.pending()).toBe(false);
  expect(confirmation.proceed()).toBe(true);
  confirmation.reset();
  expect(confirmation.proceed()).toBe(false);
});

test('above the threshold: warned, and the approvals panel asks, not this screen (APS-4)', async () => {
  window.wallet.feeCheck.mockResolvedValue({
    success: true,
    feeCheck: { ...VERDICT, ratio: '20', above: true, autoApprove: false },
  });
  const { elements, confirmation } = screen();
  // Nothing goes on before a verdict shows.
  const loading = confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '1' });
  expect(confirmation.proceed()).toBe(false);
  await loading;
  expect(shown(elements.warningEl)).toBe(true);
  expect(elements.warningTextEl.textContent).toBe("This network fee is 20× today's network fee.");
  expect(shown(elements.noteEl)).toBe(false);
  // The first press goes on to main, which asks in the panel.
  expect(confirmation.proceed()).toBe(true);
  expect(elements.warningTextEl.textContent).toBe("This network fee is 20× today's network fee.");
});

test("main's ask-again at the press shows its verdict", async () => {
  const { elements, confirmation } = screen();
  await confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '1' });
  expect(confirmation.proceed()).toBe(true);
  expect(confirmation.askAgain(new Error('other'))).toBe(false);
  const asked = Object.assign(new Error('again'), {
    code: feeCheck.FEE_CHECK_ASK_AGAIN,
    feeCheck: { ...VERDICT, ratio: '4', above: true, autoApprove: false },
  });
  expect(confirmation.askAgain(asked)).toBe(true);
  expect(elements.warningTextEl.textContent).toBe("This network fee is 4× today's network fee.");
  expect(confirmation.proceed()).toBe(true);
});

test('an answer for an earlier transaction is dropped, and reset clears everything', async () => {
  let answer;
  window.wallet.feeCheck.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      })
  );
  const { elements, confirmation } = screen();
  const first = confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '1' });
  await confirmation.load({ chainId: 1, gasLimit: '21000', gasPrice: '2' });
  answer({ success: true, feeCheck: { ...VERDICT, ratio: '20', above: true } });
  await first;
  expect(shown(elements.warningEl)).toBe(false);
  confirmation.reset();
  expect(Object.values(elements).filter(shown)).toEqual([]);
});

test('a verdict in lines: the most it can cost, then how it compares', () => {
  expect(feeCheck.describeFeeCheck(VERDICT, 'xDAI')).toEqual([
    'Up to 0.001050001 xDAI',
    "About 1.2× today's network fee",
  ]);
  expect(feeCheck.describeFeeCheck({ ...VERDICT, comparable: false, ratio: null }, 'xDAI')).toEqual(
    ['Up to 0.001050001 xDAI', "Couldn't compare this fee with today's network fee"]
  );
  expect(feeCheck.describeFeeCheck({ ...VERDICT, ratio: '20', above: true }, 'xDAI')).toEqual([
    'Up to 0.001050001 xDAI',
    "This network fee is 20× today's network fee",
  ]);
  expect(feeCheck.describeFeeCheck(null)).toEqual([]);
});

// A Safe's execution or activation that main stopped for its fee: the user
// confirms exactly the transaction main offered, and main takes back that
// fee with the confirmation.
describe("confirming a Safe executor's fee the core stopped", () => {
  const TO = '0x41aD4887971f90BB3fE4d83eCa65177281283261';

  beforeEach(() => {
    window.wallet.confirmSigning = jest.fn(async () => ({ success: true, token: 'token-1' }));
  });

  // freedom-core design 0016, SAFE-3 (the plan's point 8): the identity
  // core's offer is the ask main holds; the press answers that ask's ID,
  // and main asks the fee in the approvals panel (twice above the
  // threshold) before it sends `fee_ack`. Nothing is minted for it.
  test("the core's offer is confirmed by its ask's ID: no executor-send token minted", async () => {
    const offer = { feeAskId: 'ask-1', safeIndex: 5, executorIndex: 0, chainId: 100, to: TO, value: '0' };
    await expect(feeCheck.confirmOfferedFee(offer, { ...VERDICT, above: true })).resolves.toEqual({ feeAskId: 'ask-1' });
    expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
  });

  test('an offer without an ask is refused, nothing minted: the executor-send token is the core\'s alone', async () => {
    const legacy = { executorIndex: 0, chainId: 100, to: TO, value: '0', data: '0x6a761202', gasLimit: '150000', gasPrice: '5' };
    await expect(feeCheck.confirmOfferedFee(legacy, VERDICT)).rejects.toThrow('This fee was not offered for confirmation');
    await expect(feeCheck.confirmOfferedFee({ ...legacy, feeAck: true }, VERDICT)).rejects.toThrow();
    expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
  });
});

// A site's "Always allow" sends only a fee the check lets through: the
// identity core asks about the rest (`fee_check`), and the note under the
// box says why it still asks.
describe('why "Always allow" still asks', () => {
  test('one network source, or no comparison: said; a fee the rule can send, or one above: not', () => {
    const { alwaysAllowWaits, FEE_CHECK } = feeCheck;
    expect(alwaysAllowWaits({ ...VERDICT, oneEndpoint: true, autoApprove: false })).toBe(
      FEE_CHECK.alwaysAllowOneSource
    );
    expect(
      alwaysAllowWaits({ ...VERDICT, comparable: false, ratio: null, basis: null, autoApprove: false })
    ).toBe(FEE_CHECK.alwaysAllowNotCompared);
    expect(alwaysAllowWaits(VERDICT)).toBeNull();
    expect(alwaysAllowWaits({ ...VERDICT, ratio: '20', above: true, autoApprove: false })).toBeNull();
    expect(
      alwaysAllowWaits({ ...VERDICT, ratio: '20', above: true, oneEndpoint: true, autoApprove: false })
    ).toBeNull();
    expect(alwaysAllowWaits(null)).toBeNull();
    expect(FEE_CHECK.alwaysAllowOneSource).toBe(
      "Always allow still asks you while only one network source reports today's network fee."
    );
  });
});
