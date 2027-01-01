import { keepHnsAnswer, takeHnsAnswer } from './hns-answer.js';

const URI = 'ipfs://bafyone/';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('opens the shown answer once, in the tab that has it', () => {
  const [tab, other] = [{}, {}];
  keepHnsAnswer(tab, URI, 60);
  expect(takeHnsAnswer(other, URI)).toBeNull();
  expect(takeHnsAnswer(tab, URI)).toBe(URI);
  expect(takeHnsAnswer(tab, URI)).toBeNull();
});

test('opens nothing once the answer ran out, or when the page shows another one', () => {
  const tab = {};
  keepHnsAnswer(tab, URI, 60);
  jest.advanceTimersByTime(60_000);
  expect(takeHnsAnswer(tab, URI)).toBeNull();

  keepHnsAnswer(tab, 'ipfs://bafytwo/', 60);
  expect(takeHnsAnswer(tab, URI)).toBeNull();
  expect(takeHnsAnswer({}, undefined)).toBeNull();
});
