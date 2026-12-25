'use strict';

const { OPERATIONS } = require('../automation/contract/operations');
const { ERROR_CODES } = require('../automation/contract/errors');
const {
  ATTACHMENT_OPERATIONS,
  WORKSPACE_OPERATIONS,
  activityProgress,
  buildAgentOutcome,
  createToolReceipt,
  errorExplanation,
  normalizeAttachmentReceipt,
  normalizePublicationReceipt,
  normalizeWorkspaceReceipt,
} = require('./agent-progress');

// Rounds 36, 37: postage errors state what was found, never that one
// should be bought: the batch selected for an upload no longer usable is
// told apart from no eligible batch at all.
test('postage errors are about the selected batch and its room', () => {
  expect(errorExplanation(ERROR_CODES.POSTAGE_SELECTION_UNUSABLE)).toBe('The postage batch selected for this upload is not usable now.');
  expect(errorExplanation(ERROR_CODES.POSTAGE_UNAVAILABLE)).toBe('No eligible listed postage batch is usable now.');
  expect(errorExplanation(ERROR_CODES.POSTAGE_CAPACITY_INSUFFICIENT)).toBe('The postage batch has less than 1.5× room for this upload.');
});

describe('Agent progress projection', () => {
  test('cancellation does not certify that a dispatched action had no effects', () => {
    const item = { operation: OPERATIONS.CLICK, status: 'failed', effect: 'changed', errorCode: ERROR_CODES.USER_CANCELLED, approval: 'approved' };
    expect(buildAgentOutcome([item], 'cancelled').detail).toContain('cannot confirm whether');
    expect(buildAgentOutcome([{ ...item, approval: 'declined' }], 'cancelled').detail).not.toContain('cannot confirm whether');
    const completed = { operation: OPERATIONS.CLICK, status: 'succeeded', effect: 'changed' };
    expect(buildAgentOutcome([completed, { ...item, approval: 'declined' }], 'cancelled').detail).toContain('earlier browser change remains');
  });
  test('helper edits remain visible alongside parent reads and after stopping', () => {
    const subagent = { taskId: `delegate_${'a'.repeat(24)}`, title: 'Implement', state: 'cancelled', mode: 'edit', changedFiles: ['README.md'], attemptedFiles: ['README.md'] };
    const helper = { operation: 'delegate_task', status: 'failed', subagent };
    const read = { operation: 'read', status: 'succeeded', workspace: { kind: 'file_read', command: 'Read README.md', state: 'completed', backend: 'freedom-workspace-files', workingDirectory: '.' } };
    expect(buildAgentOutcome([helper, read], 'completed')).toMatchObject({ headline: 'Project file updated', detail: expect.stringContaining('Editing helpers recorded 1 changed file') });
    expect(buildAgentOutcome([helper, read], 'completed').notice.headline).toBe('Helper stopped during editing');
    expect(buildAgentOutcome([{ ...helper, subagent: { ...subagent, state: 'completed' } }, read], 'completed').notice).toBeUndefined();
    expect(buildAgentOutcome([helper], 'cancelled').detail).toContain('partial edits');
  });
  test('helper receipts remain model reports, not browser verification', () => {
    const subagent = { taskId: `delegate_${'a'.repeat(24)}`, title: 'Review', state: 'completed', report: 'Looks good' };
    const item = { operation: 'delegate_task', status: 'succeeded', ...activityProgress('delegate_task', { subagent }) };
    expect(item.label).toBe('Received helper report — Review');
    expect(buildAgentOutcome([item], 'completed')).toMatchObject({ verification: 'delegated_report', tone: 'neutral' });
    expect(buildAgentOutcome([item], 'completed').detail).not.toContain('browser');
    expect(activityProgress('delegate_task', { subagent: { ...subagent, state: 'cancelled' } }).label).toBe('Helper stopped — Review');
  });
  test.each([
    [['completed', 'cancelled'], 'neutral', '1 report received · 1 task stopped'],
    [['completed', 'completed'], 'neutral', '2 reports received'],
    [['cancelled', 'cancelled'], 'neutral', '2 tasks stopped'],
    [['completed', 'failed'], 'caution', '1 report received · 1 task incomplete'],
    [['timed_out', 'limited'], 'caution', '2 tasks incomplete'],
  ])('summarizes helper states %s without treating intentional stops as failures', (states, tone, detail) => {
    const subagents = states.map((state, i) => ({ taskId: `delegate_${String(i).repeat(24)}`, state, title: `Task ${i}` }));
    const item = { operation: 'delegate_task', status: 'succeeded', ...activityProgress('delegate_task', { subagents }) };
    expect(buildAgentOutcome([item], 'completed')).toMatchObject({ tone, detail: `${detail}. Read-only, model-generated findings.` });
    const separate = subagents.map(subagent => ({ operation: 'delegate_task', subagent }));
    expect(buildAgentOutcome(separate, 'completed').detail).toBe(`${detail}. Read-only, model-generated findings.`);
  });
  test('reports real repository commits without checkpoint terminology', () => {
    const workspace = { kind: 'history', command: 'Project history: commit', workingDirectory: '.',
      backend: 'freedom-workspace-files', state: 'completed',
      history: { action: 'commit', source: 'repository', saved: true, checkpointId: 'c'.repeat(40) } };
    const item = { operation: 'workspace_history', status: 'succeeded', ...activityProgress('workspace_history', { workspace }) };
    expect(item.label).toBe('Created commit');
    const result = buildAgentOutcome([item], 'completed');
    expect(result.headline).toBe('Created commit');
    expect(result.detail).toContain('commit ccccccc in the project repository');
    expect(result.detail).not.toContain('checkpoint');
    workspace.history.saved = false;
    expect(activityProgress('workspace_history', { workspace }).label).toBe('No new commit needed');
  });
  const historyItem = (action, result = {}, state = 'completed') => {
    const workspace = { kind: 'history', command: `Project history: ${action}`,
      workingDirectory: '.', backend: 'freedom-workspace-files', state, history: { action, ...result } };
    return { operation: 'workspace_history', status: state === 'completed' ? 'succeeded' : 'failed',
      ...activityProgress('workspace_history', { workspace }) };
  };

  test.each(['finalized', 'not_applied', 'already_completed', 'kept_current'])('reports %s recovery without claiming a new commit', recoveryOutcome => {
    const item = historyItem('recover', { source: 'repository', recoveryOutcome });
    expect(item.label).toBe('Resolved interrupted commit');
    const result = buildAgentOutcome([item], 'completed');
    expect(result.headline).toBe('Resolved interrupted commit');
    expect(result.detail).not.toContain('created commit');
    if (recoveryOutcome === 'kept_current') expect(result.detail).toContain('No repository files, staging or history were changed');
  });

  test('describes repository status without private checkpoint exclusions', () => {
    const result = buildAgentOutcome([historyItem('status', { source: 'repository' })], 'completed');
    expect(result).toMatchObject({ headline: 'Checked commits', detail: 'Freedom checked project changes and Git history.' });
  });

  test.each([
    ['status', {}, 'Checked checkpoints'],
    ['review', {}, 'Reviewed file changes'],
    ['exclude', {}, 'Updated checkpoint exclusions'],
    ['include', {}, 'Updated checkpoint exclusions'],
    ['checkpoint', { saved: true, checkpointId: 'a'.repeat(40) }, 'Saved checkpoint'],
    ['checkpoint', { saved: false, checkpointId: 'a'.repeat(40) }, 'Checkpoint already up to date'],
  ])('reports %s from project receipts without browser claims', (action, result, label) => {
    const item = historyItem(action, result);
    expect(item.label).toBe(label);
    const outcome = buildAgentOutcome([item], 'completed');
    expect(outcome).toMatchObject({ headline: label, verification: 'workspace_execution_recorded',
      counts: { workspaceCommands: 1 } });
    expect(JSON.stringify(outcome)).not.toMatch(/browser|Agent-reported/);
    if (action === 'checkpoint') expect(outcome.detail).toContain('not a project Git commit');
  });

  test('preserves checkpoint evidence after a status check and alongside file edits', () => {
    const saved = historyItem('checkpoint', { saved: true, checkpointId: 'b'.repeat(40) });
    const status = historyItem('status');
    expect(buildAgentOutcome([saved, status], 'completed')).toMatchObject({
      headline: 'Saved checkpoint', detail: expect.stringContaining('bbbbbbb'),
    });
    const write = { operation: 'write', status: 'succeeded', workspace: {
      ...saved.workspace, kind: 'file_write', command: 'Write README.md',
    } };
    expect(buildAgentOutcome([write, saved, status], 'completed')).toMatchObject({
      headline: 'Project file updated', detail: expect.stringContaining('local checkpoint bbbbbbb'),
    });
  });

  test.each(['failed', 'cancelled'])('does not claim a checkpoint was saved after %s', (state) => {
    const item = historyItem('checkpoint', { saved: true, checkpointId: 'a'.repeat(40) }, state);
    expect(item.workspace.history).toEqual({ action: 'checkpoint' });
    expect(item.label).toMatch(/failed|stopped/);
    expect(buildAgentOutcome([historyItem('review'), item], 'completed')).toMatchObject({
      tone: 'caution', headline: item.label,
    });
    expect(buildAgentOutcome([item], 'cancelled').detail).not.toMatch(/browser/i);
  });

  test('requires a valid save receipt and strips untrusted extra history fields', () => {
    const item = historyItem('checkpoint', { saved: true, checkpointId: '/private/secret', text: 'secret' });
    expect(item.workspace.history).toEqual({ action: 'checkpoint' });
    expect(item.label).toBe('Checked project history');
    expect(buildAgentOutcome([item], 'completed').detail).toContain('no confirmed save result');
    const legacy = { ...item.workspace }; delete legacy.history;
    expect(activityProgress('workspace_history', { workspace: legacy }).label).toBe('Checked project history');
  });

  test('page tool results remain website claims, and an unconfirmed result needs checking', () => {
    const progress = (operation, result) => activityProgress(operation,
      createToolReceipt(operation, { envelope: { ok: true, tabId: 'tab_page', result } }));
    const entry = (operation, result) => ({ operation, status: 'succeeded', ...progress(operation, result) });
    const unknown = { executionRef: 'page_execution_example', status: 'outcome_unknown' };
    const completed = { ...unknown, status: 'completed' };
    const invoked = entry(OPERATIONS.CALL_PAGE_TOOL, unknown);
    expect(invoked.label).toBe('Website tool outcome unknown');
    expect(buildAgentOutcome([invoked], 'completed')).toMatchObject({ verification: 'page_tool_unresolved', headline: 'Website tool outcome needs checking' });
    // The removed manual-submission state is not a recognized page-tool status.
    expect(createToolReceipt(OPERATIONS.CALL_PAGE_TOOL, { envelope: { ok: true, tabId: 'tab_page',
      result: { ...unknown, status: 'awaiting_user' } } }).pageTool).toBeUndefined();
    const discovery = entry(OPERATIONS.LIST_PAGE_TOOLS, { execution: completed });
    expect(buildAgentOutcome([invoked, discovery], 'completed')).toMatchObject({ verification: 'actions_recorded' });
    expect(progress(OPERATIONS.CALL_PAGE_TOOL, { status: 'failed' }).label).toBe('Website tool failed');
  });

  test('frame-read receipts identify the embedded page without implying a browser change', () => {
    const receipt = createToolReceipt(OPERATIONS.READ_FRAME, { envelope: {
      ok: true, tabId: 'tab_owner', result: { title: 'Embedded document', url: 'https://child.example/private/path?secret=hidden' },
    } });
    expect(receipt).toMatchObject({ pageId: 'tab_owner', pageTitle: 'Embedded document', origin: 'https://child.example' });
    expect(JSON.stringify(receipt)).not.toContain('secret');
    expect(activityProgress(OPERATIONS.READ_FRAME, receipt)).toMatchObject({ effect: 'observed' });
  });

  test.each(['cancelled', 'interrupted'])('describes a %s dependency setup as project work', (status) => {
    const workspace = {
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa', kind: 'command',
      command: 'npm install', workingDirectory: '.', backend: 'macos-seatbelt',
      state: 'failed', exitCode: 1, sideEffects: 'unknown',
      terminationGuarantee: 'best_effort',
    };
    const permission = { ...workspace, command: 'Use corepack, node', state: 'cancelled',
      exitCode: null, sideEffects: 'none' };
    const items = [
      { operation: 'write', status: 'succeeded', effect: 'changed',
        workspace: { ...workspace, kind: 'file_write', command: 'Write package.json', state: 'completed' } },
      { operation: 'bash', status: 'failed', effect: 'changed', workspace,
        errorCode: 'WORKSPACE_COMMAND_FAILED' },
      { operation: 'request_permissions', status: 'failed', approval: 'declined',
        workspace: permission, errorCode: 'WORKSPACE_OPERATION_CANCELLED' },
    ];
    const outcome = buildAgentOutcome(items, status);
    expect(outcome.detail).toContain('3 project operations were recorded');
    expect(outcome.detail).toContain('not rolled back');
    expect(outcome.detail).toContain('Shell-command side effects inside the workspace remain unknown');
    expect(outcome.detail).not.toContain('browser');
    expect(activityProgress('request_permissions', { workspace: permission })).toMatchObject({
      label: 'Project permission request stopped', intent: 'Requesting project permissions', effect: 'managed',
    });
    const mixed = buildAgentOutcome([...items, { operation: OPERATIONS.CLICK,
      status: 'running', effect: 'changed', pageId: 'tab_1' }], status);
    expect(mixed.detail).toContain('interrupted browser action');
    expect(mixed.detail).toContain('project operations');
    const noWrites = buildAgentOutcome(items.slice(1), status);
    expect(noWrites.detail).not.toContain('Completed project changes');
    expect(noWrites.detail).toContain('Shell-command side effects inside the workspace remain unknown');
  });

  test('a permission check alone does not imply a shell command ran', () => {
    const workspace = { kind: 'command', command: 'Use npm', workingDirectory: '.',
      backend: 'freedom-workspace-files', state: 'completed', sideEffects: 'none',
      terminationGuarantee: 'not_applicable' };
    expect(activityProgress('request_permissions', { workspace }).label).toBe('Checked project permissions');
    expect(activityProgress('request_permissions', { workspace: { ...workspace, state: 'running' } }).label).not.toContain('failed');
    const outcome = buildAgentOutcome([{ operation: 'request_permissions', status: 'succeeded', workspace }], 'completed');
    expect(outcome.detail).not.toContain('Shell-command side effects');
  });

  test('projects bounded workspace activity without command output or host paths', () => {
    const workspace = normalizeWorkspaceReceipt({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      commandId: 'workspace_cmd_bbbbbbbbbbbbbbbbbbbbbbbb',
      kind: 'command',
      command: 'npm test\n--runInBand',
      workingDirectory: '.',
      backend: 'linux-bubblewrap',
      networkPosture: 'full',
      state: 'completed',
      durationMs: 120,
      exitCode: 0,
      stdout: 'private output from /Users/private',
      stderr: 'private diagnostics',
      terminationGuarantee: 'namespace_scoped',
      terminationScope: 'pid_namespace',
      sideEffects: 'unknown',
      completeDescendantTermination: true,
    });

    expect(workspace).toEqual({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      commandId: 'workspace_cmd_bbbbbbbbbbbbbbbbbbbbbbbb',
      kind: 'command',
      command: 'npm test --runInBand',
      workingDirectory: '.',
      backend: 'linux-bubblewrap',
      networkPosture: 'full',
      state: 'completed',
      durationMs: 120,
      exitCode: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      terminationGuarantee: 'namespace_scoped',
      terminationScope: 'pid_namespace',
      sideEffects: 'unknown',
      survivorsPossible: false,
      completeDescendantTermination: true,
    });
    expect(JSON.stringify(workspace)).not.toMatch(/private output|private diagnostics|\/Users/);
    expect(activityProgress(WORKSPACE_OPERATIONS.BASH, { workspace })).toMatchObject({
      intent: 'Running npm test --runInBand',
      label: 'Ran npm test --runInBand',
      effect: 'changed',
    });
    expect(
      buildAgentOutcome(
        [{ operation: WORKSPACE_OPERATIONS.BASH, status: 'succeeded', workspace }],
        'completed'
      )
    ).toMatchObject({
      verification: 'workspace_execution_recorded',
      headline: 'Project command completed',
      counts: { workspaceCommands: 1 },
    });
  });

  test('treats workspace discovery as read-only project evidence', () => {
    const workspace = normalizeWorkspaceReceipt({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      kind: 'file_search',
      command: 'Search for TODO in src',
      workingDirectory: '.',
      backend: 'freedom-workspace-files',
      state: 'completed',
      terminationGuarantee: 'not_applicable',
      sideEffects: 'none',
      completeDescendantTermination: true,
    });

    expect(activityProgress(WORKSPACE_OPERATIONS.GREP, { workspace })).toMatchObject({
      intent: 'Searching for TODO in src',
      label: 'Searched for TODO in src',
      effect: 'observed',
    });
    expect(
      buildAgentOutcome(
        [{ operation: WORKSPACE_OPERATIONS.GREP, status: 'succeeded', workspace }],
        'completed'
      )
    ).toMatchObject({
      verification: 'workspace_execution_recorded',
      headline: 'Project files inspected',
      counts: { workspaceCommands: 1 },
    });
  });

  test('presents managed process state without duplicating action verbs', () => {
    const process = normalizeWorkspaceReceipt({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      commandId: 'workspace_cmd_bbbbbbbbbbbbbbbbbbbbbbbb',
      processId: 'workspace_process_cccccccccccccccccccccccc',
      kind: 'process',
      command: 'Stop workspace_process_cccccccccccccccccccccccc',
      workingDirectory: '.',
      backend: 'linux-bubblewrap',
      state: 'cancelled',
      signal: 'SIGKILL',
      terminationGuarantee: 'namespace_scoped',
      terminationScope: 'pid_namespace',
      sideEffects: 'unknown',
      completeDescendantTermination: true,
    });

    expect(activityProgress(WORKSPACE_OPERATIONS.PROCESS, { workspace: process })).toMatchObject({
      intent: 'Stop workspace_process_cccccccccccccccccccccccc',
      label: 'Process stopped — workspace_process_cccccccccccccccccccccccc',
      effect: 'managed',
    });
  });

  test('reports empty workspace discovery without claiming that it found results', () => {
    const find = normalizeWorkspaceReceipt({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      kind: 'file_find',
      command: 'Find **/*swarm* in .',
      workingDirectory: '.',
      backend: 'freedom-workspace-files',
      state: 'completed',
      resultCount: 0,
      terminationGuarantee: 'not_applicable',
      sideEffects: 'none',
      completeDescendantTermination: true,
    });
    const grep = normalizeWorkspaceReceipt({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      kind: 'file_search',
      command: 'Search for TODO in .',
      workingDirectory: '.',
      backend: 'freedom-workspace-files',
      state: 'completed',
      matchCount: 0,
      terminationGuarantee: 'not_applicable',
      sideEffects: 'none',
      completeDescendantTermination: true,
    });

    expect(activityProgress(WORKSPACE_OPERATIONS.FIND, { workspace: find }).label).toBe(
      'No files matched **/*swarm* in .'
    );
    expect(activityProgress(WORKSPACE_OPERATIONS.GREP, { workspace: grep }).label).toBe(
      'No matches for TODO in .'
    );
  });

  test('presents static preview activity without exposing its opaque origin', () => {
    const workspace = normalizeWorkspaceReceipt({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      kind: 'static_preview',
      command: 'Preview site',
      workingDirectory: '.',
      backend: 'freedom-workspace-files',
      state: 'completed',
      terminationGuarantee: 'not_applicable',
      sideEffects: 'unknown',
      completeDescendantTermination: true,
    });

    expect(activityProgress(WORKSPACE_OPERATIONS.PREVIEW, { workspace })).toMatchObject({
      intent: 'Opening site',
      label: 'Opened preview for site',
      effect: 'managed',
    });
    expect(
      activityProgress(OPERATIONS.SNAPSHOT, {
        origin: `freedom-preview://${'a'.repeat(40)}`,
      })
    ).toMatchObject({
      intent: 'Reading workspace preview',
      label: 'Read workspace preview',
      origin: 'workspace preview',
    });
    expect(
      buildAgentOutcome(
        [{ operation: WORKSPACE_OPERATIONS.PREVIEW, status: 'succeeded', workspace }],
        'completed'
      )
    ).toMatchObject({
      verification: 'workspace_preview_opened',
      headline: 'Static preview opened',
    });
  });

  test('presents a managed server preview without exposing its opaque origin', () => {
    const workspace = normalizeWorkspaceReceipt({
      workspaceId: 'workspace_aaaaaaaaaaaaaaaaaaaa',
      processId: 'workspace_process_cccccccccccccccccccccccc',
      kind: 'server_preview',
      command: 'Preview server on port 4173',
      workingDirectory: '.',
      backend: 'freedom-workspace-server-preview',
      networkPosture: 'full',
      previewPort: 4_173,
      state: 'completed',
      terminationGuarantee: 'not_applicable',
      sideEffects: 'unknown',
      completeDescendantTermination: true,
    });

    expect(workspace).toMatchObject({
      kind: 'server_preview',
      processId: 'workspace_process_cccccccccccccccccccccccc',
      networkPosture: 'full',
      previewPort: 4_173,
    });
    expect(
      buildAgentOutcome(
        [{ operation: WORKSPACE_OPERATIONS.PREVIEW, status: 'succeeded', workspace }],
        'completed'
      )
    ).toMatchObject({
      verification: 'workspace_preview_opened',
      headline: 'Server preview opened',
      detail: expect.stringContaining('approved localhost port'),
    });
  });

  test('projects page titles with origin and opaque identity, without page bodies or URL paths', () => {
    const receipt = createToolReceipt(OPERATIONS.SNAPSHOT, {
      envelope: {
        ok: true,
        tabId: 'tab_private',
        result: {
          url: 'https://accounts.example/private?token=secret#section',
          title: 'Private account',
          text: 'sensitive page contents',
        },
      },
    });

    expect(receipt).toEqual({
      pageId: 'tab_private',
      origin: 'https://accounts.example',
      pageTitle: 'Private account',
    });
    expect(JSON.stringify(receipt)).not.toMatch(/token|secret|sensitive/);
    expect(activityProgress(OPERATIONS.SNAPSHOT, receipt)).toMatchObject({
      intent: 'Reading https://accounts.example',
      label: 'Read https://accounts.example',
      effect: 'observed',
      pageTitle: 'Private account',
    });
    const long = createToolReceipt(OPERATIONS.SNAPSHOT, {
      envelope: { result: { title: `  A\n${'b'.repeat(400)}` } },
    });
    expect(long.pageTitle).toHaveLength(240);
    expect(long.pageTitle).toMatch(/^A b/);
  });

  test('projects screenshot observation without retaining image pixels', () => {
    const pixels = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    const receipt = createToolReceipt(OPERATIONS.SCREENSHOT, {
      envelope: {
        ok: true,
        tabId: 'tab_visual',
        result: { mediaType: 'image/png', bytes: 1234, base64: pixels },
      },
      origin: 'https://visual.example/private',
    });

    expect(receipt).toEqual({
      pageId: 'tab_visual',
      origin: 'https://visual.example',
    });
    expect(JSON.stringify(receipt)).not.toContain(pixels);
    expect(activityProgress(OPERATIONS.SCREENSHOT, receipt)).toMatchObject({
      intent: 'Looking at https://visual.example',
      label: 'Looked at https://visual.example',
      effect: 'observed',
    });
  });

  test('summarizes listed tabs without retaining their URLs', () => {
    const receipt = createToolReceipt(OPERATIONS.LIST_TABS, {
      envelope: {
        ok: true,
        result: {
          tabs: [
            { tabId: 'tab_1', url: 'https://one.example/private' },
            { tabId: 'tab_2', url: 'ipfs://bafy/private' },
          ],
        },
      },
    });

    expect(receipt).toEqual({ pageCount: 2 });
    expect(activityProgress(OPERATIONS.LIST_TABS, receipt)).toMatchObject({
      intent: 'Checking 2 Agent tabs',
      label: 'Checked 2 Agent tabs',
    });
  });

  test('projects a safe artifact receipt and verifies completed downloads', () => {
    const artifact = {
      artifactId: 'artifact_1234567890abcdef1234',
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      bytes: 2048,
      state: 'completed',
      sourceOrigin: 'https://files.example',
      location: 'downloads',
      available: true,
      savePath: '/Users/private/report.pdf',
    };
    const receipt = createToolReceipt(OPERATIONS.DOWNLOAD, {
      envelope: { ok: true, result: { artifact } },
    });

    expect(receipt).toEqual({
      artifact: expect.not.objectContaining({ savePath: expect.anything() }),
    });
    expect(activityProgress(OPERATIONS.DOWNLOAD, receipt)).toMatchObject({
      intent: 'Downloading report.pdf',
      label: 'Downloaded report.pdf',
      effect: 'changed',
    });
    expect(
      buildAgentOutcome(
        [{ operation: OPERATIONS.DOWNLOAD, status: 'succeeded', artifact }],
        'completed'
      )
    ).toMatchObject({
      verification: 'artifact_available',
      headline: 'File downloaded',
      counts: { artifacts: 1 },
    });
  });

  test('projects an attached-file receipt without retaining its local path', () => {
    const receipt = createToolReceipt(OPERATIONS.UPLOAD, {
      envelope: {
        ok: true,
        result: {
          upload: {
            filename: 'résumé.pdf',
            mimeType: 'application/pdf',
            bytes: 4096,
            state: 'attached',
            path: '/Users/private/Documents/résumé.pdf',
          },
        },
      },
    });

    expect(receipt).toEqual({
      upload: {
        filename: 'résumé.pdf',
        mimeType: 'application/pdf',
        bytes: 4096,
        state: 'attached',
      },
    });
    expect(JSON.stringify(receipt)).not.toContain('/Users/private');
    expect(activityProgress(OPERATIONS.UPLOAD, receipt)).toMatchObject({
      intent: 'Choosing résumé.pdf',
      label: 'Attached résumé.pdf',
      effect: 'changed',
    });
  });

  test('projects only the safe direct wallet broadcast receipt', () => {
    const receipt = createToolReceipt(OPERATIONS.WALLET_TRANSFER, {
      envelope: {
        ok: true,
        result: {
          wallet: {
            action: 'broadcast',
            transactionHash: '0xtransaction',
            paymentId: 'payment_test',
            chainId: 100,
            recipient: '0x3333333333333333333333333333333333333333',
            amount: '0.01',
            asset: 'GNO',
            privateKey: 'secret',
            rawTransaction: '0xsigned',
          },
        },
      },
    });

    expect(receipt).toEqual({
      wallet: {
        action: 'broadcast',
        transactionHash: '0xtransaction',
        paymentId: 'payment_test',
        chainId: 100,
        recipient: '0x3333333333333333333333333333333333333333',
        amount: '0.01',
        asset: 'GNO',
      },
    });
    expect(JSON.stringify(receipt)).not.toMatch(/secret|signed|privateKey|rawTransaction/);
    expect(activityProgress(OPERATIONS.WALLET_TRANSFER, receipt)).toMatchObject({
      intent: 'Sending 0.01 GNO',
      label: 'Sent 0.01 GNO',
      effect: 'changed',
    });
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.WALLET_TRANSFER,
            status: 'succeeded',
            effect: 'changed',
            wallet: receipt.wallet,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'wallet_broadcast',
      headline: 'Wallet transfer broadcast',
      detail: expect.stringContaining('0xtransaction'),
      counts: { walletTransfers: 1 },
    });
  });

  test('projects only a bounded node summary and reports node-specific completion', () => {
    const receipt = createToolReceipt(OPERATIONS.NODE_STATUS, {
      envelope: {
        ok: true,
        result: {
          summary: { total: 6, ready: 3, active: 4, disabled: 1, attention: 2 },
          nodes: [
            {
              id: 'ipfs',
              state: 'error',
              endpoint: 'http://127.0.0.1:secret',
              error: 'private daemon failure',
            },
          ],
        },
      },
    });

    expect(receipt).toEqual({
      nodeStatus: { total: 6, ready: 3, active: 4, disabled: 1, attention: 2 },
    });
    expect(JSON.stringify(receipt)).not.toMatch(/endpoint|secret|daemon|nodes/);
    expect(activityProgress(OPERATIONS.NODE_STATUS, receipt)).toMatchObject({
      intent: 'Checking 6 services',
      label: 'Checked 6 services',
      effect: 'observed',
    });
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.NODE_STATUS,
            status: 'succeeded',
            effect: 'observed',
            nodeStatus: receipt.nodeStatus,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'nodes_inspected',
      tone: 'caution',
      headline: 'Node status checked',
      detail: 'Freedom checked 6 integrated services: 3 ready, 1 disabled, 2 need attention.',
      counts: { nodeChecks: 1, pages: 0 },
    });
  });

  test('projects only diagnostic counts and never raw logs into Agent history', () => {
    const receipt = createToolReceipt(OPERATIONS.NODE_DIAGNOSTICS, {
      envelope: {
        ok: true,
        result: {
          scope: 'node',
          service: 'ipfs',
          runtime: { platform: 'darwin' },
          status: { id: 'ipfs', error: 'private failure' },
          logs: {
            entries: [{ text: '/Users/private/node.log authorization header' }],
            lineCount: 1,
            bytes: 51,
            truncated: false,
          },
          summary: {
            scope: 'node',
            service: 'ipfs',
            lineCount: 1,
            bytes: 51,
            truncated: false,
          },
        },
      },
    });

    expect(receipt).toEqual({
      diagnostic: {
        scope: 'node',
        service: 'ipfs',
        lineCount: 1,
        bytes: 51,
        truncated: false,
      },
    });
    expect(JSON.stringify(receipt)).not.toMatch(/private|authorization|runtime|status|entries/);
    expect(activityProgress(OPERATIONS.NODE_DIAGNOSTICS, receipt)).toMatchObject({
      intent: 'Inspecting ipfs diagnostics',
      label: 'Inspected 1 diagnostic line',
      effect: 'observed',
    });
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.NODE_STATUS,
            status: 'succeeded',
            effect: 'observed',
            nodeStatus: { total: 6, ready: 3, active: 4, disabled: 1, attention: 2 },
          },
          {
            operation: OPERATIONS.NODE_DIAGNOSTICS,
            status: 'succeeded',
            effect: 'observed',
            diagnostic: receipt.diagnostic,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'diagnostics_inspected',
      headline: 'Diagnostics inspected',
      diagnostic: receipt.diagnostic,
      counts: { diagnostics: 1, nodeChecks: 1, pages: 0 },
    });
  });

  test('reports a slow unsafe node request as running without implying failure', () => {
    const nodeRequest = {
      operationId: 'node_op_aaaaaaaaaaaaaaaaaaaaaaaa',
      state: 'in_flight',
      retrySafety: 'unsafe',
      service: 'ant',
      method: 'POST',
      path: '/stamps/100/20',
      effect: 'financial',
    };
    const receipt = createToolReceipt(OPERATIONS.NODE_REQUEST, {
      envelope: { ok: true, result: { summary: nodeRequest } },
    });

    expect(receipt).toEqual({ nodeRequest });
    expect(activityProgress(OPERATIONS.NODE_REQUEST, receipt)).toMatchObject({
      label: 'Requested POST /stamps/100/20 — still running',
      effect: 'changed',
    });
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.NODE_REQUEST,
            status: 'succeeded',
            effect: 'changed',
            nodeRequest,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'node_request_in_flight',
      tone: 'caution',
      headline: 'Node request still running',
      nodeRequest,
    });
  });

  test('reports lost observability as uncertain and warns against a blind retry', () => {
    const nodeRequest = {
      operationId: 'node_op_bbbbbbbbbbbbbbbbbbbbbbbb',
      state: 'delivery_uncertain',
      retrySafety: 'unsafe',
      service: 'ant',
      method: 'POST',
      path: '/stamps/100/20',
      effect: 'financial',
    };

    const outcome = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.NODE_OPERATION_STATUS,
          status: 'succeeded',
          effect: 'changed',
          nodeRequest,
        },
      ],
      'completed'
    );

    expect(outcome).toMatchObject({
      verification: 'node_delivery_uncertain',
      tone: 'caution',
      headline: 'Node outcome uncertain',
      nodeRequest,
    });
    expect(outcome.detail).toContain('do not retry it without reconciliation');
  });

  test('projects and reports only verified node lifecycle state', () => {
    const receipt = createToolReceipt(OPERATIONS.NODE_LIFECYCLE, {
      envelope: {
        ok: true,
        result: {
          service: 'ipfs',
          action: 'restart',
          beforeState: 'running',
          afterState: 'running',
          verified: true,
          summary: {
            service: 'ipfs',
            action: 'restart',
            beforeState: 'running',
            afterState: 'running',
            verified: true,
          },
        },
      },
    });

    expect(receipt).toEqual({
      nodeLifecycle: {
        service: 'ipfs',
        action: 'restart',
        beforeState: 'running',
        afterState: 'running',
        verified: true,
      },
    });
    expect(activityProgress(OPERATIONS.NODE_LIFECYCLE, receipt)).toMatchObject({
      intent: 'Restarting ipfs',
      label: 'Restarted ipfs — running',
      effect: 'changed',
    });
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.NODE_LIFECYCLE,
            status: 'succeeded',
            effect: 'changed',
            nodeLifecycle: receipt.nodeLifecycle,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'node_lifecycle_verified',
      headline: 'Node state verified',
      nodeLifecycle: receipt.nodeLifecycle,
      counts: { nodeLifecycles: 1, pages: 0 },
    });
  });

  test('treats a declined wallet request as a final user decision, not a failure', () => {
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.WALLET_TRANSFER,
            status: 'failed',
            effect: 'changed',
            approval: 'declined',
            errorCode: ERROR_CODES.WALLET_REQUEST_CANCELLED_BY_USER,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'wallet_declined',
      tone: 'neutral',
      headline: 'Wallet request declined',
      counts: { failed: 0, declinedWalletRequests: 1 },
    });
  });

  test('treats a user-cancelled download as a neutral terminal state without an artifact', () => {
    const cancelledArtifact = {
      artifactId: 'artifact_1234567890abcdef1234',
      filename: 'large.iso',
      bytes: 0,
      state: 'cancelled',
      location: 'downloads',
      available: false,
    };

    expect(
      createToolReceipt(OPERATIONS.DOWNLOAD, {
        envelope: { ok: true, result: { artifact: cancelledArtifact } },
      })
    ).toEqual({});
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.DOWNLOAD,
            status: 'failed',
            effect: 'changed',
            errorCode: ERROR_CODES.DOWNLOAD_CANCELLED_BY_USER,
            artifact: cancelledArtifact,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'download_cancelled',
      tone: 'neutral',
      headline: 'Download cancelled',
      counts: { failed: 0, cancelledDownloads: 1 },
    });
  });

  test('treats a cancelled native file picker as a neutral terminal state', () => {
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.UPLOAD,
            status: 'failed',
            effect: 'changed',
            errorCode: ERROR_CODES.FILE_UPLOAD_CANCELLED_BY_USER,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'file_selection_cancelled',
      tone: 'neutral',
      headline: 'File selection cancelled',
      counts: { failed: 0, cancelledUploads: 1 },
    });
  });

  test('distinguishes a rechecked result from an action-only completion', () => {
    const changed = {
      operation: OPERATIONS.CLICK,
      status: 'succeeded',
      effect: 'changed',
      pageId: 'tab_1',
    };
    expect(buildAgentOutcome([changed], 'completed')).toMatchObject({
      verification: 'actions_recorded',
      headline: 'Browser actions recorded',
      counts: { successful: 1, changed: 1, observed: 0, pages: 1 },
    });

    expect(
      buildAgentOutcome(
        [
          changed,
          {
            operation: OPERATIONS.SNAPSHOT,
            status: 'succeeded',
            effect: 'observed',
            pageId: 'tab_1',
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'result_observed',
      headline: 'Result checked in the browser',
      counts: { successful: 2, changed: 1, observed: 1, pages: 1 },
    });
  });

  test('does not require browser evidence for a conversational response', () => {
    expect(buildAgentOutcome([], 'completed')).toEqual({
      kind: 'completed',
      verification: 'not_applicable',
      tone: 'neutral',
      destinations: [],
      counts: {
        successful: 0,
        failed: 0,
        changed: 0,
        observed: 0,
        pages: 0,
        approvals: { requested: 0, approved: 0, reviewerApproved: 0, declined: 0, withdrawn: 0 },
      },
    });
  });

  test('does not treat an observation on another page as result verification', () => {
    const outcome = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.TYPE,
          status: 'succeeded',
          effect: 'changed',
          pageId: 'tab_1',
        },
        {
          operation: OPERATIONS.SNAPSHOT,
          status: 'succeeded',
          effect: 'observed',
          pageId: 'tab_2',
        },
      ],
      'completed'
    );

    expect(outcome.verification).toBe('actions_recorded');
  });

  test('gives conservative recovery guidance after partial browser changes', () => {
    const outcome = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.TYPE,
          status: 'succeeded',
          effect: 'changed',
          pageId: 'tab_1',
        },
        {
          operation: OPERATIONS.CLICK,
          status: 'failed',
          effect: 'changed',
          pageId: 'tab_1',
          errorCode: ERROR_CODES.STALE_ELEMENT_REFERENCE,
        },
      ],
      'failed',
      { code: 'PROVIDER_ERROR' }
    );

    expect(outcome).toMatchObject({
      kind: 'recovery',
      retrySafety: 'review',
      counts: { successful: 1, failed: 1, changed: 1 },
    });
    expect(outcome.detail).toContain('could not complete the request');
    expect(outcome.technicalDetails).toContain('did not provide a usable failure reason');
    expect(outcome.detail).toContain('earlier browser change remains');
    expect(outcome.nextStep).toContain('Review the Agent tabs');
    expect(outcome.nextStep).toContain('Try continuing once');
  });

  test('marks a retry safe only when Freedom verified no browser changes', () => {
    const outcome = buildAgentOutcome([], 'failed', { code: 'PROVIDER_ERROR' });
    expect(outcome).toMatchObject({ retrySafety: 'safe' });
    expect(outcome.nextStep).toContain('Try continuing once');
    expect(outcome).not.toHaveProperty('providerAction');
  });

  test('omits browser state from a failed plain chat that never touched a page', () => {
    const outcome = buildAgentOutcome([], 'failed', { code: 'PROVIDER_ERROR' });
    expect(outcome.detail).toBe('The model provider could not complete the request.');
    expect(outcome.detail).not.toMatch(/browser/i);
  });

  test('a stopped plain chat has no detail, not a stray space or browser sentence', () => {
    const outcome = buildAgentOutcome([], 'cancelled');
    expect(outcome).toMatchObject({ kind: 'interrupted', headline: 'Run stopped', detail: '' });
  });

  test('an interrupted plain chat explains only that the stop point is unknown', () => {
    const outcome = buildAgentOutcome([], 'interrupted');
    expect(outcome.detail).toBe('Freedom cannot confirm where the task stopped.');
  });

  test('a stopped run that touched a page keeps the browser sentence', () => {
    const outcome = buildAgentOutcome(
      [{ operation: OPERATIONS.SNAPSHOT, status: 'failed', pageId: 'tab_1',
        errorCode: ERROR_CODES.STALE_ELEMENT_REFERENCE }],
      'cancelled'
    );
    expect(outcome.detail).toBe('Freedom did not verify any browser changes.');
  });

  test('keeps the browser sentence when a browser action ran without changing anything', () => {
    const outcome = buildAgentOutcome(
      [{ operation: OPERATIONS.SNAPSHOT, status: 'failed', pageId: 'tab_1',
        errorCode: ERROR_CODES.STALE_ELEMENT_REFERENCE }],
      'failed',
      { code: 'PROVIDER_ERROR' }
    );
    expect(outcome.detail).toContain('Freedom did not verify any browser changes.');
  });

  test('offers a model choice, not a retry, when the provider has no such model', () => {
    const outcome = buildAgentOutcome([], 'failed', {
      code: 'PROVIDER_ERROR',
      message: '500: {"message":"model \\"qwen3:8b\\" not found, try pulling it first"}',
      provider: { label: 'Ollama', modelId: 'qwen3:8b' },
    });
    expect(outcome).toMatchObject({
      kind: 'recovery',
      headline: 'Model connection failed',
      detail: 'Ollama using qwen3:8b cannot use the selected model.',
      providerAction: 'choose_model',
      canRetry: false,
      retrySafety: 'safe',
    });
    expect(outcome.nextStep).toContain('Choose another model for a new chat');
  });

  test('offers a model choice for rejected tool support without calling it a connection failure', () => {
    const outcome = buildAgentOutcome([], 'failed', {
      code: 'PROVIDER_ERROR', message: '400: gemma3:4b does not support tools',
      provider: { label: 'Ollama', modelId: 'gemma3:4b' },
    });
    expect(outcome).toMatchObject({ headline: 'Choose a compatible model', providerAction: 'choose_model', canRetry: false });
    expect(outcome.nextStep).toContain('original prompt is preserved');
  });

  test('reconstructs provider recovery evidence from persisted safe error copy', () => {
    const outcome = buildAgentOutcome([], 'failed', {
      code: 'PROVIDER_ERROR',
      message: 'The model provider remained unavailable. Freedom exhausted 2 automatic retries.',
    });

    expect(outcome.detail).toContain('remained unavailable after 3 attempts');
    expect(outcome.technicalDetails).toContain('was temporarily unavailable');
    expect(outcome.technicalDetails).toContain('3 attempts total');
    expect(outcome.technicalDetails).toContain('2 automatic retries');
    expect(outcome.canRetry).toBe(true);
    expect(outcome.nextStep).toContain('Wait a moment');
  });

  test('preserves an in-flight node operation across a provider disconnect', () => {
    const nodeRequest = {
      operationId: 'node_op_cccccccccccccccccccccccc',
      state: 'in_flight',
      retrySafety: 'unsafe',
      service: 'ant',
      method: 'POST',
      path: '/stamps/100/20',
      effect: 'financial',
    };
    const outcome = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.NODE_REQUEST,
          status: 'succeeded',
          effect: 'changed',
          nodeRequest,
        },
      ],
      'failed',
      {
        code: 'PROVIDER_ERROR',
        message: 'The model provider remained unavailable.',
        providerFailure: { category: 'service_unavailable', recovery: 'transient' },
        retryCount: 2,
      }
    );

    expect(outcome).toMatchObject({
      verification: 'node_operation_unresolved',
      tone: 'caution',
      headline: 'Model disconnected; node request still running',
      retrySafety: 'review',
      nodeRequest,
    });
    expect(outcome.detail).toContain('after 3 attempts');
    expect(outcome.technicalDetails).toContain('3 attempts total');
    expect(outcome.technicalDetails).toContain('2 automatic retries');
    expect(outcome.detail).toContain(nodeRequest.operationId);
    expect(outcome.detail).not.toContain('browser change');
    expect(outcome.nextStep).toContain('check the existing node operation');
  });

  test('keeps a specific safe provider reason beside partial browser-state recovery', () => {
    const outcome = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.TYPE,
          status: 'succeeded',
          effect: 'changed',
          pageId: 'tab_1',
        },
      ],
      'failed',
      {
        code: 'PROVIDER_ERROR',
        providerFailure: {
          category: 'connection',
          recovery: 'transient',
          cause: 'response_stream_closed',
          phase: 'streaming',
        },
        providerAttempts: {
          total: 3,
          automaticRetries: 2,
          observedFailures: 3,
          sameReason: true,
        },
        provider: { label: 'ChatGPT (Codex)', modelId: 'gpt-5.6-sol' },
        retryCount: 2,
      }
    );

    expect(outcome.technicalDetails).toContain(
      'ChatGPT (Codex) using gpt-5.6-sol closed the response stream before the model finished'
    );
    expect(outcome.technicalDetails).toContain('Every attempt failed for the same reason');
    expect(outcome.detail).toContain('1 earlier browser change remains');
    expect(outcome.nextStep).toContain('Review the Agent tabs');
    expect(outcome.nextStep).toContain('Check the connection');
  });

  test('retains approval counts without persisting the approval payload', () => {
    const outcome = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.CLICK,
          status: 'succeeded',
          effect: 'changed',
          pageId: 'tab_1',
          approval: 'approved',
          destinationOrigin: 'https://submit.example/private?token=secret',
        },
      ],
      'completed'
    );

    expect(outcome.counts.approvals).toEqual({
      requested: 1,
      approved: 1,
      reviewerApproved: 0,
      declined: 0,
      withdrawn: 0,
    });
    expect(outcome.detail).toContain('approved by the user');
    expect(outcome.detail).toContain('Approved destination: https://submit.example');
    expect(outcome.destinations).toEqual(['https://submit.example']);
    expect(JSON.stringify(outcome)).not.toMatch(/token|secret|private|form|payload/);
  });

  test('reviewer approvals are never described as approvals by the user', () => {
    const outcome = buildAgentOutcome([{ operation: OPERATIONS.CLICK, status: 'succeeded', effect: 'changed', pageId: 'tab_1', approval: 'reviewer_approved' }], 'completed');
    expect(outcome.counts.approvals).toMatchObject({ approved: 0, reviewerApproved: 1 });
    expect(outcome.detail).not.toContain('approved by the user');
  });

  test('requires review when an interrupted change has an uncertain outcome', () => {
    const outcome = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.CLICK,
          status: 'running',
          effect: 'changed',
          pageId: 'tab_1',
        },
      ],
      'interrupted'
    );

    expect(outcome).toMatchObject({ retrySafety: 'review' });
    expect(outcome.detail).toContain('cannot confirm whether the interrupted browser action');
  });

  test('treats bounded attachment reads as source evidence rather than browser activity', () => {
    const firstChunk = normalizeAttachmentReceipt(
      {
        resourceId: `folder_${'a'.repeat(20)}`,
        resourceKind: 'folder',
        folderName: 'Bug reports',
        name: 'ant-report.json',
        relativePath: 'results/ant-report.json',
        bytesRead: 262_144,
        offset: 0,
        truncated: true,
        sourcePath: '/Users/private/Bug reports/results/ant-report.json',
      },
      ATTACHMENT_OPERATIONS.READ
    );
    const finalChunk = normalizeAttachmentReceipt(
      { ...firstChunk, bytesRead: 50, offset: 262_144, truncated: false },
      ATTACHMENT_OPERATIONS.READ
    );

    expect(firstChunk).toEqual({
      action: 'read',
      resourceId: `folder_${'a'.repeat(20)}`,
      resourceKind: 'folder',
      name: 'ant-report.json',
      folderName: 'Bug reports',
      relativePath: 'results/ant-report.json',
      bytesRead: 262_144,
      offset: 0,
      truncated: true,
    });
    expect(JSON.stringify(firstChunk)).not.toContain('/Users/private');
    expect(activityProgress(ATTACHMENT_OPERATIONS.READ, { attachment: firstChunk })).toMatchObject({
      intent: 'Reading results/ant-report.json',
      label: 'Read results/ant-report.json',
      effect: 'observed',
    });

    const outcome = buildAgentOutcome(
      [firstChunk, finalChunk].map((attachment, index) => ({
        toolCallId: `call_${index}`,
        operation: ATTACHMENT_OPERATIONS.READ,
        status: 'succeeded',
        effect: 'observed',
        attachment,
      })),
      'completed'
    );
    expect(outcome).toMatchObject({
      verification: 'attachments_inspected',
      headline: 'Attached sources inspected',
      counts: { successful: 2, attachmentReads: 1, attachmentObservations: 2 },
    });
    expect(outcome.detail).toContain('1 attached file in the shared folder “Bug reports”');
    expect(outcome.detail).not.toContain('browser evidence');
  });

  test('drops absolute paths from attachment receipts', () => {
    expect(
      normalizeAttachmentReceipt(
        {
          resourceId: `folder_${'b'.repeat(20)}`,
          resourceKind: 'folder',
          folderName: '/Users/private',
          name: '/Users/private/secret.txt',
          relativePath: '/Users/private/secret.txt',
          bytesRead: 12,
          offset: 0,
        },
        ATTACHMENT_OPERATIONS.READ
      )
    ).toBeNull();
  });

  test('projects PDF page reads and renders without retaining text or pixels', () => {
    const attachment = normalizeAttachmentReceipt(
      {
        resourceId: `attachment_${'c'.repeat(20)}`,
        resourceKind: 'file',
        name: 'report.pdf',
        bytesRead: 10_000,
        page: 7,
        pagesRead: 1,
        pageCount: 20,
        width: 900,
        height: 1200,
        pixels: 'private-image-data',
        text: 'private extracted text',
      },
      ATTACHMENT_OPERATIONS.RENDER_PAGE
    );
    expect(attachment).toEqual({
      action: 'read',
      resourceId: `attachment_${'c'.repeat(20)}`,
      resourceKind: 'file',
      name: 'report.pdf',
      bytesRead: 10_000,
      page: 7,
      pagesRead: 1,
      pageCount: 20,
      truncated: false,
    });
    expect(JSON.stringify(attachment)).not.toMatch(/private-image|private extracted/);
    expect(activityProgress(ATTACHMENT_OPERATIONS.RENDER_PAGE, { attachment })).toMatchObject({
      intent: 'Looking at report.pdf — page 7 of 20',
      label: 'Looked at report.pdf — page 7 of 20',
      effect: 'observed',
    });
    expect(
      buildAgentOutcome(
        [
          {
            toolCallId: 'pdf_page',
            operation: ATTACHMENT_OPERATIONS.RENDER_PAGE,
            status: 'succeeded',
            effect: 'observed',
            attachment,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'attachments_inspected',
      counts: { attachmentReads: 1, attachmentObservations: 1 },
    });
  });

  test('keeps the publication kind: a private draft link with its encrypted reference, and a stable address (#741 E, F)', () => {
    const base = { publicationId: `swarm_pub_${'a'.repeat(24)}`, state: 'completed', applicationState: 'applied', kind: 'folder', name: 'site', verified: true };
    const draft = normalizePublicationReceipt({ ...base, target: 'draft', public: false, encrypted: true,
      reference: 'e'.repeat(128), bzzUrl: `bzz://${'e'.repeat(128)}` });
    expect(draft).toMatchObject({ target: 'draft', public: false, encrypted: true, reference: 'e'.repeat(128), bzzUrl: `bzz://${'e'.repeat(128)}` });
    const outcome = buildAgentOutcome([{ operation: OPERATIONS.SWARM_PUBLISH, status: 'succeeded', effect: 'changed', publication: draft }], 'completed');
    expect(outcome).toMatchObject({ headline: 'Private draft link ready and verified' });
    expect(outcome.detail).toContain('encrypted private draft link');
    expect(outcome.detail).not.toMatch(/Freedom published/);
    // A receipt cannot claim to be a draft and public, or a public one unencrypted-length-mismatched.
    expect(normalizePublicationReceipt({ ...base, target: 'draft', public: true, encrypted: true, reference: 'e'.repeat(128), bzzUrl: `bzz://${'e'.repeat(128)}` })).toBeNull();
    expect(normalizePublicationReceipt({ ...base, target: 'draft', public: false, reference: 'e'.repeat(128), bzzUrl: `bzz://${'e'.repeat(128)}` })).toBeNull();
    expect(normalizePublicationReceipt({ ...base, public: true, reference: 'e'.repeat(128), bzzUrl: `bzz://${'e'.repeat(128)}` })).toBeNull();

    const feed = 'f'.repeat(64);
    const stable = normalizePublicationReceipt({ ...base, target: 'public', public: true, reference: 'b'.repeat(64), bzzUrl: `bzz://${'b'.repeat(64)}`,
      stableAddress: { name: 'site', owner: `0x${'1'.repeat(40)}`, reference: feed, bzzUrl: `bzz://${feed}`, index: 2, updated: true, privateKey: '0xsecret' } });
    expect(stable.stableAddress).toEqual({ name: 'site', owner: `0x${'1'.repeat(40)}`, reference: feed, bzzUrl: `bzz://${feed}`, index: 2, updated: true });
    expect(buildAgentOutcome([{ operation: OPERATIONS.SWARM_PUBLISH, status: 'succeeded', effect: 'changed', publication: stable }], 'completed').detail)
      .toContain(`stable address bzz://${feed} now points to this version`);
    const stale = normalizePublicationReceipt({ ...base, public: true, reference: 'b'.repeat(64), bzzUrl: `bzz://${'b'.repeat(64)}`,
      stableAddress: { name: 'site', owner: `0x${'1'.repeat(40)}`, updated: false, error: 'locked' } });
    expect(buildAgentOutcome([{ operation: OPERATIONS.SWARM_PUBLISH, status: 'succeeded', effect: 'changed', publication: stale }], 'completed').detail)
      .toContain('The stable address was not updated.');
  });

  test('projects verified Swarm publications without local paths and recovers in-flight work', () => {
    const publication = normalizePublicationReceipt({
      publicationId: `swarm_pub_${'a'.repeat(24)}`,
      state: 'completed',
      applicationState: 'applied',
      kind: 'folder',
      name: 'My site',
      public: true,
      progress: 100,
      reference: 'b'.repeat(64),
      bzzUrl: `bzz://${'b'.repeat(64)}`,
      verified: true,
      sourcePath: '/Users/private/My site',
    });
    expect(publication).toEqual({
      publicationId: `swarm_pub_${'a'.repeat(24)}`,
      state: 'completed',
      applicationState: 'applied',
      kind: 'folder',
      name: 'My site',
      target: 'public',
      public: true,
      progress: 100,
      reference: 'b'.repeat(64),
      bzzUrl: `bzz://${'b'.repeat(64)}`,
      verified: true,
    });
    expect(JSON.stringify(publication)).not.toContain('/Users/private');
    expect(activityProgress(OPERATIONS.SWARM_PUBLISH, { publication })).toMatchObject({
      label: 'Published My site to Swarm',
      effect: 'changed',
    });
    expect(
      buildAgentOutcome(
        [
          {
            operation: OPERATIONS.SWARM_PUBLISH,
            status: 'succeeded',
            effect: 'changed',
            publication,
          },
        ],
        'completed'
      )
    ).toMatchObject({
      verification: 'swarm_publication_verified',
      headline: 'Published and verified on Swarm',
      publication,
    });

    const inFlight = {
      ...publication,
      state: 'uploading',
      applicationState: 'possibly_applied',
      progress: 30,
      verified: undefined,
      reference: undefined,
      bzzUrl: undefined,
    };
    const recovery = buildAgentOutcome(
      [
        {
          operation: OPERATIONS.SWARM_PUBLISH,
          status: 'succeeded',
          effect: 'changed',
          publication: inFlight,
        },
      ],
      'failed',
      {
        code: 'PROVIDER_ERROR',
        providerFailure: { category: 'connection', recovery: 'transient' },
        retryCount: 2,
      }
    );
    expect(recovery).toMatchObject({
      verification: 'swarm_publication_unresolved',
      retrySafety: 'review',
      publication: expect.objectContaining({ state: 'uploading' }),
    });
  });

  test('describes inline Swarm data as text rather than as a file', () => {
    const publication = normalizePublicationReceipt({
      publicationId: `swarm_pub_${'c'.repeat(24)}`,
      state: 'completed',
      applicationState: 'applied',
      kind: 'text',
      name: 'Text',
      public: true,
      reference: 'd'.repeat(64),
      bzzUrl: `bzz://${'d'.repeat(64)}`,
      verified: true,
    });

    expect(activityProgress(OPERATIONS.SWARM_PUBLISH, { publication })).toMatchObject({
      intent: 'Checking text',
      label: 'Published text to Swarm',
    });
    const outcome = buildAgentOutcome(
      [{ operation: OPERATIONS.SWARM_PUBLISH, status: 'succeeded', publication }],
      'completed'
    );
    expect(outcome.detail).toContain('Freedom published the text');
    expect(outcome.detail).not.toContain('“Text”');
    expect(outcome.detail).not.toContain('.txt');
  });
});


