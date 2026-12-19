import { approvalsLayout } from './approvals-space.js';

const base = {
  ownPrompts: false,
  guestPrompts: false,
  chromePromptShown: false,
  sidebarInView: false,
  signatureInFlight: false,
};
const layout = (state) => approvalsLayout({ ...base, ...state });

describe('approvalsLayout', () => {
  test('no prompt: no room, nothing covered', () => {
    expect(layout({})).toEqual({ room: false, coverSidebar: false });
    expect(layout({ sidebarInView: true, signatureInFlight: true })).toEqual({ room: false, coverSidebar: false });
  });

  test('the sidebar out of view: the page makes room for a guest or the wallet prompt', () => {
    expect(layout({ guestPrompts: true })).toEqual({ room: true, coverSidebar: false });
    expect(layout({ ownPrompts: true })).toEqual({ room: true, coverSidebar: false });
    expect(layout({ guestPrompts: true, signatureInFlight: true })).toEqual({ room: true, coverSidebar: false });
  });

  test('the sidebar in view: the panel covers it, one column, not two', () => {
    expect(layout({ sidebarInView: true, guestPrompts: true })).toEqual({ room: false, coverSidebar: true });
    expect(layout({ sidebarInView: true, ownPrompts: true })).toEqual({ room: false, coverSidebar: true });
  });

  test("a flight's own prompt still covers the sidebar: it is that send's confirmation", () => {
    expect(layout({ sidebarInView: true, ownPrompts: true, signatureInFlight: true })).toEqual({
      room: false,
      coverSidebar: true,
    });
    expect(
      layout({ sidebarInView: true, ownPrompts: true, guestPrompts: true, signatureInFlight: true })
    ).toEqual({ room: false, coverSidebar: true });
  });

  test("a device wait in the sidebar keeps it in view: a page's prompt shows beside it", () => {
    expect(layout({ sidebarInView: true, guestPrompts: true, signatureInFlight: true })).toEqual({
      room: true,
      coverSidebar: false,
    });
  });

  test('a prompt the chrome shows itself takes no room and covers nothing', () => {
    expect(layout({ chromePromptShown: true, guestPrompts: true })).toEqual({ room: false, coverSidebar: false });
    expect(layout({ chromePromptShown: true, ownPrompts: true, sidebarInView: true })).toEqual({
      room: false,
      coverSidebar: false,
    });
  });
});
