/**
 * The contract harness's clock fixer (swarm-contract-compare.js
 * `timeFixer`): a refusal's wait the core's running clock shortened within
 * the run is taken as the reference's, in `data.retryAfterMs` and in the
 * text's "Retry in N s", and nothing else is. The vectors'
 * send-gsoc-topic-budget step 16, as a slow Windows runner answered it.
 */

const { sameAnswer, timeFixer } = require('./swarm-contract-compare');

const TEXT = (limit, seconds) =>
  `Too many new messaging topics: at most ${limit} new topics per 60 s per origin. Retry in ${seconds} s.`;
const refusal = (message, retryAfterMs) => ({
  error: {
    code: -32602,
    message,
    data: { reason: 'rate_limited', limit: 16, windowMs: 60000, retryAfterMs },
  },
});
const WANT = refusal(TEXT(16, 60), 60000);
// A run of 4.9 s: waits down to 60000 - (4900 + 1000) ms are within it.
const RUN = { window: { from: 1_000_000, to: 1_004_900 } };
const KASE = { clock: 1_700_000_000_000, steps: [] };

const holds = (got, record = RUN) => sameAnswer(timeFixer(KASE, record)(got, WANT), WANT);

describe("the contract harness's clock fixer, a refusal's wait", () => {
  test("the reference's own answer holds", () => {
    expect(holds(WANT)).toBe(true);
  });

  test("a wait shortened within the run, in its data and its text, is the reference's", () => {
    expect(holds(refusal(TEXT(16, 56), 55366))).toBe(true);
    // Down to the run's edge: 54100 ms, written as 55 s.
    expect(holds(refusal(TEXT(16, 55), 54100))).toBe(true);
  });

  test("a text whose wait isn't the data's, rounded up, still differs", () => {
    expect(holds(refusal(TEXT(16, 57), 55366))).toBe(false);
    expect(holds(refusal(TEXT(16, 55), 55366))).toBe(false);
  });

  test("a text whose wait is past the reference's still differs", () => {
    expect(holds(refusal(TEXT(16, 61), 60000))).toBe(false);
  });

  test('a wait shortened past the run still differs, in the text and the data', () => {
    // 54099 ms, written as 55 s: more than the run's 5.9 s gone.
    const late = refusal(TEXT(16, 55), 54099);
    expect(holds(late)).toBe(false);
    // Neither is taken as the reference's: the text stays the core's too.
    expect(timeFixer(KASE, RUN)(late, WANT)).toEqual(late);
    // The same answer from a run of 0.5 s.
    const short = { window: { from: 1_000_000, to: 1_000_500 } };
    const slow = refusal(TEXT(16, 56), 55366);
    expect(holds(slow, short)).toBe(false);
    expect(timeFixer(KASE, short)(slow, WANT)).toEqual(slow);
    expect(holds(refusal(TEXT(16, 59), 58600), short)).toBe(true);
  });

  test('a text that differs elsewhere too still differs', () => {
    expect(holds(refusal(TEXT(17, 56), 55366))).toBe(false);
    expect(holds(refusal(`${TEXT(16, 56)}!`, 55366))).toBe(false);
    expect(holds(refusal(TEXT(16, 56).replace('Retry in', 'Retry after'), 55366))).toBe(false);
  });

  test('a text without a retryAfterMs beside it is never fixed', () => {
    const plain = (message) => ({
      error: { code: -32602, message, data: { reason: 'rate_limited' } },
    });
    const want = plain(TEXT(16, 60));
    const fixed = timeFixer(KASE, RUN)(plain(TEXT(16, 56)), want);
    expect(sameAnswer(fixed, want)).toBe(false);
  });
});