test.each([
  ['moved', 'Scrolled the current page', 'changed'],
  ['boundary', 'Scroll boundary reached', 'observed'],
  ['no_movement', 'Scroll did not move the page or container', 'changed'],
])('scroll receipts describe %s without inventing movement', (outcome, label, effect) => {
  const receipt = createToolReceipt(OPERATIONS.SCROLL, { envelope: { ok: true, result: { outcome } } });
  expect(activityProgress(OPERATIONS.SCROLL, receipt)).toMatchObject({ label, effect });
});


test('mixed successful inspections and a failed command do not claim command completion', () => {
  const activity = [
    { operation: 'workspace_history', status: 'succeeded', workspace: {
      kind: 'history', command: 'Project history: diff', workingDirectory: '.', backend: 'freedom-workspace-files',
      state: 'completed', history: { action: 'diff', source: 'repository' }, sideEffects: 'none',
    } },
    { operation: 'bash', status: 'failed', workspace: {
      kind: 'command', command: 'git diff', workingDirectory: '.', backend: 'unavailable', state: 'failed', sideEffects: 'unknown',
    } },
  ];
  expect(activityProgress('workspace_history', { workspace: activity[0].workspace }).label).toBe('Read file changes');
  expect(buildAgentOutcome(activity, 'completed')).toMatchObject({
    tone: 'caution', headline: 'Project operation did not complete',
  });
});

