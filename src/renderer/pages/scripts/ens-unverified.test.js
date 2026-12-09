/**
 * The unverified-name interstitial's words for how many RPCs agreed.
 *
 * The markup says one RPC server answered. An `unverified` answer can also be
 * two or more RPCs agreeing below the quorum's M (freedom-core design 0004,
 * deviations `reduced-quorum-wave` and, since cored 0.42.0,
 * `cross-wave-agreement`), and then the shell adds `agreed`, and `required`
 * when the trust names M (navigation.js, `buildNameUnverifiedPageUrl`).
 */

const fs = require('node:fs');
const path = require('node:path');
const { runPageScript } = require('../../../../test/helpers/page-script-harness');

const IDS = {
  'name-el': 'div',
  'uri-el': 'div',
  'heading-el': 'span',
  'summary-el': 'p',
  'continue-btn': 'button',
  'back-btn': 'button',
  'settings-btn': 'button',
};

// The words the page's markup gives the elements its script may rewrite,
// read from the markup itself: the fake document parses no HTML, so the run
// seeds them, and a script that keeps them leaves exactly these.
const HTML = fs.readFileSync(path.join(__dirname, '..', 'ens-unverified.html'), 'utf8');
const markupWords = (pattern) => {
  const match = HTML.match(pattern);
  if (!match) throw new Error(`ens-unverified.html has no ${pattern}`);
  return match[1].replace(/\s+/g, ' ').trim();
};
const MARKUP = {
  title: markupWords(/<title>([^<]*)<\/title>/),
  heading: markupWords(/<span id="heading-el">([^<]*)<\/span>/),
  summary: markupWords(/<p id="summary-el">([^<]*)<\/p>/),
};

const run = (search) =>
  runPageScript('ens-unverified', {
    ids: IDS,
    text: { 'heading-el': MARKUP.heading, 'summary-el': MARKUP.summary },
    title: MARKUP.title,
    freedomAPI: {},
    windowExtras: {
      location: { href: `file:///pages/ens-unverified.html${search}`, search },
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

test("the markup's own words are for one RPC", () => {
  expect(MARKUP).toEqual({
    title: 'Name resolution not cross-checked',
    heading: 'Resolution not cross-checked',
    summary:
      "Only one RPC server answered this name resolution, so the browser couldn't cross-check the answer against independent sources. The destination may be correct, but a single malicious server could have chosen it — we can't tell.",
  });
});

test.each([
  ['no count', '?name=lonely.eth&uri=ipfs%3A%2F%2FQmFake'],
  ['one agreed', '?name=lonely.eth&uri=ipfs%3A%2F%2FQmFake&agreed=1&required=2'],
  ['a count that is not a number', '?name=lonely.eth&agreed=two&required=3'],
  ['a negative count', '?name=lonely.eth&agreed=-2&required=3'],
  ['a fractional count', '?name=lonely.eth&agreed=2.5&required=3'],
  ['an empty count', '?name=lonely.eth&agreed=&required=3'],
  ['a hexadecimal count', '?name=lonely.eth&agreed=0x10&required=3'],
  ['a count with an exponent', '?name=lonely.eth&agreed=1e1&required=3'],
  ['a count with spaces', '?name=lonely.eth&agreed=%202%20&required=3'],
  ['a count too long to be a number', `?name=lonely.eth&agreed=${OVERFLOW}&required=3`],
  ['a count past the safe integers', `?name=lonely.eth&agreed=${UNSAFE}&required=3`],
])("%s: the page keeps the markup's title, heading and summary", async (_label, search) => {
  const page = await run(search);
  expect(page.elements['name-el'].textContent).toBe('lonely.eth');
  expect(words(page)).toEqual(MARKUP);
});

test.each([
  [
    'two agreed of the three required',
    '?name=few.eth&uri=ipfs%3A%2F%2FQmFew&agreed=2&required=3',
    "2 RPC servers agreed on this name resolution, fewer than the 3 required to verify it. The destination may be correct, but 2 servers acting together could have chosen it — we can't tell.",
  ],
  [
    'two agreed, with no required count',
    '?name=few.eth&uri=ipfs%3A%2F%2FQmFew&agreed=2',
    "2 RPC servers agreed on this name resolution, fewer than required to verify it. The destination may be correct, but 2 servers acting together could have chosen it — we can't tell.",
  ],
  [
    'three agreed, with a required count no higher',
    '?name=few.eth&agreed=3&required=3',
    "3 RPC servers agreed on this name resolution, fewer than required to verify it. The destination may be correct, but 3 servers acting together could have chosen it — we can't tell.",
  ],
  [
    'two agreed, with a required count too long to be a number',
    `?name=few.eth&agreed=2&required=${OVERFLOW}`,
    "2 RPC servers agreed on this name resolution, fewer than required to verify it. The destination may be correct, but 2 servers acting together could have chosen it — we can't tell.",
  ],
])('%s: the page counts them', async (_label, search, summary) => {
  const page = await run(search);
  expect(page.elements['name-el'].textContent).toBe('few.eth');
  expect(words(page)).toEqual({
    title: 'Name resolution not verified',
    heading: 'Resolution not verified',
    summary,
  });
});
