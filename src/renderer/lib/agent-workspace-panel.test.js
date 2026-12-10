const { createDocument, createElement } = require('../../../test/helpers/fake-dom');
const mockViewers = { open: jest.fn(), setConversation: jest.fn() };
jest.mock('./workspace-viewers', () => ({ createWorkspaceViewers: () => mockViewers }));
const { createWorkspaceInspector } = require('./agent-workspace-panel');
const flush = async () => { for (let n = 0; n < 16; n += 1) await Promise.resolve(); };
const find = (root, text) => root.querySelectorAll('.agent-text-button, .agent-workspace-item').find((node) => node.textContent === text);
const popup = () => document.querySelector('.agent-workspace-popover');
const checkpoint = { id: 'a'.repeat(40), label: 'Working game', createdAt: 1000, reviewed: true };

describe('workspace summary and popovers', () => {
  let panel, compact, refreshControl, inspector, api, historyApi;
  const start = async () => { inspector.setWorkspace('one'); jest.advanceTimersByTime(250); await flush(); };
  test('external project history shows commits without private checkpoint settings', async () => {
    inspector.setWorkspace('one', { name: 'Project', connected: true, mode: 'write' });
    jest.advanceTimersByTime(250); await flush();
    const rows = panel.querySelectorAll('.agent-workspace-summary');
    expect(rows[3].children[0].textContent).toBe('Commits');
    rows[3].dispatch('click');
    expect(find(popup(), 'Commit settings')).toBeUndefined();
  });
  beforeEach(() => {
    jest.useFakeTimers(); jest.clearAllMocks();
    panel = createElement('div'); compact = createElement('div'); refreshControl = createElement('button');
    global.document = createDocument({ elementsById: { panel, compact } });
    api = jest.fn(async (conversationId) => ({ ok: true, conversationId, result: { available: true, changes: [] } }));
    historyApi = jest.fn(async (conversationId) => ({ ok: true, conversationId, result: { versions: [checkpoint] } }));
    global.window = { addEventListener: jest.fn(), innerWidth: 1000, innerHeight: 700, electronAPI: { inspectAgentWorkspace: api, agentWorkspaceHistory: historyApi } };
    inspector = createWorkspaceInspector([panel, compact], {}, { compactHost: compact, refreshControl });
  });
  afterEach(() => { inspector.setWorkspace(null); jest.useRealTimers(); delete global.document; delete global.window; });

  test('shows only two summary rows with no file tree, checkpoint list or redundant subtitle', async () => {
    await start();
    for (const host of [panel, compact]) {
      expect(host.querySelectorAll('.agent-workspace-summary')).toHaveLength(3);
      expect(host.querySelector('.agent-workspace-checkpoint')).toBeNull();
      expect(host.querySelector('.agent-workspace-baseline')).toBeNull();
      expect(host.querySelector('.agent-workspace-inspector-tab')).toBeNull();
      expect(host.querySelector('[data-workspace-focus="changes"]').children[1].textContent).toBe('0 files');
      expect(host.querySelector('[data-workspace-focus="commits"]').children[1].textContent).toBe('1');
    }
    expect(api).toHaveBeenCalledWith('one', 'changes', '.', false);
    expect(api).toHaveBeenCalledTimes(1);
    expect(compact.querySelector('.agent-workspace-inspector-heading')).toBeNull();
    expect(panel.querySelector('.agent-workspace-refresh')).not.toBeNull();
  });

  test('shows attached project access in both layouts and reconnects without stale file reads', async () => {
    const onProjectAccess = jest.fn();
    inspector = createWorkspaceInspector([panel, compact], {}, { compactHost: compact, onProjectAccess });
    inspector.setWorkspace('one', { name: 'My project', mode: 'read', connected: true });
    jest.advanceTimersByTime(250); await flush();
    for (const host of [panel, compact]) {
      const row = host.querySelectorAll('.agent-workspace-summary')[0];
      expect(row.children[0].textContent).toBe('My project');
      expect(row.children[1].textContent).toBe('Read only');
    }
    panel.querySelectorAll('.agent-workspace-summary')[0].dispatch('click');
    find(popup(), 'Allow editing').dispatch('click');
    expect(onProjectAccess).toHaveBeenCalledWith('write');
    inspector.setWorkspace('one', { name: 'My project', mode: 'read', connected: false });
    api.mockClear(); jest.advanceTimersByTime(250); await flush();
    expect(api).not.toHaveBeenCalled();
    panel.querySelectorAll('.agent-workspace-summary')[0].dispatch('click');
    find(popup(), 'Reconnect project…').dispatch('click');
    expect(onProjectAccess).toHaveBeenCalledWith('reconnect');
  });

  test('refreshes directly from either header without opening or collapsing content', async () => {
    await start();
    expect(refreshControl.hidden).toBe(false);
    refreshControl.dispatch('click');
    expect(refreshControl.disabled).toBe(true);
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
    expect(historyApi).toHaveBeenCalledTimes(2);
    expect(popup()).toBeNull();
    expect(refreshControl.disabled).toBe(false);
    panel.querySelector('.agent-workspace-refresh').dispatch('click');
    await flush();
    expect(api).toHaveBeenCalledTimes(3);
    inspector.setWorkspace(null);
    expect(refreshControl.hidden).toBe(true);
  });

  test('a refresh changes the summary rows in place, so a press on one still ends in a click', async () => {
    const summaries = (host) => host.querySelectorAll('.agent-workspace-summary');
    const labels = (host) => summaries(host).map((row) => `${row.children[0].textContent}: ${row.children[1].textContent}`);
    inspector.setWorkspace('one', { name: 'My project', mode: 'read', connected: true });
    jest.advanceTimersByTime(250); await flush();
    const shown = [panel, compact].map(summaries);
    const refreshButton = panel.querySelector('.agent-workspace-refresh');
    expect(shown.map((rows) => rows.length)).toEqual([4, 4]);
    api.mockImplementation(async (conversationId) => ({ ok: true, conversationId, result: { available: true, changes: [{ path: 'README.md' }] } }));
    refreshControl.dispatch('click');
    expect(refreshControl.disabled).toBe(true);
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
    expect(panel.querySelector('.agent-workspace-refresh')).toBe(refreshButton);
    [panel, compact].forEach((host, i) => {
      summaries(host).forEach((row, n) => expect(row).toBe(shown[i][n]));
      expect(labels(host)).toEqual(['My project: Read only', 'Files: Browse project', 'Changes: 1 file', 'Commits: 1']);
      expect(host.querySelector('[data-workspace-focus="changes"]').attributes['aria-label']).toBe('Changes · 1 file');
    });
    // The project's access changing keeps its row; disconnected, only that
    // row stays, and reconnected, the others come back after it.
    inspector.setWorkspace('one', { name: 'My project', mode: 'write', connected: true });
    expect(summaries(panel)[0]).toBe(shown[0][0]);
    expect(labels(panel)[0]).toBe('My project: Can edit');
    inspector.setWorkspace('one', { name: 'My project', mode: 'write', connected: false });
    expect(summaries(panel)).toEqual([shown[0][0]]);
    expect(labels(panel)).toEqual(['My project: Reconnect']);
    inspector.setWorkspace('one', { name: 'My project', mode: 'read', connected: true });
    expect(summaries(panel)[0]).toBe(shown[0][0]);
    expect(labels(panel).map((label) => label.split(':')[0])).toEqual(['My project', 'Files', 'Changes', 'Commits']);
    // A project dropped from the workspace takes its row with it.
    inspector.setWorkspace('one');
    expect(labels(panel).map((label) => label.split(':')[0])).toEqual(['Files', 'Changes', 'Commits']);
    expect(summaries(panel)[0].dataset.workspaceFocus).toBe('files');
  });

  test('opens changes as a viewer and commits as a non-modal anchored list', async () => {
    await start();
    panel.querySelector('[data-workspace-focus="changes"]').dispatch('click');
    expect(mockViewers.open).toHaveBeenCalledWith('one', null, expect.any(Function), 'changes');
    compact.querySelector('[data-workspace-focus="commits"]').dispatch('click');
    expect(popup().attributes['aria-modal']).toBeUndefined();
    expect(popup().attributes['aria-label']).toBe('Commits');
    expect(popup().querySelectorAll('.agent-workspace-checkpoint')).toHaveLength(1);
    popup().querySelector('.agent-workspace-checkpoint').dispatch('click');
    expect(mockViewers.open).toHaveBeenLastCalledWith('one', checkpoint, expect.any(Function), 'history');
    expect(popup()).toBeNull();
  });

  test('preserves contextual exclusions behind settings', async () => {
    let exclusions = [];
    historyApi.mockImplementation(async (conversationId, action, options = {}) => {
      if (action === 'exclude') exclusions = [options];
      if (action === 'include') exclusions = [];
      return { ok: true, conversationId, result: { versions: [checkpoint], exclusions } };
    });
    await start(); panel.querySelector('[data-workspace-focus="commits"]').dispatch('click');
    find(popup(), 'Commit settings').dispatch('click');
    const form = popup().querySelector('.agent-workspace-version-save');
    form.children[0].value = 'private.csv'; form.children[1].value = 'Private data'; form.children[2].dispatch('click'); await flush();
    expect(historyApi).toHaveBeenCalledWith('one', 'exclude', { path: 'private.csv', reason: 'Private data' });
    find(popup(), 'Allow review').dispatch('click'); await flush();
    expect(historyApi).toHaveBeenCalledWith('one', 'include', expect.objectContaining({ path: 'private.csv' }));
    expect(historyApi.mock.calls.some((args) => args[1] === 'save')).toBe(false);
  });

  test('dismisses popovers on Escape and clears conversation-owned viewers on switch', async () => {
    await start(); panel.querySelector('[data-workspace-focus="commits"]').dispatch('click');
    const event = { key: 'Escape', preventDefault: jest.fn(), stopImmediatePropagation: jest.fn() };
    document.handlers.keydown(event);
    expect(popup()).toBeNull(); expect(event.stopImmediatePropagation).toHaveBeenCalled();
    inspector.setWorkspace('two');
    expect(mockViewers.setConversation).toHaveBeenLastCalledWith('two');
  });

  test('does not turn failed inspection into a clean zero', async () => {
    api.mockResolvedValue({ ok: false }); await start();
    expect(panel.querySelector('[data-workspace-focus="changes"]').children[1].textContent).toBe('Unavailable');
  });

  test.each([false, true])('counts available commits with a history notice (limit reached: %s)', async (limitReached) => {
    const notice = 'Only explicitly reviewed file versions are checkpointed. Later edits and unselected files remain outside saved history.';
    historyApi.mockImplementation(async (conversationId) => ({ ok: true, conversationId, result: { versions: [checkpoint], notice, limitReached } }));
    await start();
    for (const host of [panel, compact]) {
      expect(host.querySelector('[data-workspace-focus="commits"]').children[1].textContent).toBe(limitReached ? '1+' : '1');
    }
    panel.querySelector('[data-workspace-focus="commits"]').dispatch('click');
    expect(popup().querySelectorAll('.agent-workspace-checkpoint')).toHaveLength(1);
    if (!limitReached) expect(popup().querySelector('.agent-workspace-note').textContent).toBe(notice);
  });

  test('distinguishes a failed history request from an available empty history and recovers', async () => {
    historyApi.mockRejectedValueOnce(new Error('History busy'));
    await start();
    expect(panel.querySelector('[data-workspace-focus="commits"]').children[1].textContent).toBe('Unavailable');
    panel.querySelector('[data-workspace-focus="commits"]').dispatch('click');
    expect(popup().querySelector('.agent-workspace-note').textContent).toBe('Commits could not be refreshed. Try again.');
    historyApi.mockImplementation(async (conversationId) => ({ ok: true, conversationId, result: { versions: [], notice: 'Later edits remain outside saved history.' } }));
    await start();
    expect(panel.querySelector('[data-workspace-focus="commits"]').children[1].textContent).toBe('0');
  });
});