test('listing saved servers reports project work, not browser use', () => {
  expect(activityProgress('workspace_server', { workspace: { kind: 'process', command: 'List saved development servers', workingDirectory: '.', backend: 'freedom-workspace-servers', state: 'completed', sideEffects: 'none' } })).toMatchObject({ label: 'Checked saved project servers' });
});

test('browser helper summaries use host action receipts without labelling their work read-only', () => {
  const receipt = { taskId: 'delegate_' + 'a'.repeat(24), title: 'Browse', state: 'cancelled', mode: 'browser', tabIds: ['tab_child'], browserPending: true,
    browserActions: [{ operation: 'browser_click', status: 'succeeded', origin: 'https://example.com', pageTitle: 'Example' }] };
  const item = { operation: 'delegate_task', status: 'failed', subagent: receipt };
  const stopped = buildAgentOutcome([item], 'cancelled');
  expect(stopped.detail).toContain('Browser helpers recorded 1 page operation');
  expect(stopped.detail).toContain('still settling');
  expect(stopped.detail).not.toContain('Read-only');
  expect(stopped.counts.changed).toBeGreaterThan(0);
  const empty = buildAgentOutcome([{ ...item, subagent: { ...receipt, state: 'completed', browserActions: [], browserPending: false } }], 'completed');
  expect(empty.verification).toBe('delegated_report');
  expect(empty.detail).not.toContain('Read-only');
});

