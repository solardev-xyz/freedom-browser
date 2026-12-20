const fs = require('fs');
const path = require('path');
const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

// Where the real document puts the Ledger line: inside the job's view
// (`#phone-panel`) or beside it. The fixture nests it the same way, so a
// line the job's view would hide shows hidden here too.
const PHONE_HTML = fs.readFileSync(path.join(__dirname, 'phone.html'), 'utf8');
const LEDGER_LINE_IN_JOB_VIEW = (() => {
  const open = PHONE_HTML.indexOf('<main id="phone-panel"');
  const close = PHONE_HTML.indexOf('</main>', open);
  const line = PHONE_HTML.indexOf('id="phone-ledger-send"');
  return open >= 0 && line > open && line < close;
})();

/** Shown: neither it nor any element around it is hidden. */
const shownOnScreen = (element) => {
  for (let node = element; node; node = node.parentNode) if (node.hidden) return false;
  return true;
};

// The phone panel's view (freedom-core design 0012, "The phone panel
// (PHN-3)") shows the one job main says (`phone:show`), with the code main
// drew (`phone:qr`). A payment the phone holds can't be asked for again with a
// new code (design 0005, "Retrying an intent"), nor recalled from here.

const IDS = [
  'phone-panel',
  'phone-request-label',
  'phone-qr-image',
  'phone-status-text',
  'phone-new-code',
  'phone-cancel',
  'phone-ledger-send',
  'phone-ledger-send-text',
  'phone-ledger-send-cancel',
];

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function load({ qr } = {}) {
  jest.resetModules();
  const elements = Object.fromEntries(
    IDS.map((id) => [
      id,
      createElement(id === 'phone-qr-image' ? 'img' : 'div', {
        textContent: id === 'phone-cancel' ? 'Cancel' : '',
      }),
    ])
  );
  elements['phone-panel'].hidden = true;
  elements['phone-ledger-send'].hidden = true;
  elements['phone-ledger-send'].appendChild(elements['phone-ledger-send-text']);
  elements['phone-ledger-send'].appendChild(elements['phone-ledger-send-cancel']);
  if (LEDGER_LINE_IN_JOB_VIEW) elements['phone-panel'].appendChild(elements['phone-ledger-send']);
  const doc = createDocument({ elementsById: elements });
  let emit;
  const broker = {
    onJobEvent: jest.fn((listener) => {
      emit = listener;
    }),
    retryJob: jest.fn(() => true),
    cancelJob: jest.fn(),
  };
  let show;
  let ledgerSend = () => {};
  const host = {
    onShow: jest.fn((listener) => {
      show = listener;
    }),
    onLedgerSend: jest.fn((listener) => {
      ledgerSend = listener;
    }),
    ledgerCancel: jest.fn(async () => ({ ok: true })),
    qr: jest.fn(
      qr ||
        (async (jobId, uri) => ({ dataUrl: `data:image/png;base64,${jobId}`, bridgeUrl: `https://bridge.example/#${uri}` }))
    ),
  };
  const { initPhoneView } = await import('./phone-view.js');
  const view = initPhoneView({ broker, host, doc });
  const job = (jobId, method, context = 'dapp', kind = 'signing') => {
    emit({ jobId, kind, phase: 'job', method, context });
  };
  const qrFor = (jobId, method, attempt = 1) =>
    emit({ jobId, kind: 'signing', phase: 'qr', method, uri: `openlv://${jobId}@${attempt}`, attempt });
  return {
    elements,
    broker,
    host,
    view,
    job,
    qrFor,
    emit: (event) => emit({ kind: 'signing', ...event }),
    show: (jobId) => show({ jobId, theme: 'system' }),
    ledgerSend: (summary) => ledgerSend({ summary }),
  };
}

const hidden = (element) => element.classList.contains('hidden');

