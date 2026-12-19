import { holdSidebar, releaseSidebar, isSidebarHeld, onSidebarHoldChange } from './sidebar-hold.js';

describe('sidebar-hold', () => {
  test('a hold lasts until its own token releases it, and says when it starts and ends', () => {
    const seen = [];
    const off = onSidebarHoldChange((held) => seen.push(held));
    const send = {};
    expect(isSidebarHeld()).toBe(false);
    holdSidebar(send);
    expect(isSidebarHeld()).toBe(true);
    // Another token can't release it.
    releaseSidebar({});
    expect(isSidebarHeld()).toBe(true);
    releaseSidebar(send);
    expect(isSidebarHeld()).toBe(false);
    // Released twice: nothing more to say.
    releaseSidebar(send);
    expect(seen).toEqual([true, false]);
    off();
  });

  test('a later hold replaces an earlier one, which can then release nothing', () => {
    const first = {};
    const second = {};
    holdSidebar(first);
    holdSidebar(second);
    releaseSidebar(first);
    expect(isSidebarHeld()).toBe(true);
    releaseSidebar(second);
    expect(isSidebarHeld()).toBe(false);
  });

  test('a listener that throws does not stop the others', () => {
    const seen = [];
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const offA = onSidebarHoldChange(() => {
      throw new Error('boom');
    });
    const offB = onSidebarHoldChange((held) => seen.push(held));
    const token = {};
    holdSidebar(token);
    releaseSidebar(token);
    expect(seen).toEqual([true, false]);
    offA();
    offB();
    spy.mockRestore();
  });
});
