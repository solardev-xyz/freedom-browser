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

const run = (search) =>
  runPageScript('ens-unverified', {
    ids: IDS,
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

test("the markup's own words are for one RPC, on the elements the script rewrites", () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'ens-unverified.html'), 'utf8');
  expect(html).toMatch(/<span id="heading-el">Resolution not cross-checked<\/span>/);
  expect(html).toMatch(/<p id="summary-el">\s*Only one RPC server answered this name resolution/);
});

test.each([
  ['no count', '?name=lonely.eth&uri=ipfs%3A%2F%2FQmFake'],
  ['one agreed', '?name=lonely.eth&uri=ipfs%3A%2F%2FQmFake&agreed=1&required=2'],
  ['a count that is not a number', '?name=lonely.eth&agreed=two&required=3'],
  ['a negative count', '?name=lonely.eth&agreed=-2&required=3'],
  ['a fractional count', '?name=lonely.eth&agreed=2.5&required=3'],
])("%s: the page keeps the markup's words", async (_label, search) => {
  const page = await run(search);
  expect(page.elements['name-el'].textContent).toBe('lonely.eth');
  expect(words(page)).toEqual({ title: undefined, heading: '', summary: '' });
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
])('%s: the page counts them', async (_label, search, summary) => {
  const page = await run(search);
  expect(page.elements['name-el'].textContent).toBe('few.eth');
  expect(words(page)).toEqual({
    title: 'Name resolution not verified',
    heading: 'Resolution not verified',
    summary,
  });
});