test('browser helper receipt persistence bounds metadata and does not retain raw page output', () => {
  const { normalizeSubagentReceipt } = require('./subagent-receipt');
  const value = normalizeSubagentReceipt({ taskId: 'delegate_' + 'b'.repeat(24), title: 'Browse', state: 'completed', mode: 'browser',
    tabIds: ['tab_child', '../other', 'tab_child'], browserActions: [
      { operation: 'browser_snapshot', status: 'succeeded', origin: 'https://example.com/path?secret=not-retained', pageTitle: 'A\nB', raw: 'not-retained' },
      { operation: 'node_request', status: 'succeeded' },
    ] });
  expect(value.tabIds).toEqual(['tab_child']);
  expect(value.browserActions).toEqual([{ operation: 'browser_snapshot', status: 'succeeded', origin: 'https://example.com', pageTitle: 'A B' }]);
  expect(JSON.stringify(value)).not.toContain('not-retained');
});


test('saved report retrieval is historical evidence, not a browser observation', () => {
  const item = { operation: 'helper_reports', status: 'succeeded', ...activityProgress('helper_reports') };
  expect(item.label).toBe('Read saved helper reports');
  expect(buildAgentOutcome([item], 'completed')).toMatchObject({ verification: 'historical_report', tone: 'neutral' });
});

