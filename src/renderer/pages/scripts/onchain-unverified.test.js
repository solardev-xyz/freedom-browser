/**
 * The unverified onchain-app interstitial's words for how many public RPC
 * endpoints agreed.
 *
 * The markup says one endpoint answered. A quorum round that missed hands
 * Direct its lowest-index member's answer with the round's evidence
 * (freedom-core design 0005, "Quorum" and "Direct"), so two or more can agree
 * on a document the core still calls `untrusted`; then main adds `agreed`,
 * and `required` when the trust names M (onchain-app-protocol.js,
 * `buildOnchainInterstitialUrl`).
 */

const fs = require('node:fs');
const path = require('node:path');
const { runPageScript } = require('../../../../test/helpers/page-script-harness');

const IDS = {
  'heading-el': 'span',
  'summary-el': 'p',
  'network-el': 'span',
  'contract-el': 'span',
  'source-el': 'span',
  'hash-el': 'span',
  'dissented-el': 'span',
  'continue-btn': 'button',
  'retry-btn': 'button',
  'back-btn': 'button',
  'settings-btn': 'button',
  'learn-more-el': 'p',
};

// The words the page's markup gives the elements its script may rewrite,
// read from the markup itself: the fake document parses no HTML, so the run
// seeds them, and a script that keeps them leaves exactly these.
const HTML = fs.readFileSync(path.join(__dirname, '..', 'onchain-unverified.html'), 'utf8');
const markupWords = (pattern) => {
  const match = HTML.match(pattern);
  if (!match) throw new Error(`onchain-unverified.html has no ${pattern}`);
  return match[1].replace(/\s+/g, ' ').trim();
};
const MARKUP = {
  title: markupWords(/<title>([^<]*)<\/title>/),
  heading: markupWords(/<span id="heading-el">([^<]*)<\/span>/),
  summary: markupWords(/<p id="summary-el">([^<]*)<\/p>/),
};

const TARGET = 'web3://0x00000095643cffa7d9fae407a84dfcb6406456c6.eip155-1/';
const BASE =
  `?target=${encodeURIComponent(TARGET)}&network=Ethereum&chain=1` +
  '&contract=0x00000095643CFfA7D9fae407a84dfCB6406456c6' +
  `&hash=0x${'ab'.repeat(32)}&source=a.example&token=${'t'.repeat(43)}`;

const run = (search) =>
  runPageScript('onchain-unverified', {
    ids: IDS,
    text: { 'heading-el': MARKUP.heading, 'summary-el': MARKUP.summary },
    title: MARKUP.title,
    freedomAPI: {},
    windowExtras: {
      location: { href: `file:///pages/onchain-unverified.html${search}`, search },
    },
  });

const words = (page) => ({
  title: page.document.title,
  heading: page.elements['heading-el'].textContent,
  summary: page.elements['summary-el'].textContent,
});

// Digits too many for a count: 400 of them are Infinity as a Number, 20 are
// finite but past Number.MAX_SAFE_INTEGER.
const OVERFLOW = '9'.repeat(400);
const UNSAFE = '9'.repeat(20);

test("the markup's own words are for one endpoint", () => {
  expect(MARKUP).toEqual({
    title: 'Onchain app not independently verified',
    heading: 'Onchain app not independently verified',
    summary:
      "Freedom fetched this app's code through one public RPC endpoint, but could not verify the answer against chain consensus or matching independent sources. The app has not run yet.",
  });
});

test.each([
  ['no count', ''],
  ['one agreed', '&agreed=1&required=3'],
  ['a count that is not a number', '&agreed=two&required=3'],
  ['a negative count', '&agreed=-2&required=3'],
  ['a fractional count', '&agreed=2.5&required=3'],
  ['an empty count', '&agreed=&required=3'],
  ['a hexadecimal count', '&agreed=0x10&required=3'],
  ['a count with an exponent', '&agreed=1e1&required=3'],
  ['a count with spaces', '&agreed=%202%20&required=3'],
  ['a count too long to be a number', `&agreed=${OVERFLOW}&required=3`],
  ['a count past the safe integers', `&agreed=${UNSAFE}&required=3`],
])("%s: the page keeps the markup's title, heading and summary", async (_label, counts) => {
  const page = await run(`${BASE}${counts}`);
  expect(page.elements['source-el'].textContent).toBe('a.example');
  expect(words(page)).toEqual(MARKUP);
  // Still the unverified page: continue once, no retry.
  expect(page.elements['continue-btn'].onclick).toEqual(expect.any(Function));
  expect(page.document.body.classList.contains('conflict')).toBe(false);
});

test.each([
  [
    'two agreed of the three required',
    '&agreed=2&required=3',
    "2 public RPC endpoints agreed on this app's code, fewer than the 3 required to verify it. The code may be correct, but 2 endpoints acting together could have chosen it. The app has not run yet.",
  ],
  [
    'two agreed, with no required count',
    '&agreed=2',
    "2 public RPC endpoints agreed on this app's code, fewer than required to verify it. The code may be correct, but 2 endpoints acting together could have chosen it. The app has not run yet.",
  ],
  [
    'three agreed, with a required count no higher',
    '&agreed=3&required=3',
    "3 public RPC endpoints agreed on this app's code, fewer than required to verify it. The code may be correct, but 3 endpoints acting together could have chosen it. The app has not run yet.",
  ],
  [
    'two agreed, with a required count too long to be a number',
    `&agreed=2&required=${OVERFLOW}`,
    "2 public RPC endpoints agreed on this app's code, fewer than required to verify it. The code may be correct, but 2 endpoints acting together could have chosen it. The app has not run yet.",
  ],
])('%s: the page counts them', async (_label, counts, summary) => {
  const page = await run(`${BASE}${counts}`);
  expect(words(page)).toEqual({ title: MARKUP.title, heading: MARKUP.heading, summary });
  expect(page.elements['continue-btn'].onclick).toEqual(expect.any(Function));
});

test('a conflict keeps its own words, whatever counts it is given', async () => {
  const page = await run(
    `?target=${encodeURIComponent(TARGET)}&network=Ethereum&chain=1&conflict=1&dissented=b.example&agreed=2&required=3`
  );
  expect(words(page)).toEqual({
    title: 'RPC servers disagreed about this app',
    heading: 'RPC servers disagreed about this app',
    summary:
      'Public RPC endpoints returned different app code. Freedom blocked the load; no app code has run.',
  });
  expect(page.document.body.classList.contains('conflict')).toBe(true);
  expect(page.elements['dissented-el'].textContent).toBe('b.example');
});