describe('the phone panel view', () => {
  test('shows only the job main says, with the code main drew from its URI', async () => {
    const { elements, host, job, qrFor, show } = await load();
    job('job-a', 'personal_sign');
    job('job-b', 'eth_signTypedData_v4');
    qrFor('job-a', 'personal_sign');
    qrFor('job-b', 'eth_signTypedData_v4');
    await flush();
    // Main draws each job's code from the session URI the panel made.
    expect(host.qr).toHaveBeenCalledWith('job-a', 'openlv://job-a@1');
    expect(host.qr).toHaveBeenCalledWith('job-b', 'openlv://job-b@1');
    // Nothing shows before main says which job.
    expect(elements['phone-panel'].hidden).toBe(true);

    show('job-a');
    expect(elements['phone-panel'].hidden).toBe(false);
    expect(elements['phone-request-label'].textContent).toBe('A site asks you to sign a message.');
    expect(elements['phone-qr-image'].src).toBe('data:image/png;base64,job-a');
    expect(elements['phone-panel'].dataset.bridgeUrl).toBe('https://bridge.example/#openlv://job-a@1');

    show('job-b');
    expect(elements['phone-request-label'].textContent).toBe('A site asks you to sign structured data.');
    expect(elements['phone-qr-image'].src).toBe('data:image/png;base64,job-b');
  });

  test('with no job named by main, nothing shows, however many the panel holds', async () => {
    const { elements, job, qrFor, show } = await load();
    job('job-a', 'personal_sign');
    job('job-b', 'personal_sign');
    qrFor('job-a', 'personal_sign');
    qrFor('job-b', 'personal_sign');
    await flush();
    show('job-a');
    expect(elements['phone-panel'].hidden).toBe(false);
    // Main names none (its last job ended, or a higher tier's ended): the
    // view never picks one of its own.
    show(null);
    expect(elements['phone-panel'].hidden).toBe(true);
    expect(elements['phone-qr-image'].src).toBe('');
    expect(elements['phone-panel'].dataset.bridgeUrl).toBeUndefined();
  });

  test("another job's events leave the shown job alone", async () => {
    const { elements, emit, job, qrFor, show } = await load();
    job('job-a', 'eth_sendTransaction');
    job('job-b', 'eth_sendTransaction');
    qrFor('job-a', 'eth_sendTransaction');
    await flush();
    show('job-a');
    emit({ jobId: 'job-b', phase: 'awaiting-approval', method: 'eth_sendTransaction' });
    expect(hidden(elements['phone-new-code'])).toBe(false);
    expect(elements['phone-cancel'].textContent).toBe('Cancel');
  });

  test('a payment on the phone loses its new code, and Cancel becomes Stop waiting', async () => {
    const { elements, broker, emit, job, qrFor, show } = await load();
    job('job-pay', 'eth_sendTransaction');
    qrFor('job-pay', 'eth_sendTransaction');
    await flush();
    show('job-pay');
    expect(hidden(elements['phone-new-code'])).toBe(false);

    emit({ jobId: 'job-pay', phase: 'awaiting-approval', method: 'eth_sendTransaction' });
    expect(hidden(elements['phone-new-code'])).toBe(true);
    expect(elements['phone-cancel'].textContent).toBe('Stop waiting');
    expect(elements['phone-status-text'].textContent).toBe('Connected — confirm on your phone…');

    elements['phone-cancel'].dispatch('click');
    expect(broker.cancelJob).toHaveBeenCalledWith('job-pay');
  });

  test('a signature on the phone keeps its new code, and a new code keeps the job shown', async () => {
    const { elements, broker, emit, job, qrFor, show } = await load();
    job('job-sign', 'personal_sign');
    qrFor('job-sign', 'personal_sign');
    await flush();
    show('job-sign');
    emit({ jobId: 'job-sign', phase: 'awaiting-approval', method: 'personal_sign' });
    expect(hidden(elements['phone-new-code'])).toBe(false);

    elements['phone-new-code'].dispatch('click');
    expect(broker.retryJob).toHaveBeenCalledWith('job-sign');
    expect(elements['phone-status-text'].textContent).toBe('Preparing a new code…');
    expect(elements['phone-qr-image'].src).toBe('');
    // The new attempt's code, drawn by main, shows for the same job.
    qrFor('job-sign', 'personal_sign', 2);
    await flush();
    expect(elements['phone-qr-image'].src).toBe('data:image/png;base64,job-sign');
    expect(elements['phone-panel'].dataset.bridgeUrl).toBe('https://bridge.example/#openlv://job-sign@2');
  });

  test("an earlier attempt's code drawn late never covers the current one", async () => {
    let release;
    const late = new Promise((resolve) => {
      release = resolve;
    });
    const { elements, job, qrFor, show } = await load({
      qr: async (jobId, uri) =>
        uri.endsWith('@1') ? late : { dataUrl: 'data:image/png;base64,second', bridgeUrl: `https://bridge.example/#${uri}` },
    });
    job('job-a', 'personal_sign');
    show('job-a');
    qrFor('job-a', 'personal_sign', 1);
    qrFor('job-a', 'personal_sign', 2);
    await flush();
    release({ dataUrl: 'data:image/png;base64,first', bridgeUrl: 'https://bridge.example/#openlv://job-a@1' });
    await flush();
    expect(elements['phone-qr-image'].src).toBe('data:image/png;base64,second');
  });

  test('a code main refuses to draw shows no image, and says so', async () => {
    const { elements, job, qrFor, show } = await load({ qr: async () => ({ error: 'not-open' }) });
    job('job-a', 'personal_sign');
    show('job-a');
    qrFor('job-a', 'personal_sign');
    await flush();
    expect(elements['phone-qr-image'].src).toBe('');
    expect(elements['phone-panel'].dataset.bridgeUrl).toBeUndefined();
    expect(elements['phone-status-text'].textContent).toBe('The code could not be drawn. Generate a new code.');
  });

  test('the shown job ending clears the panel until main shows the next', async () => {
    const { elements, emit, job, qrFor, show } = await load();
    job('job-a', 'personal_sign');
    qrFor('job-a', 'personal_sign');
    await flush();
    show('job-a');
    emit({ jobId: 'job-a', phase: 'done', method: 'personal_sign' });
    expect(elements['phone-panel'].hidden).toBe(true);
    expect(elements['phone-panel'].dataset.bridgeUrl).toBeUndefined();
  });

  test.each([
    ['connect', 'eth_requestAccounts', "Scan this code with your phone's camera or wallet app to connect it."],
    ['account-check', 'personal_sign', 'Sign on your phone to show this account is yours.'],
    ['safe', 'eth_signTypedData_v4', 'Sign on your phone to approve your multi-owner transaction.'],
    ['safe-message', 'eth_signTypedData_v4', 'Sign on your phone to approve this request with your multi-owner account.'],
    ['dapp', 'eth_sendTransaction', 'Approve and send the transaction from your phone.'],
  ])('a %s job is worded by its fixed label', async (context, method, text) => {
    const { elements, job, show } = await load();
    job('job-x', method, context, context === 'connect' ? 'connect' : 'signing');
    show('job-x');
    expect(elements['phone-request-label'].textContent).toContain(text);
  });

  test("a wallet send's Ledger line stays, and its Cancel works, after the phone's job is done and its view goes", async () => {
    const { elements, emit, job, qrFor, show, ledgerSend, host, broker } = await load();
    job('job-a', 'eth_sendTransaction');
    qrFor('job-a', 'eth_sendTransaction');
    await flush();
    show('job-a');
    ledgerSend('Send 0.01 xDAI');
    expect(shownOnScreen(elements['phone-ledger-send-cancel'])).toBe(true);
    expect(elements['phone-ledger-send-text'].textContent).toBe('Your Ledger is waiting for: Send 0.01 xDAI');
    // The phone sent the transaction: its job is done here while main still
    // waits for the core's answer (`phone.result`) and keeps the panel up.
    emit({ jobId: 'job-a', phase: 'done', method: 'eth_sendTransaction' });
    expect(elements['phone-panel'].hidden).toBe(true);
    // Still on screen, as the real document nests it: a Cancel to press.
    expect(shownOnScreen(elements['phone-ledger-send-cancel'])).toBe(true);
    elements['phone-ledger-send-cancel'].dispatch('click');
    await flush();
    expect(host.ledgerCancel).toHaveBeenCalledTimes(1);
    // The wallet send's Cancel is its own: the phone's job is untouched.
    expect(broker.cancelJob).not.toHaveBeenCalled();
    ledgerSend(null);
    expect(shownOnScreen(elements['phone-ledger-send-cancel'])).toBe(false);
    expect(elements['phone-ledger-send-text'].textContent).toBe('');
  });

  test('the code fits the height the Ledger line leaves, never below a size a phone scans', async () => {
    const { codeSize } = await import('./phone-view.js');
    expect(codeSize(600, 0)).toBe(200);
    // Codex's case: a 275 px panel, the line about 79 px tall.
    expect(codeSize(275, 79)).toBe(275 - 79 - 16 - 16);
    expect(codeSize(275, 79) + 16 + 79).toBeLessThanOrEqual(275);
    expect(codeSize(150, 79)).toBe(120);
  });
});
