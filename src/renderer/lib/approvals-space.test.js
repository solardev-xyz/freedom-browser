import { approvalsLayout } from './approvals-space.js';

const base = {
  panelVisible: false,
  sidebarInView: false,
};
const layout = (state) => approvalsLayout({ ...base, ...state });

describe('approvalsLayout', () => {
  test('no panel on screen: no room, nothing covered', () => {
    expect(layout({})).toEqual({ room: false, coverSidebar: false });
    expect(layout({ sidebarInView: true })).toEqual({ room: false, coverSidebar: false });
  });

  test('the sidebar out of view: the page makes room for the panel', () => {
    expect(layout({ panelVisible: true })).toEqual({ room: true, coverSidebar: false });
  });

  test('the sidebar in view: the panel covers it, one column, never two', () => {
    expect(layout({ panelVisible: true, sidebarInView: true })).toEqual({ room: false, coverSidebar: true });
  });
});