test('does not claim recovery when opening a page succeeds but its final read fails', () => {
  const result = buildAgentOutcome([
    { operation: OPERATIONS.CREATE_TAB, status: 'succeeded', effect: 'changed', pageId: 'new_tab', origin: 'https://en.wikipedia.org' },
    { operation: OPERATIONS.SNAPSHOT, status: 'failed', effect: 'observed', pageId: 'new_tab', errorCode: 'OBSERVATION_REQUIRED' },
  ], 'completed');
  expect(result.detail).not.toContain('recovered');
  expect(result.detail).toContain('1 browser action did not complete successfully');
});


test('a declined approval is reported as declined, not as an uncertain browser outcome (#845)', () => {
  const typed = { operation: OPERATIONS.TYPE, status: 'succeeded', effect: 'changed', pageId: 'page' };
  const read = { operation: OPERATIONS.SNAPSHOT, status: 'succeeded', effect: 'observed', pageId: 'page' };
  const submit = { operation: OPERATIONS.CLICK, status: 'failed', effect: 'changed', pageId: 'page',
    errorCode: ERROR_CODES.USER_CANCELLED, approval: 'declined' };
  const result = buildAgentOutcome([typed, read, submit], 'completed');
  expect(result.notice).toEqual({ tone: 'neutral', headline: 'Browser action declined',
    detail: 'You declined an action, so it did not run.' });
  // The notice carries the decline; the detail does not repeat it.
  expect(result.detail).not.toContain('declined');
  // Without the notice (an uncertain action outranks it) the detail still says so.
  const uncertain = { operation: OPERATIONS.CLICK, status: 'failed', effect: 'changed', pageId: 'other',
    errorCode: ERROR_CODES.INTERNAL_ERROR };
  expect(buildAgentOutcome([typed, read, submit, uncertain], 'completed').detail)
    .toContain('1 browser action was declined by the user');
  // The model retrying the declined click is refused without a new prompt
  // (origin-scoped-controller's declinedActions); it is the same declined action.
  const retry = { ...submit, repeatsDecline: true };
  expect(buildAgentOutcome([typed, read, submit, retry], 'completed').notice).toEqual({ tone: 'neutral',
    headline: 'Browser action declined', detail: 'You declined an action, so it did not run.' });
  // No prompt was shown for the retry, so it is not a second approval either,
  // even when a caution notice outranks the declined one and the detail says so.
  const withRetry = buildAgentOutcome([typed, read, submit, retry, uncertain], 'completed');
  expect(withRetry.counts.approvals).toMatchObject({ requested: 1, declined: 1 });
  expect(withRetry.detail).toContain('1 browser action was declined by the user');
  // A retry whose decline was in an earlier turn still counts, once.
  expect(buildAgentOutcome([retry, retry, uncertain], 'completed').counts.approvals)
    .toMatchObject({ requested: 1, declined: 1 });
  expect(buildAgentOutcome([typed, read, submit, { ...submit, operation: OPERATIONS.TYPE }], 'completed').notice)
    .toMatchObject({ headline: 'Browser actions declined', detail: 'You declined 2 actions, so they did not run.' });
  // Withdrawn approvals did not run either, but the user did not decline them.
  expect(buildAgentOutcome([typed, read, { ...submit, approval: 'withdrawn' }], 'completed').notice).toBeUndefined();
  // Cancelling an action the user had approved can still leave effects behind.
  expect(buildAgentOutcome([typed, read, { ...submit, approval: 'approved' }], 'completed').notice.headline)
    .toBe('Browser action outcome uncertain');
  // A declined non-browser approval is not a browser action.
  expect(buildAgentOutcome([{ operation: 'request_permissions', status: 'failed', approval: 'declined',
    errorCode: ERROR_CODES.USER_CANCELLED }], 'completed').notice).toBeUndefined();
});

