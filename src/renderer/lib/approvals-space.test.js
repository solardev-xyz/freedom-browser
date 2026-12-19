import { approvalsLayout } from './approvals-space.js';

const base = {
  panelVisible: false,
  chromePromptShown: false,
  sidebarInView: false,
  sidebarHeld: false,
};
const layout = (state) => approvalsLayout({ ...base, ...state });

describe('approvalsLayout', () => {
  test('no panel on screen: no room, nothing covered, whatever the sidebar holds', () => {
    expect(layout({})).toEqual({ room: false, coverSidebar: false });
    expect(layout({ sidebarInView: true, sidebarHeld: true })).toEqual({ room: false, coverSidebar: false });
  });

  test('the sidebar out of view: the page makes room for the panel', () => {
    expect(layout({ panelVisible: true })).toEqual({ room: true, coverSidebar: false });
    expect(layout({ panelVisible: true, sidebarHeld: true })).toEqual({ room: true, coverSidebar: false });
  });

  test('the sidebar in view: the panel covers it, one column, not two', () => {
    expect(layout({ panelVisible: true, sidebarInView: true })).toEqual({ room: false, coverSidebar: true });
  });

  test('a held sidebar stays in view and in reach: the panel shows beside it', () => {
    expect(layout({ panelVisible: true, sidebarInView: true, sidebarHeld: true })).toEqual({
      room: true,
      coverSidebar: false,
    });
  });

  test('a prompt the chrome shows itself takes no room and covers nothing', () => {
    expect(layout({ panelVisible: true, chromePromptShown: true })).toEqual({ room: false, coverSidebar: false });
    expect(layout({ panelVisible: true, chromePromptShown: true, sidebarInView: true })).toEqual({
      room: false,
      coverSidebar: false,
    });
  });
});
