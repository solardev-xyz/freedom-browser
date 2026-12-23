/**
 * The sidebar's unlock for a locked vault with no stored addresses
 * (sidebar-unlock.js; Codex rounds 17 and 18 on #1571).
 */

import { createSidebarUnlock } from './sidebar-unlock.js';

class FakeElement {
  constructor(classes = []) {
    this.classList = new Set(classes);
    this.classList.toggle = (name, on) => (on ? this.classList.add(name) : this.classList.delete(name));
    this.classList.contains = (name) => this.classList.has(name);
    this.classList.remove = (name) => this.classList.delete(name);
    this.listeners = {};
    this.value = '';
    this.textContent = '';
    this.disabled = false;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type, event = {}) {
    (this.listeners[type] || []).forEach((fn) => fn(event));
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise((res) => (resolve = res));
  return { promise, resolve };
};

function make() {
  const els = {
    passwordEl: new FakeElement(),
    passwordBtn: new FakeElement(),
    touchIdBtn: new FakeElement(['hidden']),
    errorEl: new FakeElement(['hidden']),
  };
  const onUnlocked = jest.fn(async () => {});
  const unlock = createSidebarUnlock({ ...els, onUnlocked });
  return { els, onUnlocked, unlock };
}

afterEach(() => {
  delete global.window;
});

describe('the sidebar unlock', () => {
  test('a password unlock reads the identity again (and a waiting page request opens)', async () => {
    global.window = { identity: { unlock: jest.fn().mockResolvedValue({ success: true }) } };
    const { els, onUnlocked } = make();
    els.passwordEl.value = 'secret';
    els.passwordBtn.dispatch('click');
    await flush();
    expect(window.identity.unlock).toHaveBeenCalledWith('secret');
    expect(onUnlocked).toHaveBeenCalledTimes(1);
    expect(els.passwordEl.value).toBe('');
  });

  test('Enter or a click while an attempt is on its way starts no other', async () => {
    const answer = deferred();
    global.window = { identity: { unlock: jest.fn(() => answer.promise) } };
    const { els } = make();
    els.passwordEl.value = 'secret';
    els.passwordBtn.dispatch('click');
    els.passwordEl.dispatch('keydown', { key: 'Enter' });
    els.passwordBtn.dispatch('click');
    await flush();
    expect(window.identity.unlock).toHaveBeenCalledTimes(1);
    answer.resolve({ success: true });
    await flush();
  });

  test.each([
    ['a refusal', { success: false, error: 'Incorrect password' }],
    ['a success', { success: true }],
  ])('closing the sidebar ends the attempt: its password goes, and %s answering late does nothing', async (_label, late) => {
    const answer = deferred();
    global.window = { identity: { unlock: jest.fn(() => answer.promise) } };
    const { els, onUnlocked, unlock } = make();
    els.passwordEl.value = 'secret';
    els.passwordBtn.dispatch('click');
    await flush();
    unlock.end();
    expect(els.passwordEl.value).toBe('');
    expect(els.passwordBtn.disabled).toBe(false);
    answer.resolve(late);
    await flush();
    expect(els.errorEl.classList.contains('hidden')).toBe(true);
    expect(onUnlocked).not.toHaveBeenCalled();
  });

  test('Touch ID is offered only where set up, read afresh each time, and a read from before a close says nothing', async () => {
    const available = deferred();
    global.window = { quickUnlock: { canUseTouchId: jest.fn(() => available.promise), isEnabled: jest.fn().mockResolvedValue(true) } };
    const { els, unlock } = make();
    const first = unlock.offerTouchId();
    unlock.end();
    available.resolve(true);
    await first;
    expect(els.touchIdBtn.classList.contains('hidden')).toBe(true);
    window.quickUnlock.canUseTouchId = jest.fn().mockResolvedValue(true);
    await unlock.offerTouchId();
    expect(els.touchIdBtn.classList.contains('hidden')).toBe(false);
  });
});