test('only unresolved browser effects receive an attention notice; verification remains intact', () => {
  const opened = { operation: OPERATIONS.CREATE_TAB, status: 'succeeded', pageId: 'page' };
  expect(buildAgentOutcome([opened], 'completed')).toMatchObject({ verification: 'actions_recorded', counts: { successful: 1 } });
  expect(buildAgentOutcome([opened], 'completed').notice).toBeUndefined();
  const failed = { operation: OPERATIONS.CLICK, status: 'failed', pageId: 'page', errorCode: 'INTERNAL_ERROR' };
  expect(buildAgentOutcome([opened, failed], 'completed').notice.headline).toBe('Browser action outcome uncertain');
  const read = { operation: OPERATIONS.SNAPSHOT, status: 'succeeded', pageId: 'other' };
  expect(buildAgentOutcome([opened, failed, read], 'completed').notice).toBeDefined();
  expect(buildAgentOutcome([opened, failed, { ...read, pageId: 'page' }], 'completed').notice).toBeUndefined();
  expect(buildAgentOutcome([opened, { ...failed, errorCode: 'OBSERVATION_REQUIRED' }], 'completed').notice).toBeUndefined();
  const helper = { operation: 'delegate_task', status: 'succeeded', subagent: {
    taskId: `delegate_${'b'.repeat(24)}`, title: 'Browse', state: 'completed', mode: 'browser', browserActions: [failed],
  } };
  expect(buildAgentOutcome([helper, { ...read, pageId: 'page' }], 'completed').notice).toBeUndefined();
});

test('a browser helper\'s declined action reads as declined, not as an uncertain outcome (#845)', () => {
  const { normalizeSubagentReceipt } = require('./subagent-receipt');
  const submit = { operation: OPERATIONS.CLICK, status: 'failed', pageId: 'tab_child', origin: 'https://shop.example',
    errorCode: ERROR_CODES.USER_CANCELLED, approval: 'declined' };
  const helper = (browserActions) => ({ operation: 'delegate_task', status: 'succeeded', subagent: {
    taskId: `delegate_${'c'.repeat(24)}`, title: 'Order', state: 'completed', mode: 'browser', browserActions } });
  expect(normalizeSubagentReceipt(helper([submit, { ...submit, repeatsDecline: true }]).subagent).browserActions)
    .toEqual([expect.objectContaining({ approval: 'declined' }),
      expect.objectContaining({ approval: 'declined', repeatsDecline: true })]);
  const declined = buildAgentOutcome([helper([submit, { ...submit, repeatsDecline: true }])], 'completed');
  expect(declined.notice).toEqual({ tone: 'neutral', headline: 'Browser action declined',
    detail: 'You declined an action, so it did not run.' });
  expect(buildAgentOutcome([helper([{ ...submit, approval: 'withdrawn' }])], 'completed').notice).toBeUndefined();
  // Without a recorded decline the stopped action is still uncertain.
  const { approval: _approval, ...stopped } = submit;
  expect(buildAgentOutcome([helper([stopped])], 'completed').notice.headline).toBe('Browser action outcome uncertain');
  // A helper's receipt never records an approval, so its declines stay out of
  // the approval counters too; the helper sentence reports them instead.
  const clicked = { operation: OPERATIONS.CLICK, status: 'succeeded', pageId: 'tab_child', origin: 'https://shop.example' };
  const uncertain = { ...stopped, errorCode: ERROR_CODES.INTERNAL_ERROR };
  const mixed = buildAgentOutcome([helper([clicked, submit, { ...submit, repeatsDecline: true }, uncertain])], 'completed');
  expect(mixed.notice.headline).toBe('Browser action outcome uncertain');
  expect(mixed.counts.approvals).toMatchObject({ requested: 0, approved: 0, declined: 0, withdrawn: 0 });
  expect(mixed.detail).not.toContain('declined by the user');
  expect(mixed.detail).toContain('You declined 1 of their actions, so it did not run.');
  // With the neutral notice showing, the decline is not repeated in the detail.
  expect(declined.detail).not.toContain('declined');
  // A parent-prompted decline is still counted alongside the helper's.
  const parentDecline = { ...submit, pageId: 'page' };
  expect(buildAgentOutcome([parentDecline, helper([submit, uncertain])], 'completed').counts.approvals)
    .toMatchObject({ requested: 1, declined: 1 });
  // A decline that crosses the boundary is one user decision: the parent's
  // refused retry of a helper's decline, or the helper's refused retry of the
  // parent's, is not told twice in the detail.
  const parentRetry = { ...submit, repeatsDecline: true };
  const parentRetried = buildAgentOutcome([helper([submit, uncertain]), parentRetry], 'completed');
  expect(parentRetried.counts.approvals).toMatchObject({ requested: 0, declined: 0 });
  expect(parentRetried.detail).not.toContain('declined by the user');
  expect(parentRetried.detail).toContain('You declined 1 of their actions, so it did not run.');
  const helperRetried = buildAgentOutcome([parentDecline, helper([{ ...submit, repeatsDecline: true }, uncertain])], 'completed');
  expect(helperRetried.counts.approvals).toMatchObject({ requested: 1, declined: 1 });
  expect(helperRetried.detail).not.toContain('of their actions');
  // Refused repeats on both sides of a decline from an earlier turn count once.
  const bothRetried = buildAgentOutcome([parentRetry, helper([{ ...submit, repeatsDecline: true }, uncertain])], 'completed');
  expect(bothRetried.counts.approvals).toMatchObject({ requested: 1, declined: 1 });
  expect(bothRetried.detail).not.toContain('of their actions');
  // A helper-only refused repeat from an earlier turn still reads once.
  expect(buildAgentOutcome([helper([{ ...submit, repeatsDecline: true }, uncertain])], 'completed').detail)
    .toContain('You declined 1 of their actions, so it did not run.');
  // Only a decline or withdrawal survives normalization, and only on a failed action.
  const [kept] = normalizeSubagentReceipt(helper([{ ...submit, status: 'succeeded', approval: 'approved' }]).subagent).browserActions;
  expect(kept.approval).toBeUndefined();
});

test('Markdown activity is an observation and names the source origin', () => {
  const progress = activityProgress(OPERATIONS.READ_MARKDOWN, { status: 'succeeded', origin: 'https://docs.example.test' });
  expect(progress).toMatchObject({ effect: 'observed' });
  expect(JSON.stringify(progress)).toContain('Markdown');
  expect(JSON.stringify(progress)).toContain('docs.example.test');
});

describe('swarm_storage (Codex on #1565)', () => {
  const { activityProgress, createToolReceipt } = require('./agent-progress');
  test('a status check is an observation, not a purchase; a buy is a change', () => {
    const status = activityProgress('swarm_storage', { storage: { action: 'status' } });
    expect(status).toMatchObject({ effect: 'observed', intent: 'Checking a Swarm storage purchase', label: 'Checked a Swarm storage purchase' });
    const receipt = createToolReceipt('swarm_storage', { envelope: { result: { action: 'status', state: 'none' } } });
    expect(receipt.storage).toEqual({ action: 'status', state: 'none' });
    expect(activityProgress('swarm_storage', receipt).effect).toBe('observed');
    expect(activityProgress('swarm_storage', { storage: { action: 'buy' } }).effect).toBe('changed');
    // An extension or a top-up says what it is, not "buy" (round 26 on #1571).
    // Its completed label too (round 27).
    expect(activityProgress('swarm_storage', { storage: { action: 'extend' } })).toMatchObject({ effect: 'changed', intent: 'Asking to extend Swarm storage', label: 'Asked about extending Swarm storage' });
    expect(activityProgress('swarm_storage', { storage: { action: 'deposit' } })).toMatchObject({ effect: 'changed', intent: 'Asking to top up the Swarm deposit', label: 'Asked about topping up the Swarm deposit' });
  });
});

describe('swarm_storage in a whole turn (round 3 on #1565)', () => {
  const { buildAgentOutcome } = require('./agent-progress');
  test('a buy then a status check is not a result checked in the browser', () => {
    const outcome = buildAgentOutcome(
      [
        { operation: 'swarm_storage', status: 'succeeded', effect: 'changed', storage: { action: 'buy', state: 'awaiting_funds' } },
        { operation: 'swarm_storage', status: 'succeeded', effect: 'observed', storage: { action: 'status', state: 'awaiting_funds' } },
      ],
      'completed'
    );
    expect(outcome.headline).not.toBe('Result checked in the browser');
  });

  test('a status-only turn ends as an observation, not a browser change', () => {
    const outcome = buildAgentOutcome(
      [{ operation: 'swarm_storage', status: 'succeeded', effect: 'observed', storage: { action: 'status', state: 'none' } }],
      'completed'
    );
    expect(outcome.headline).not.toMatch(/Browser actions recorded|checked in the browser/);
  });
});

describe('a storage change between browser calls (round 4 on #1565)', () => {
  const { buildAgentOutcome } = require('./agent-progress');
  test('typing on tab 1, a storage buy, then a snapshot of tab 2 is not a checked result', () => {
    const outcome = buildAgentOutcome(
      [
        { operation: 'browser_type', status: 'succeeded', effect: 'changed', pageId: 'tab_1' },
        { operation: 'swarm_storage', status: 'succeeded', effect: 'changed', storage: { action: 'buy', state: 'awaiting_funds' } },
        { operation: 'browser_snapshot', status: 'succeeded', effect: 'observed', pageId: 'tab_2' },
      ],
      'completed'
    );
    expect(outcome.headline).not.toBe('Result checked in the browser');
  });
});
