'use strict';

const path = require('path');
const { withToolErrorRecovery } = require('./tool-error-recovery');
const { getBuiltInSkillResource, isBuiltInSkillResourcePath } = require('./builtin-skills');
const {
  MAX_WORKSPACE_DIRECTORY_ENTRIES,
  MAX_WORKSPACE_FIND_RESULTS,
  MAX_WORKSPACE_GREP_MATCHES,
} = require('./managed-workspace-controller');
const { loadPiSdk, validatePiSdk } = require('./pi-sdk');
const { trustBuiltInToolOverride } = require('./pi-trusted-tools');
const { VIRTUAL_AGENT_CWD } = require('./pi-virtual-paths');
const { validateHistoryRequest } = require('./workspace-history-policy');

const WORKSPACE_TOOL_NAMES = Object.freeze([
  'bash',
  'read',
  'write',
  'edit',
  'grep',
  'find',
  'ls',
  'request_permissions',
  'write_stdin',
  'workspace_preview',
  'workspace_server',
  'workspace_history',
]);
const READ_ONLY_WORKSPACE_OPERATIONS = new Set([
  'read',
  'grep',
  'find',
  'ls',
  'request_permissions',
]);
const MAX_MODEL_BASH_OUTPUT_BYTES = 48 * 1024;
// Pi's bash tool writes its full output to os.tmpdir()/pi-bash-<hex>.log (mode 0644,
// never deleted, path shown to the model) once it sees more than 50 KB or 2,000
// lines. Staying below both, with room for the notices added around the output,
// keeps every command result in memory only.
const MAX_MODEL_BASH_OUTPUT_LINES = 1_500;
const MAX_MODEL_READ_BYTES = 50 * 1024;
const MAX_MODEL_READ_LINES = 2_000;
const MAX_MODEL_DISCOVERY_OUTPUT_BYTES = 50 * 1024;
const WORKSPACE_POLICY_ERROR_CODES = new Set([
  'UNSAFE_GIT_CONFIGURATION',
  'WORKSPACE_CHANGED_DURING_VALIDATION',
  'WORKSPACE_HARDLINK_DENIED',
  'WORKSPACE_SPECIAL_FILE_DENIED',
  'WORKSPACE_VALIDATION_LIMIT',
  'EXTERNAL_GIT_METADATA_DENIED',
  'PROTECTED_PATH_MISSING',
  'INVALID_WORKSPACE',
  'WORKSPACE_WRITER_BUSY',
  'DELEGATED_PATH_DENIED',
  'INVALID_WORKSPACE_REQUEST',
  'WORKSPACE_EXECUTION_NOT_ENABLED',
  'WORKSPACE_EXECUTION_PLATFORM_UNAVAILABLE',
  'WORKSPACE_FILE_UNSAFE',
  'WORKSPACE_POLICY_FAILED',
  'WORKSPACE_PREVIEW_NETWORK_REQUIRED',
  'WORKSPACE_PROTECTED_PATH',
  'WORKSPACE_RUNTIME_UNAVAILABLE',
  'WORKSPACE_SANDBOX_DENIED',
]);
const WORKSPACE_ERROR_MESSAGES = Object.freeze({
  WINDOWS_FULL_NETWORK_PERMISSION_REQUIRED: 'Windows commands require explicit full-network permission. Call request_permissions with network: full, the exact command and workingDirectory; built-in file tools remain available.',
  WORKSPACE_WRITER_BUSY: 'A helper owns a conflicting file or a file operation is still running. Edit a different unassigned file, or wait and re-read before editing. Commands and history operations must wait for all editing helpers and pending writes.',
  DELEGATED_PATH_DENIED: 'This file is outside the delegated file list. Return to the parent to revise the assignment; do not work around it.',
  UNSAFE_GIT_CONFIGURATION: 'Project Git configuration is incompatible with the workspace sandbox. Additional editing permission does not resolve this.',
  WORKSPACE_CHANGED_DURING_VALIDATION: 'The project changed while Freedom was checking its filesystem. Wait for changes to settle before retrying; editing permission is not required.',
  WORKSPACE_HARDLINK_DENIED: 'Project hardlinks could not be safely contained within the workspace.',
  WORKSPACE_SPECIAL_FILE_DENIED: 'The project contains a socket, device or another unsupported special file.',
  WORKSPACE_VALIDATION_LIMIT: 'The project exceeds the filesystem validation limit.',
  EXTERNAL_GIT_METADATA_DENIED: 'This project uses Git metadata outside its granted folder, which this workspace integration does not support.',
  PROTECTED_PATH_MISSING: 'Required protected workspace metadata is unavailable.',
  INVALID_WORKSPACE: 'The project root or working directory is unavailable or unsupported.',
  WORKSPACE_POLICY_FAILED: 'Freedom could not establish the workspace sandbox.',
  PROJECT_RECONNECT_REQUIRED: 'Reconnect the project from its menu before using project tools.',
  PROJECT_READ_ONLY: 'The project is read-only. Request editing access through request_permissions before retrying.',
  PROJECT_WRITE_DECLINED: 'The user declined project editing access. Leave the project read-only.',
  PROJECT_UNAVAILABLE: 'This conversation has no attached project.',
  PROJECT_ACCESS_INVALID: 'The project access request is invalid or expired.',
  PROJECT_IN_USE: 'This project overlaps another conversation open for editing.',
  PROJECT_CHANGED: 'The project folder changed or became unavailable. Reconnect it before continuing.',
  WORKSPACE_DIFF_UNAVAILABLE: 'A bounded text diff is unavailable. Read accessible file contents and explain this limitation, or ask the user to review the diff in their Git client. Editing access does not solve this limitation.',
  WORKSPACE_HISTORY_CHANGED: 'The file changed or has not been read yet. Read its current contents and reconsider the edit before writing.',
  INVALID_WORKSPACE_REQUEST: 'The workspace request is invalid',
  EXECUTABLE_ACCESS_DECLINED: 'The user did not grant access to the requested executables',
  EXECUTABLE_ACCESS_PLATFORM_UNAVAILABLE:
    'Approved executable access is unavailable on this platform',
  EXECUTABLE_RESOLUTION_FAILED: 'Freedom could not resolve the requested executables',
  EXECUTABLE_SCOPE_TOO_BROAD: 'Freedom refused an executable with an unsafe package boundary',
  EXECUTABLE_ROOT_WRITABLE: 'This executable lives inside the project folder, which commands can write, so Freedom cannot approve it as a trusted package. Run the script with an interpreter installed outside the project (for example node with the script path), or ask the user to install the tool outside the project.',
  COMMAND_PERMISSION_DECLINED: 'The user did not grant the requested command permissions',
  COMMAND_PERMISSION_PREPARATION_FAILED:
    'Freedom could not prepare the requested command permissions',
  INVALID_COMMAND_PERMISSION_GRANT: 'Freedom refused an invalid command permission grant',
  INVALID_CAPABILITY_REQUEST: 'The requested command permissions are invalid',
  INVALID_EXECUTABLE_GRANT: 'Freedom refused an invalid executable grant',
  INVALID_EXECUTABLE_REQUEST: 'The executable permission request is invalid',
  NETWORK_PERMISSION_UNAVAILABLE: 'Direct network permission is unavailable in this build',
  UNSUPPORTED_CAPABILITY_COMBINATION:
    'Freedom refused an unsupported combination of command permissions',
  UNSUPPORTED_WORKSPACE_CAPABILITY:
    'Freedom cannot enforce one of the requested workspace permissions',
  UNTRUSTED_CAPABILITY_AUTHORITY: 'Freedom refused untrusted workspace authority',
  WORKSPACE_COMMAND_CANCELLED: 'The workspace command was stopped',
  WORKSPACE_COMMAND_FAILED: 'The workspace command exited unsuccessfully',
  WORKSPACE_AUDIT_FINDINGS: 'The npm audit completed with reported vulnerabilities. Inspect the advisory output and propose compatible project-local fixes. A nonzero audit exit status can indicate findings rather than an execution failure.',
  COMMAND_REVIEW_STALE: 'Project evidence changed after approval. Call request_permissions again for this exact command and directory before retrying.',
  WORKSPACE_COMMAND_NOT_FOUND: 'A required command is not available in this workspace shell; it may be installed but not exposed here',
  WORKSPACE_COMMAND_TIMED_OUT: 'The workspace command timed out',
  WORKSPACE_PROCESS_INPUT_UNAVAILABLE: 'The workspace process is not accepting input',
  WORKSPACE_PROCESS_LIMIT_REACHED: 'Too many workspace commands are still running',
  WORKSPACE_PROCESS_NOT_FOUND: 'The workspace process is no longer available',
  INVALID_WORKSPACE_PROCESS_REQUEST: 'The workspace process request is invalid',
  WORKSPACE_PREVIEW_NETWORK_REQUIRED:
    'A managed server preview requires explicit network permission for its launch command',
  WORKSPACE_PREVIEW_UNAVAILABLE: 'The requested workspace preview is unavailable',
  WORKSPACE_PREVIEW_UNSAFE: 'Freedom blocked an unsafe workspace preview request',
  WORKSPACE_PREVIEW_TOO_LARGE: 'The workspace preview exceeded its bounded size limit',
  WORKSPACE_EXECUTION_FAILED: 'Freedom could not start the workspace command',
  WORKSPACE_STARTUP_BUSY:
    'Windows project protection is busy starting another command. This operation did not start; retry it shortly.',
  WORKSPACE_STARTUP_TIMEOUT:
    'Project protection did not become ready in time. The operation may have started; inspect current files before retrying.',
  WORKSPACE_FILE_OPERATION_TIMEOUT:
    'The project file operation timed out after it started. Inspect the file before retrying.',
  WORKSPACE_FILE_TOO_LARGE: 'The requested workspace file exceeds the supported size limit',
  WORKSPACE_FILE_UNAVAILABLE: 'The requested workspace file could not be accessed',
  WORKSPACE_FILE_UNSAFE: 'The requested workspace path is unsafe',
  WORKSPACE_OPERATION_CANCELLED: 'The workspace operation was stopped',
  WORKSPACE_PATH_NOT_FOUND: 'The requested workspace path does not exist',
  WORKSPACE_PATH_TYPE_MISMATCH: 'The requested workspace path has the wrong file type',
  WORKSPACE_PROTECTED_PATH: 'The requested workspace path is protected',
  WORKSPACE_SANDBOX_DENIED: 'Freedom denied the command before it entered the workspace sandbox',
  WORKSPACE_WRITE_FAILED: 'Freedom could not write the requested workspace file',
});

function decisionApproved(value) {
  return value === 'approved' || value?.status === 'approved';
}

function safeWorkspaceError(error, options = {}) {
  const safeCodes = new Set([
    ...WORKSPACE_POLICY_ERROR_CODES,
    'INVALID_WORKSPACE_REQUEST',
    'EXECUTABLE_ACCESS_DECLINED',
    'EXECUTABLE_ACCESS_PLATFORM_UNAVAILABLE',
    'EXECUTABLE_RESOLUTION_FAILED',
    'EXECUTABLE_INTERPRETER_UNAVAILABLE',
    'EXECUTABLE_INTERPRETER_UNSUPPORTED',
    'EXECUTABLE_SCOPE_TOO_BROAD',
    'EXECUTABLE_ROOT_WRITABLE',
    'COMMAND_PERMISSION_DECLINED',
    'COMMAND_PERMISSION_PREPARATION_FAILED',
    'INVALID_COMMAND_PERMISSION_GRANT',
    'INVALID_EXECUTABLE_GRANT',
    'INVALID_EXECUTABLE_REQUEST',
    'PROJECT_RECONNECT_REQUIRED',
    'PROJECT_READ_ONLY',
    'PROJECT_WRITE_DECLINED',
    'PROJECT_UNAVAILABLE',
    'PROJECT_ACCESS_INVALID',
    'PROJECT_IN_USE',
    'PROJECT_CHANGED',
    'WORKSPACE_HISTORY_CHANGED',
    'WORKSPACE_DIFF_UNAVAILABLE',
    'WORKSPACE_HISTORY_BUSY',
    'WORKSPACE_CAPABILITY_DETECTION_FAILED',
    'WORKSPACE_DIRECTORY_UNAVAILABLE',
    'WORKSPACE_EXECUTION_FAILED',
    'WORKSPACE_STARTUP_BUSY',
    'WORKSPACE_STARTUP_TIMEOUT',
    'WORKSPACE_FILE_OPERATION_TIMEOUT',
    'WORKSPACE_EXECUTION_NOT_ENABLED',
    'WORKSPACE_EXECUTION_PLATFORM_UNAVAILABLE',
    'WORKSPACE_EXECUTION_DECLINED',
    'WORKSPACE_ENABLE_FAILED',
    'WORKSPACE_COMMAND_CANCELLED',
    'WORKSPACE_COMMAND_FAILED',
    'WORKSPACE_AUDIT_FINDINGS',
    'COMMAND_REVIEW_STALE',
    'WORKSPACE_COMMAND_NOT_FOUND',
    'WORKSPACE_COMMAND_TIMED_OUT',
    'WORKSPACE_PROCESS_INPUT_UNAVAILABLE',
    'WORKSPACE_PROCESS_LIMIT_REACHED',
    'WORKSPACE_PROCESS_NOT_FOUND',
    'INVALID_WORKSPACE_PROCESS_REQUEST',
    'WORKSPACE_FILE_TOO_LARGE',
    'WORKSPACE_FILE_UNAVAILABLE',
    'WORKSPACE_FILE_UNSAFE',
    'WORKSPACE_OPERATION_CANCELLED',
    'WORKSPACE_PATH_NOT_FOUND',
    'WORKSPACE_PATH_TYPE_MISMATCH',
    'WORKSPACE_POLICY_FAILED',
    'WORKSPACE_PREVIEW_UNAVAILABLE',
    'WORKSPACE_PREVIEW_UNSAFE',
    'WORKSPACE_PREVIEW_TOO_LARGE',
    'WORKSPACE_PREVIEW_NETWORK_REQUIRED',
    'WINDOWS_FULL_NETWORK_PERMISSION_REQUIRED',
    'WORKSPACE_PROTECTED_PATH',
    'WORKSPACE_RUNTIME_UNAVAILABLE',
    'WORKSPACE_SANDBOX_DENIED',
    'WORKSPACE_WRITE_FAILED',
    'INVALID_CAPABILITY_REQUEST',
    'NETWORK_PERMISSION_UNAVAILABLE',
    'UNSUPPORTED_CAPABILITY_COMBINATION',
    'UNSUPPORTED_WORKSPACE_CAPABILITY',
    'UNTRUSTED_CAPABILITY_AUTHORITY',
    'ELECTRON_RUNTIME_PLATFORM_UNAVAILABLE',
    'ELECTRON_MAIN_PROCESS_REQUIRED',
    'ELECTRON_EXECUTABLE_UNAVAILABLE',
    'ELECTRON_BUNDLE_UNAVAILABLE',
    'ELECTRON_NODE_RUNTIME_UNAVAILABLE',
  ]);
  let code = safeCodes.has(error?.code) ? error.code : 'WORKSPACE_EXECUTION_FAILED';
  const receipt = options.receipt;
  if (['bash', 'write_stdin'].includes(options.operation) && receipt) {
    if (safeCodes.has(error?.code)) code = error.code;
    else if (safeCodes.has(receipt.error?.code)) code = receipt.error.code;
    else if (receipt.state === 'sandbox_denied') code = 'WORKSPACE_SANDBOX_DENIED';
    else if (receipt.state === 'timed_out') code = 'WORKSPACE_COMMAND_TIMED_OUT';
    else if (receipt.state === 'cancelled') code = 'WORKSPACE_COMMAND_CANCELLED';
    else if (receipt.state === 'failed' && receipt.exitCode === 127) {
      code = 'WORKSPACE_COMMAND_NOT_FOUND';
    } else if (receipt.state === 'failed') code = 'WORKSPACE_COMMAND_FAILED';
  }
  if (code === 'WORKSPACE_COMMAND_FAILED' && receipt?.exitCode === 1 && /^npm audit --json$/.test(receipt.command || '')) {
    try {
      const report = JSON.parse(options.commandOutput || '');
      if (!report.error && Number.isInteger(report.metadata?.vulnerabilities?.total) && report.metadata.vulnerabilities.total > 0) code = 'WORKSPACE_AUDIT_FINDINGS';
    } catch { /* Incomplete or non-audit output remains an execution failure. */ }
  }
  const message =
    WORKSPACE_ERROR_MESSAGES[code] ||
    (typeof error?.message === 'string' &&
    error.message &&
    !error.message.includes('/') &&
    !error.message.includes('\\')
      ? error.message.slice(0, 512)
      : 'Freedom could not complete the operation inside the managed workspace');
  // Only captured command output may accompany an execution failure. Infrastructure
  // exceptions still use the fixed safe message; never forward their raw messages.
  const output =
    ['bash', 'write_stdin'].includes(options.operation) &&
    [
      'WORKSPACE_COMMAND_FAILED',
      'WORKSPACE_AUDIT_FINDINGS',
      'WORKSPACE_COMMAND_NOT_FOUND',
      'WORKSPACE_COMMAND_TIMED_OUT',
      'WORKSPACE_COMMAND_CANCELLED',
    ].includes(code)
      ? boundedBashOutput({ stdout: options.commandOutput || '' }).toString('utf8')
      : '';
  const recovery = code === 'WORKSPACE_COMMAND_NOT_FOUND'
    ? '\n\nNext: call request_permissions with the required executable names, the exact failed command, and the same workingDirectory. Freedom will check its supported installed command environment and request access where needed. Resolve this before retrying or switching to another download/install method. Exit 127 does not prove software is absent from this computer. Do not guess host paths or treat a stopped/declined permission request as permission to use an alternative.'
    : '';
  const safe = new Error(`[${code}] ${message}${recovery}${output ? `\n\n${output}` : ''}`);
  safe.code = code;
  return safe;
}

function notify(listener, value) {
  if (typeof listener !== 'function') return;
  try {
    listener(Object.freeze(value));
  } catch {
    // Workspace enforcement and tool completion cannot depend on an observer.
  }
}

function combinedAbortSignal(...signals) {
  const active = signals.filter((signal) => signal?.addEventListener);
  if (!active.length) return { signal: undefined, dispose: () => {} };
  if (active.length === 1) return { signal: active[0], dispose: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const signal of active) {
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) controller.abort();
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const signal of active) signal.removeEventListener?.('abort', abort);
    },
  };
}

function virtualPathToWorkspaceRelative(filePath, options = {}) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) {
    const error = new Error('A workspace-relative path is required');
    error.code = 'INVALID_WORKSPACE_REQUEST';
    throw error;
  }
  const resolved = path.resolve(filePath);
  const relative = path.relative(path.resolve(VIRTUAL_AGENT_CWD), resolved);
  if (relative === '' && options.allowRoot === true) return '.';
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    const error = new Error('The path must remain inside the managed workspace');
    error.code = 'INVALID_WORKSPACE_REQUEST';
    throw error;
  }
  return relative.split(path.sep).join('/');
}

// Paths are taken as written, like Pi's write and edit: a leading `@` is part of
// the name (`@types/global.d.ts`), so every tool and label names the same file.
function resolveVirtualToolPath(filePath) {
  return path.resolve(VIRTUAL_AGENT_CWD, filePath);
}

function modelPathLabel(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) {
    return 'requested path';
  }
  try {
    return virtualPathToWorkspaceRelative(resolveVirtualToolPath(filePath), { allowRoot: true });
  } catch {
    return 'requested path';
  }
}

function isSkillReadPath(filePath) {
  return (
    typeof filePath === 'string' && isBuiltInSkillResourcePath(resolveVirtualToolPath(filePath))
  );
}

function workspaceAction(operation, params = {}) {
  if (operation === 'bash') {
    const command = typeof params.command === 'string' ? params.command : '';
    // eslint-disable-next-line no-control-regex
    const summary = command.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    return summary.length > 160 ? `${summary.slice(0, 157)}…` : summary || 'shell command';
  }
  if (operation === 'write_stdin') {
    const id = typeof params.session_id === 'string' ? params.session_id.slice(-8) : 'process';
    return params.terminate === true ? `Stop process ${id}` : `Check process ${id}`;
  }
  const target = modelPathLabel(params.path || '.');
  if (operation === 'grep') {
    const pattern = typeof params.pattern === 'string' ? params.pattern.slice(0, 120) : 'pattern';
    return `Search for ${pattern} in ${target}`;
  }
  if (operation === 'find') {
    const pattern = typeof params.pattern === 'string' ? params.pattern.slice(0, 120) : 'pattern';
    return `Find ${pattern} in ${target}`;
  }
  if (operation === 'ls') return `List ${target}`;
  if (operation === 'request_permissions') {
    if (params.project === 'write') return 'Allow editing this project';
    const names = Array.isArray(params.executables) ? params.executables.slice(0, 16) : [];
    return `Use ${names.join(', ') || 'requested executables'}`;
  }
  if (operation === 'workspace_server') {
    return params.action === 'list' ? 'List saved development servers' :
      params.action === 'reattach' ? 'Reopen server preview' : 'Restart saved development server';
  }
  if (operation === 'workspace_preview') {
    return params.processId ? 'Preview managed server' : `Preview ${target}`;
  }
  const verb = { read: 'Read', write: 'Write', edit: 'Edit' }[operation] || 'Access';
  return `${verb} ${target}`;
}

function workspaceOperationKind(operation) {
  return {
    bash: 'command',
    read: 'file_read',
    write: 'file_write',
    edit: 'file_edit',
    grep: 'file_search',
    find: 'file_find',
    ls: 'directory_list',
    request_permissions: 'permission',
    write_stdin: 'process',
    workspace_preview: 'static_preview',
    workspace_server: 'process',
  }[operation];
}

function assertBrowserEnvelope(envelope) {
  if (envelope?.ok === true) return envelope;
  const error = new Error('Freedom could not open the workspace preview tab');
  error.code = 'WORKSPACE_PREVIEW_UNAVAILABLE';
  throw error;
}

function createWorkspaceHistoryTool(sdk, options) {
  return sdk.defineTool({
    name: 'workspace_history', label: 'Review project history',
    description: 'Inspect project Git history. Load the workspace-history skill first. Workflow: status to identify workspaceKind and changed paths; review each selected exact file path and assess its returned contents; checkpoint (managed) or commit (authorized external project) with those returned reviewIds AND a short label. Reading, writing and diffing do not create review tokens. Proactively checkpoint meaningful managed milestones; commit external changes only when authorized. Diff requires one exact file path, not a directory. Status, diff and review work with read-only access; use these instead of shell Git. For interrupted external commits, inspect recovery then recover with its fresh token and resolution automatic. Ask in chat if intent is ambiguous; keep_current with a reason only archives the old record. No unreviewed snapshots or remote operations.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'review', 'exclude', 'include', 'commit', 'checkpoint', 'recovery', 'recover'] },
        path: { type: 'string', minLength: 1, maxLength: 1024, description: 'Required for diff/review/exclude/include. One exact project-relative file, e.g. index.html; not "." or a directory.' },
        reason: { type: 'string', minLength: 1, maxLength: 160 },
        label: { type: 'string', minLength: 1, maxLength: 80, description: 'Required for checkpoint/commit: a short meaningful commit message.' },
        token: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        resolution: { type: 'string', enum: ['automatic', 'keep_current'] },
        reviewIds: { type: 'array', minItems: 1, maxItems: 200, uniqueItems: true, items: { type: 'string', pattern: '^review_[a-f0-9]{32}$' }, description: 'Required for checkpoint/commit. Use only reviewId values returned by review in this conversation, after assessing each revision. Never invent IDs.' },
      }, required: ['action'],
      oneOf: [
        { properties: { action: { enum: ['status', 'recovery'] } } },
        { properties: { action: { enum: ['diff', 'review'] } }, required: ['path'] },
        { properties: { action: { enum: ['exclude', 'include'] } }, required: ['path', 'reason'] },
        { properties: { action: { enum: ['commit', 'checkpoint'] } }, required: ['reviewIds', 'label'] },
        { properties: { action: { enum: ['recover'] }, resolution: { enum: ['automatic'] } }, required: ['token'] },
        { properties: { action: { enum: ['recover'] }, resolution: { enum: ['keep_current'] } }, required: ['token', 'resolution', 'reason'] },
      ],
    },
    executionMode: 'sequential',
    execute: async (toolCallId, params, signal) => {
      params ??= {};
      const operation = 'workspace_history';
      const abort = combinedAbortSignal(signal, options.getRunSignal?.());
      let receipt;
      try {
        if (abort.signal?.aborted) throw new Error('Stopped');
        validateHistoryRequest(params);
        await ensureWorkspaceEnabled(options, operation, toolCallId, abort.signal);
        notify(options.onToolPhase, { toolCallId, operation, phase: 'executing_operation' });
        const result = await options.controller.reviewWorkspaceHistory(options.conversationId, params, { signal: abort.signal });
        if (abort.signal?.aborted) throw new Error('Stopped');
        receipt = fileWorkspaceReceipt(options.controller, options.conversationId, operation, params, 'completed', {
          kind: 'history', command: `Project history: ${params.action}`,
          history: { action: params.action, source: 'repository',
            ...(params.action === 'recover' && { recoveryOutcome: result.recoveryOutcome }),
            ...(['commit', 'checkpoint'].includes(params.action) && { saved: result.saved, checkpointId: result.id }) },
        });
        notify(options.onToolOutcome, { toolCallId, operation, status: 'succeeded', workspace: receipt });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        // Preserve commit recovery instructions even if cancellation also arrived.
        let safe;
        if (error?.code === 'WORKSPACE_HISTORY_UNAVAILABLE') safe = error;
        else if (abort.signal?.aborted) safe = safeWorkspaceError({ code: 'WORKSPACE_OPERATION_CANCELLED' });
        else if (['WORKSPACE_HISTORY_INVALID_REQUEST', 'WORKSPACE_HISTORY_INVALID_PATH', 'WORKSPACE_HISTORY_REVIEW_REQUIRED'].includes(error?.code)) safe = error;
        else if (WORKSPACE_ERROR_MESSAGES[error?.code]) safe = safeWorkspaceError(error);
        else safe = Object.assign(new Error('Project Git operation unavailable or stopped. Check repository state before retrying; no automatic retry was attempted.'),
          { code: 'WORKSPACE_HISTORY_UNAVAILABLE' });
        receipt = fileWorkspaceReceipt(options.controller, options.conversationId, operation, params,
          abort.signal?.aborted ? 'cancelled' : 'failed', {
            kind: 'history', command: `Project history: ${params.action}`, history: { action: params.action, source: 'repository' },
          });
        notify(options.onToolOutcome, { toolCallId, operation, status: 'failed', errorCode: safe.code, workspace: receipt });
        throw safe;
      } finally { abort.dispose(); }
    },
  });
}

function createWorkspacePreviewTool(sdk, options) {
  const serverPreviewEnabled = options.serverPreviewEnabled === true;
  return sdk.defineTool({
    name: 'workspace_preview',
    label: 'Preview website',
    description: serverPreviewEnabled
      ? 'Open either a static workspace HTML path or a running managed server in a visible isolated Agent tab. For a server, pass the opaque processId returned by bash after launching it with previewPort and explicit full-network permission. Preview pages remain isolated from external network destinations.'
      : 'Open a workspace HTML file, or a directory containing index.html, in a visible isolated Agent tab. The preview reads current workspace files and has no external network access. Call again after edits to refresh it.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 1_024 },
        ...(serverPreviewEnabled && {
          processId: {
            type: 'string',
            pattern: '^workspace_process_[a-f0-9]{24}$',
          },
        }),
      },
      additionalProperties: false,
    },
    executionMode: 'sequential',
    execute: async (toolCallId, params = {}, signal) => {
      const operation = 'workspace_preview';
      const conflictingTargets = Boolean(params.processId && params.path);
      const toolParams = params.processId
        ? { processId: params.processId }
        : { path: params.path || '.' };
      const operationAbort = combinedAbortSignal(signal, options.getRunSignal?.());
      const operationSignal = operationAbort.signal;
      const operationPhase = (phase) =>
        notify(options.onToolPhase, { toolCallId, operation, phase });
      let receipt;
      try {
        if (conflictingTargets) {
          const invalid = new Error('Choose either a static path or a managed process preview');
          invalid.code = 'INVALID_WORKSPACE_REQUEST';
          throw invalid;
        }
        if (toolParams.processId && !serverPreviewEnabled) {
          const unavailable = new Error('Managed server previews are unavailable');
          unavailable.code = 'WORKSPACE_PREVIEW_UNAVAILABLE';
          throw unavailable;
        }
        if (operationSignal?.aborted) {
          const cancelled = new Error('The workspace operation was stopped');
          cancelled.code = 'WORKSPACE_OPERATION_CANCELLED';
          throw cancelled;
        }
        await ensureWorkspaceEnabled(options, operation, toolCallId, operationSignal);
        operationPhase('executing_operation');
        const preview = toolParams.processId
          ? options.previewController.createProcessPreview(
              options.conversationId,
              toolParams.processId
            )
          : await options.previewController.createPreview(
              options.conversationId,
              toolParams.path
            );
        if (operationSignal?.aborted) {
          const cancelled = new Error('The workspace operation was stopped');
          cancelled.code = 'WORKSPACE_OPERATION_CANCELLED';
          throw cancelled;
        }
        const opened = assertBrowserEnvelope(
          await options.scopedController.openWorkspacePreview(preview.url)
        );
        const pageId = opened.result?.tab?.tabId || opened.result?.activeTabId;
        receipt = fileWorkspaceReceipt(
          options.controller,
          options.conversationId,
          operation,
          toolParams,
          'completed',
          preview.kind === 'server'
            ? {
                kind: 'server_preview',
                command: `Preview server on port ${preview.port}`,
                backend: 'freedom-workspace-server-preview',
                networkPosture: 'full',
              }
            : {}
        );
        notify(options.onToolOutcome, {
          toolCallId,
          operation,
          status: 'succeeded',
          ...(pageId && { pageId }),
          workspace: receipt,
        });
        return {
          content: [
            {
              type: 'text',
              text:
                preview.kind === 'server'
                  ? `Opened the managed server preview on port ${preview.port} in an Agent tab.`
                  : `Opened the static preview for ${preview.entryPath} in an Agent tab.`,
            },
          ],
          details: {
            kind: preview.kind || 'static',
            entryPath: preview.entryPath,
            ...(preview.processId && { processId: preview.processId }),
            ...(Number.isSafeInteger(preview.port) && { port: preview.port }),
            ...(pageId && { pageId }),
          },
        };
      } catch (error) {
        const safe = safeWorkspaceError(error, { operation, receipt });
        receipt = failedWorkspaceReceipt(
          options.controller,
          options.conversationId,
          operation,
          toolParams,
          receipt,
          safe.code
        );
        notify(options.onToolOutcome, {
          toolCallId,
          operation,
          status: 'failed',
          errorCode: safe.code,
          workspace: receipt,
        });
        throw safe;
      } finally {
        operationAbort.dispose();
      }
    },
  });
}

function workspaceOperationIsReadOnly(operation) {
  return READ_ONLY_WORKSPACE_OPERATIONS.has(operation);
}

function fileWorkspaceReceipt(controller, conversationId, operation, params, state, result = {}) {
  const workspace = controller.getWorkspace(conversationId);
  return Object.freeze({
    ...(workspace?.workspaceId && { workspaceId: workspace.workspaceId }),
    kind: result.kind || workspaceOperationKind(operation),
    command: result.command || workspaceAction(operation, params),
    workingDirectory: '.',
    backend: result.backend || 'freedom-workspace-files',
    networkPosture: result.networkPosture === 'full' ? 'full' : 'none',
    state,
    stdoutTruncated: false,
    stderrTruncated: false,
    terminationGuarantee: 'not_applicable',
    sideEffects: workspaceOperationIsReadOnly(operation) ||
      (operation === 'workspace_history' && ['status', 'diff', 'review', 'recovery'].includes(params.action)) ? 'none' : 'unknown',
    survivorsPossible: false,
    completeDescendantTermination: true,
    ...(result.history && { history: result.history }),
    ...(Number.isSafeInteger(result.entryCount) && result.entryCount >= 0
      ? { entryCount: result.entryCount }
      : {}),
    ...(Number.isSafeInteger(result.resultCount) && result.resultCount >= 0
      ? { resultCount: result.resultCount }
      : {}),
    ...(Number.isSafeInteger(result.matchCount) && result.matchCount >= 0
      ? { matchCount: result.matchCount }
      : {}),
  });
}

function workspaceBashTemplate(template, options = {}) {
  return {
    ...template,
    description:
      'Execute a bash command inside the managed project workspace. Optionally select a workspace-relative working directory. Returns bounded stdout and stderr.',
    promptGuidelines: [
      ...(Array.isArray(template.promptGuidelines) ? template.promptGuidelines : []),
      'Use workingDirectory when the command must run in a workspace subdirectory. It must be relative to the project workspace.',
      'Run development servers in the foreground and continue the returned session with write_stdin. Command completion triggers process cleanup.',
    ],
    parameters: {
      ...template.parameters,
      properties: {
        ...template.parameters?.properties,
        workingDirectory: {
          type: 'string',
          minLength: 1,
          maxLength: 1_024,
          description: 'Workspace-relative working directory (optional; defaults to .)',
        },
        yield_time_ms: {
          type: 'number',
          minimum: 250,
          maximum: 30_000,
          description:
            'Wait before returning a session ID for a command that is still running (optional; defaults to 10000 ms)',
        },
        ...(options.serverPreviewEnabled === true && {
          restartServerId: {
            type: 'string', pattern: '^workspace_server_[a-f0-9]{24}$',
            description: 'Restart this saved server using its exact command, directory and port. Requires current permissions; stops the previous process before relaunch.',
          },
          previewPort: {
            type: 'integer',
            minimum: 1_024,
            maximum: 65_535,
            description:
              'Port declared before launch for a managed server preview. Requires full-network permission for this exact command.',
          },
        }),
      },
      additionalProperties: false,
    },
  };
}

function workspaceBashCwd(value = '.') {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 1_024 ||
    value.includes('\0') ||
    value.includes('\\') ||
    path.posix.isAbsolute(value)
  ) {
    const error = new Error('A safe workspace-relative working directory is required');
    error.code = 'INVALID_WORKSPACE_REQUEST';
    throw error;
  }
  const segments = value === '.' ? [] : value.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    const error = new Error('The working directory must remain inside the managed workspace');
    error.code = 'INVALID_WORKSPACE_REQUEST';
    throw error;
  }
  return segments.length ? path.join(VIRTUAL_AGENT_CWD, ...segments) : VIRTUAL_AGENT_CWD;
}

function workspacePreviewPort(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1_024 || value > 65_535) {
    const error = new Error('A valid managed server preview port is required');
    error.code = 'INVALID_WORKSPACE_PROCESS_REQUEST';
    throw error;
  }
  return value;
}

function failedWorkspaceReceipt(
  controller,
  conversationId,
  operation,
  params,
  existing,
  errorCode
) {
  if (existing) return existing;
  if (errorCode === 'WINDOWS_FULL_NETWORK_PERMISSION_REQUIRED') {
    const { networkPosture: _unavailableNetwork, ...receipt } = fileWorkspaceReceipt(
      controller, conversationId, operation, params, 'sandbox_denied', { backend: 'windows-elevated' });
    return Object.freeze({ ...receipt, sideEffects: 'none' });
  }
  if (errorCode === 'WORKSPACE_OPERATION_CANCELLED') {
    return fileWorkspaceReceipt(controller, conversationId, operation, params, 'cancelled');
  }
  return fileWorkspaceReceipt(
    controller,
    conversationId,
    operation,
    params,
    WORKSPACE_POLICY_ERROR_CODES.has(errorCode) ? 'sandbox_denied' : 'failed'
  );
}

function boundedBashOutput(receipt) {
  const output = `${receipt.stdout || ''}${receipt.stderr || ''}`;
  const buffer = Buffer.from(output, 'utf8');
  let tail = output;
  let notice = null;
  if (buffer.byteLength > MAX_MODEL_BASH_OUTPUT_BYTES) {
    tail = buffer.subarray(buffer.byteLength - MAX_MODEL_BASH_OUTPUT_BYTES).toString('utf8');
    notice = `the final ${MAX_MODEL_BASH_OUTPUT_BYTES} bytes`;
  }
  const lines = tail.split('\n');
  const trailingNewline = tail.endsWith('\n') ? 1 : 0;
  if (lines.length - trailingNewline > MAX_MODEL_BASH_OUTPUT_LINES) {
    tail = lines.slice(-(MAX_MODEL_BASH_OUTPUT_LINES + trailingNewline)).join('\n');
    notice = `the final ${MAX_MODEL_BASH_OUTPUT_LINES} lines`;
  }
  if (!notice) return buffer;
  return Buffer.from(`[Freedom omitted earlier command output; showing ${notice}.]\n${tail}`, 'utf8');
}

async function ensureWorkspaceEnabled(options, operation, toolCallId, signal) {
  const onPhase = (phase) =>
    notify(options.onToolPhase, {
      toolCallId,
      operation,
      phase,
    });
  let workspace = options.controller.getWorkspace(options.conversationId);
  if (workspace?.project && !workspace.project.connected) {
    throw Object.assign(new Error(WORKSPACE_ERROR_MESSAGES.PROJECT_RECONNECT_REQUIRED), { code: 'PROJECT_RECONNECT_REQUIRED' });
  }
  if (workspace?.enabled && !(await options.controller.getCapabilities?.({ signal }))?.setupRequired) return workspace;
  const capabilities = await options.controller.disclosure(options.conversationId, {
    signal,
    onPhase,
  });
  onPhase('waiting_for_approval');
  const decision = await options.requestApproval({
    action: 'workspace_execution',
    operation,
    workspace: capabilities,
  });
  if (signal?.aborted || (typeof decision?.isCurrent === 'function' && !decision.isCurrent())) {
    const cancelled = new Error('The workspace operation was stopped');
    cancelled.code = 'WORKSPACE_OPERATION_CANCELLED';
    throw cancelled;
  }
  if (!decisionApproved(decision)) {
    const declined = new Error('The user did not enable managed workspace execution');
    declined.code = 'WORKSPACE_EXECUTION_DECLINED';
    throw declined;
  }
  await options.controller.enable(options.conversationId, {
    signal,
    onPhase,
    disclosureVerified: true,
  });
  workspace = options.controller.getWorkspace(options.conversationId);
  return workspace;
}

function workspaceRequest(options) {
  return {
    ...(options.operationSignal && { signal: options.operationSignal }),
    ...(options.operationPhase && { onPhase: options.operationPhase }),
  };
}

function readOperations(options) {
  const read = async (filePath) => {
    if (isBuiltInSkillResourcePath(filePath)) return getBuiltInSkillResource(filePath);
    return options.controller.readFile(
      options.conversationId,
      virtualPathToWorkspaceRelative(filePath),
      workspaceRequest(options)
    );
  };
  return Object.freeze({
    readFile: read,
    access: async (filePath) => {
      if (isBuiltInSkillResourcePath(filePath)) {
        getBuiltInSkillResource(filePath);
        return;
      }
      await options.controller.accessFile(
        options.conversationId,
        virtualPathToWorkspaceRelative(filePath),
        workspaceRequest(options)
      );
    },
    detectImageMimeType: async () => null,
  });
}

function writeOperations(options) {
  return Object.freeze({
    writeFile: async (filePath, content) =>
      options.controller.writeFile(
        options.conversationId,
        virtualPathToWorkspaceRelative(filePath),
        content,
        workspaceRequest(options)
      ),
    mkdir: async (directoryPath) =>
      options.controller.createDirectory(
        options.conversationId,
        virtualPathToWorkspaceRelative(directoryPath, { allowRoot: true }),
        workspaceRequest(options)
      ),
  });
}

function editOperations(options) {
  const reads = readOperations(options);
  const writes = writeOperations(options);
  return Object.freeze({
    readFile: reads.readFile,
    writeFile: writes.writeFile,
    access: async (...args) => {
      try { return await reads.access(...args); }
      catch (error) { options.captureError?.(error); throw error; }
    },
  });
}

function truncateReadText(text) {
  const lines = text.split('\n');
  const selectedLines = lines.slice(0, MAX_MODEL_READ_LINES);
  let content = selectedLines.join('\n');
  let truncatedBy = lines.length > MAX_MODEL_READ_LINES ? 'lines' : null;
  const encoded = Buffer.from(content, 'utf8');
  if (encoded.byteLength > MAX_MODEL_READ_BYTES) {
    content = encoded.subarray(0, MAX_MODEL_READ_BYTES).toString('utf8');
    truncatedBy = 'bytes';
  }
  return { content, truncatedBy, totalLines: lines.length };
}

function createStandardReadTool(sdk, options) {
  const operations = readOperations(options);
  return sdk.defineTool({
    name: 'read',
    label: 'read',
    description:
      'Read a bounded text file from this conversation’s private Freedom-managed workspace, or load an exact reviewed Freedom skill path from the skills catalog. Host files are unavailable. Use offset and limit to continue through large files.',
    promptSnippet: 'Read file contents',
    promptGuidelines: ['Use read to examine files instead of cat or sed.'],
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 1_024 },
        offset: { type: 'number', minimum: 1 },
        limit: { type: 'number', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) throw new Error('Operation aborted');
      const absolutePath = resolveVirtualToolPath(params.path);
      await operations.access(absolutePath);
      if (signal?.aborted) throw new Error('Operation aborted');
      const buffer = await operations.readFile(absolutePath);
      if (signal?.aborted) throw new Error('Operation aborted');
      const lines = buffer.toString('utf8').split('\n');
      const start = Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset) - 1) : 0;
      if (start >= lines.length) {
        throw new Error(
          `Offset ${params.offset} is beyond end of file (${lines.length} lines total)`
        );
      }
      const requested = Number.isFinite(params.limit)
        ? lines.slice(start, start + Math.floor(params.limit)).join('\n')
        : lines.slice(start).join('\n');
      const truncated = truncateReadText(requested);
      const shownLines = truncated.content.split('\n').length;
      const nextOffset = start + shownLines + 1;
      const hasMore = start + shownLines < lines.length;
      const notice =
        truncated.truncatedBy || hasMore
          ? `\n\n[Showing from line ${start + 1}. Use offset=${nextOffset} to continue.]`
          : '';
      return {
        content: [{ type: 'text', text: `${truncated.content}${notice}` }],
        details: truncated.truncatedBy
          ? {
              truncation: {
                truncated: true,
                truncatedBy: truncated.truncatedBy,
                totalLines: truncated.totalLines,
                outputLines: shownLines,
                maxLines: MAX_MODEL_READ_LINES,
                maxBytes: MAX_MODEL_READ_BYTES,
              },
            }
          : undefined,
      };
    },
  });
}

function boundedDiscoveryLimit(value, fallback, maximum) {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}

function discoveryRelativePath(value) {
  return virtualPathToWorkspaceRelative(resolveVirtualToolPath(value || '.'), { allowRoot: true });
}

function boundedDiscoveryOutput(value) {
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.byteLength <= MAX_MODEL_DISCOVERY_OUTPUT_BYTES) {
    return { content: value, truncated: false };
  }
  return {
    content: buffer.subarray(0, MAX_MODEL_DISCOVERY_OUTPUT_BYTES).toString('utf8'),
    truncated: true,
  };
}

function createStandardLsTool(template, options) {
  return {
    ...template,
    async execute(_toolCallId, params = {}, signal) {
      if (signal?.aborted) throw new Error('Operation aborted');
      const limit = boundedDiscoveryLimit(
        params.limit,
        MAX_WORKSPACE_DIRECTORY_ENTRIES,
        MAX_WORKSPACE_DIRECTORY_ENTRIES
      );
      const result = await options.controller.listDirectory(
        options.conversationId,
        discoveryRelativePath(params.path),
        {
          limit,
          signal,
          ...(options.operationPhase && { onPhase: options.operationPhase }),
        }
      );
      if (signal?.aborted) throw new Error('Operation aborted');
      const lines = result.entries.map(
        (entry) => `${entry.name}${entry.type === 'directory' ? '/' : ''}`
      );
      const bounded = boundedDiscoveryOutput(lines.length ? lines.join('\n') : '(empty directory)');
      let output = bounded.content;
      const details = {};
      details.entryCount = result.entries.length;
      if (bounded.truncated) {
        output += '\n\n[Output byte limit reached. Narrow the directory to continue.]';
        details.outputTruncated = true;
      }
      if (result.limitReached) {
        output += `\n\n[${limit} entries limit reached. Narrow the directory to continue.]`;
        details.entryLimitReached = limit;
      }
      return {
        content: [{ type: 'text', text: output }],
        details: Object.keys(details).length ? details : undefined,
      };
    },
  };
}

function createStandardFindTool(template, options) {
  return {
    ...template,
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) throw new Error('Operation aborted');
      const limit = boundedDiscoveryLimit(
        params.limit,
        MAX_WORKSPACE_FIND_RESULTS,
        MAX_WORKSPACE_FIND_RESULTS
      );
      const result = await options.controller.findFiles(
        options.conversationId,
        discoveryRelativePath(params.path),
        {
          pattern: params.pattern,
          limit,
          signal,
          ...(options.operationPhase && { onPhase: options.operationPhase }),
        }
      );
      if (signal?.aborted) throw new Error('Operation aborted');
      const bounded = boundedDiscoveryOutput(
        result.results.length ? result.results.join('\n') : 'No files found matching pattern'
      );
      let output = bounded.content;
      const details = {};
      details.resultCount = result.results.length;
      const notices = [];
      if (bounded.truncated) {
        details.outputTruncated = true;
        notices.push('output byte limit reached; narrow the path or pattern');
      }
      if (result.limitReached) {
        details.resultLimitReached = limit;
        notices.push(`${limit} results limit reached`);
      }
      if (result.scanLimitReached) {
        details.scanLimitReached = true;
        notices.push('workspace scan limit reached; narrow the path or pattern');
      }
      if (notices.length) output += `\n\n[${notices.join('. ')}]`;
      return {
        content: [{ type: 'text', text: output }],
        details: Object.keys(details).length ? details : undefined,
      };
    },
  };
}

function createStandardGrepTool(template, options) {
  return {
    ...template,
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) throw new Error('Operation aborted');
      const limit = boundedDiscoveryLimit(params.limit, 100, MAX_WORKSPACE_GREP_MATCHES);
      const result = await options.controller.grepFiles(
        options.conversationId,
        discoveryRelativePath(params.path),
        {
          pattern: params.pattern,
          ...(params.glob !== undefined && { glob: params.glob }),
          ignoreCase: params.ignoreCase === true,
          literal: params.literal === true,
          context: params.context,
          limit,
          signal,
          ...(options.operationPhase && { onPhase: options.operationPhase }),
        }
      );
      if (signal?.aborted) throw new Error('Operation aborted');
      let output = result.matchCount ? result.output : 'No matches found';
      const details = {};
      details.matchCount = result.matchCount;
      const notices = [];
      if (result.limitReached) {
        details.matchLimitReached = limit;
        notices.push(`${limit} matches limit reached`);
      }
      if (result.linesTruncated) {
        details.linesTruncated = true;
        notices.push('long lines truncated; use read for the complete line');
      }
      if (result.outputTruncated) {
        details.outputTruncated = true;
        notices.push('output byte limit reached');
      }
      if (result.scanLimitReached) {
        details.scanLimitReached = true;
        notices.push('workspace scan limit reached; narrow the path or pattern');
      }
      if (notices.length) output += `\n\n[${notices.join('. ')}]`;
      return {
        content: [{ type: 'text', text: output }],
        details: Object.keys(details).length ? details : undefined,
      };
    },
  };
}

function createRequestPermissionsTool(sdk, options) {
  const networkPermissionsEnabled = options.controller.fullNetworkPermissionsEnabled?.() === true;
  const properties = {
    project: { type: 'string', enum: ['write'], description: 'Request editing access to this conversation’s attached project, including local Git commits. Use separately from command permissions.' },
    executables: {
      type: 'array',
      minItems: 1,
      maxItems: 16,
      items: { type: 'string', minLength: 1, maxLength: 128 },
    },
    reason: {
      type: 'string', minLength: 1, maxLength: 240,
      description: 'Explain the intended change. For downloads or dependency installation, name the package/artifact, chosen version and source, and project destination. This reason is shown in the approval.',
    },
    command: { type: 'string', minLength: 1, maxLength: 4_096 },
    workingDirectory: { type: 'string', minLength: 1, maxLength: 1_024 },
    ...(networkPermissionsEnabled && {
      network: {
        type: 'string',
        enum: ['full'],
        description:
          'Direct networking is one indivisible grant covering public internet, host localhost, and private/LAN addresses.',
      },
    }),
  };
  return sdk.defineTool({
    name: 'request_permissions',
    label: 'Request project access',
    description: 'For PROJECT_READ_ONLY, call with project: "write" and reason to show a project-editing approval sheet. Do not include command, executables, network or workingDirectory in that request. After approval, re-read/review before retrying the original action. ' + (networkPermissionsEnabled
      ? 'Resolve installed executable access before retrying a command unavailable in the workspace shell or changing download methods. Request the exact executable and/or full direct-network access needed for one intended command. Full networking includes public internet, host localhost, and private/LAN addresses. Never guess host paths.'
      : 'Resolve named executables from the user’s installed command-line environment and request the exact access needed to run one intended workspace command. Use this before retrying an unavailable command, or when you know a required executable is outside the current workspace shell. Never guess host paths.'),
    promptSnippet: 'Request access for an exact workspace command',
    promptGuidelines: [
      'When requesting executable access, include only the exact executable names needed for the task.',
      'Freedom inspects supported script launcher lines and includes required interpreters in the same permission request. Missing interpreters are reported before execution; permission does not install them.',
      'Provide the exact command and workspace-relative working directory you intend to use next. If the user allows it once, only that matching call can consume the permission.',
      'A workspace command-not-found error does not establish that software is absent. Resolve installed-tool access before retrying or substituting curl, wget, an installer, or another dependency source.',
      'Report discovery precisely: already available, installed with access granted, not found in the supported command environment, or found with an unsupported entry point. Not found is not proof of absence from the whole computer. Permission does not install software.',
      'For software acquisition, the reason must identify the dependency/artifact, chosen version and source, and project destination. Keep the exact command reviewable. A stopped or declined request does not authorize an alternative acquisition route.',
      ...(networkPermissionsEnabled
        ? [
            'Request network: full when the exact command needs direct networking, or when Windows reports WINDOWS_FULL_NETWORK_PERMISSION_REQUIRED because offline command isolation is unavailable. It is one combined public-internet, host-localhost, and private/LAN grant.',
          ]
        : []),
    ],
    parameters: {
      type: 'object',
      properties,
      required: ['reason'],
      oneOf: [
        { required: ['project'], not: { anyOf: ['command', 'workingDirectory', 'executables', 'network'].map(key => ({ required: [key] })) } },
        { required: networkPermissionsEnabled ? ['command', 'workingDirectory'] : ['executables', 'command', 'workingDirectory'],
          not: { required: ['project'] },
          ...(networkPermissionsEnabled && { anyOf: [{ required: ['executables'] }, { required: ['network'] }] }) },
      ],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    execute: async (toolCallId, params, signal) => {
      const operation = 'request_permissions';
      const operationAbort = combinedAbortSignal(signal, options.getRunSignal?.());
      const operationSignal = operationAbort.signal;
      let receipt;
      try {
        if (params.project !== undefined) {
          if (params.project !== 'write' || typeof params.reason !== 'string' || !params.reason.trim() || params.reason.length > 240 ||
              ['executables', 'command', 'network', 'workingDirectory'].some(key => params[key] !== undefined)) {
            throw Object.assign(new Error('Request project editing separately from command permissions.'), { code: 'INVALID_WORKSPACE_REQUEST' });
          }
          const resolved = await options.controller.prepareProjectWriteAccess(options.conversationId, { signal: operationSignal });
          if (resolved.approvalRequired) {
            const decision = await options.requestApproval({ action: 'project_write', operation,
              label: params.reason, projectAccess: resolved.publicRequest });
            if (operationSignal?.aborted) throw Object.assign(new Error('Stopped'), { code: 'WORKSPACE_OPERATION_CANCELLED' });
            if (!decisionApproved(decision)) throw Object.assign(new Error('Declined'), { code: 'PROJECT_WRITE_DECLINED' });
            await options.controller.grantProjectWriteAccess(options.conversationId, resolved.prepared, { signal: operationSignal });
          }
          receipt = fileWorkspaceReceipt(options.controller, options.conversationId, operation, params, 'completed');
          notify(options.onToolOutcome, { toolCallId, operation, status: 'succeeded', workspace: receipt });
          return { content: [{ type: 'text', text: 'Project editing access is available for this conversation until revoked or Freedom restarts. Re-read affected files and review Git changes before retrying the original action. This grants no additional executable, network or push permission.' }],
            details: { project: 'write', scope: 'conversation' } };
        }
        await ensureWorkspaceEnabled(options, operation, toolCallId, operationSignal);
        const resolved = await options.controller.prepareCommandPermissions(
          options.conversationId,
          {
            executables: params.executables || [],
            ...(params.network && { network: params.network }),
          },
          {
            command: params.command,
            workingDirectory: params.workingDirectory || '.',
            signal: operationSignal,
          }
        );
        let scope = 'already_available';
        if (resolved.approvalRequired) {
          const decision = await options.requestApproval({
            action: 'workspace_permission',
            operation,
            label: params.reason,
            workspacePermission: resolved.publicRequest,
          });
          if (operationSignal?.aborted || (typeof decision?.isCurrent === 'function' && !decision.isCurrent())) {
            const cancelled = new Error('The workspace permission request was stopped');
            cancelled.code = 'WORKSPACE_OPERATION_CANCELLED';
            throw cancelled;
          }
          if (!decisionApproved(decision)) {
            const declined = new Error('The user did not grant the requested command permissions');
            declined.code = 'COMMAND_PERMISSION_DECLINED';
            throw declined;
          }
          scope = decision?.workspacePermissionScope === 'conversation' ? 'conversation' : 'once';
          options.controller.grantCommandPermissions(
            options.conversationId,
            resolved.prepared,
            scope,
            ...(decision?.reviewEvidence ? [decision.reviewEvidence] : [])
          );
        }
        receipt = fileWorkspaceReceipt(
          options.controller,
          options.conversationId,
          operation,
          params,
          'completed'
        );
        notify(options.onToolOutcome, {
          toolCallId,
          operation,
          status: 'succeeded',
          workspace: receipt,
        });
        // Keep host paths out of model results; distinguish discovered tools
        // from shell visibility without claiming an exhaustive host inventory.
        const commands = resolved.publicRequest.commands.map(({ name, status, resolution }) => ({
          name,
          status: status === 'requires_permission' ? 'access_granted'
            : status === 'available' ? 'already_available'
              : ['not_found', 'unsupported_entry_point'].includes(resolution) ? resolution : 'unavailable',
        }));
        const descriptions = {
          already_available: 'Already available in the workspace shell',
          access_granted: `Installed; access granted ${scope === 'conversation' ? 'for this conversation' : 'for this exact command and directory'}`,
          not_found: 'Not found in the supported installed command environment',
          unsupported_entry_point: 'Found, but this command entry point cannot be exposed to the workspace',
          unavailable: 'Unavailable in the workspace; installation status is unknown',
        };
        const summaries = Object.entries(descriptions).flatMap(([status, description]) => {
          const names = commands.filter((command) => command.status === status).map(({ name }) => name);
          return names.length ? [`${description}: ${names.join(', ')}.`] : [];
        });
        if (resolved.unavailable.length) summaries.push('No software was installed; do not infer computer-wide absence or bypass a declined request.');
        if (resolved.publicRequest.network) summaries.push('Full direct networking is available for the approved scope.');
        return {
          content: [{ type: 'text', text: summaries.join(' ') }],
          details: {
            commands,
            available: resolved.available,
            unavailable: resolved.unavailable,
            scope,
            command: resolved.publicRequest.command,
            workingDirectory: resolved.publicRequest.workingDirectory,
            ...(resolved.publicRequest.network && { network: 'full' }),
          },
        };
      } catch (error) {
        const safe = safeWorkspaceError(error, { operation, receipt });
        receipt = failedWorkspaceReceipt(
          options.controller,
          options.conversationId,
          operation,
          params,
          receipt,
          safe.code
        );
        notify(options.onToolOutcome, {
          toolCallId,
          operation,
          status: 'failed',
          errorCode: safe.code,
          workspace: receipt,
        });
        throw safe;
      } finally {
        operationAbort.dispose();
      }
    },
  });
}

function bashOperations(options, captureReceipt, toolParams = {}) {
  return Object.freeze({
    exec: async (command, cwd, execution = {}) => {
      const previewPort = workspacePreviewPort(toolParams.previewPort);
      const process = await options.controller.startProcess(options.conversationId, {
        command,
        ...(toolParams.restartServerId && { restartServerId: toolParams.restartServerId }),
        workingDirectory: virtualPathToWorkspaceRelative(cwd, { allowRoot: true }),
        signal: execution.signal,
        ...(Number.isFinite(execution.timeout) && { timeoutMs: execution.timeout * 1_000 }),
        ...(Number.isFinite(toolParams.yield_time_ms) && { yieldMs: toolParams.yield_time_ms }),
        ...(previewPort && { previewPort }),
        ...(options.operationPhase && { onPhase: options.operationPhase }),
        ...(options.onProcessTerminal && {
          onTerminal: (terminal) =>
            notify(options.onProcessTerminal, {
              toolCallId: options.toolCallId,
              operation: 'bash',
              workspace: terminal.workspace,
            }),
        }),
      });
      const receipt = process.workspace;
      const output = boundedBashOutput({ stdout: process.output || '', stderr: '' });
      captureReceipt(receipt, output.toString('utf8'));
      if (output.byteLength) execution.onData(output);
      if (process.state === 'running') {
        execution.onData(
          Buffer.from(
            `${output.byteLength ? '\n' : ''}Command still running with session ID ${process.processId}. Use write_stdin to read more output, send input, or stop it.${process.serverId ? ` Saved server: ${process.serverId}. Use workspace_server to reopen or restart it.` : ''}\n`,
            'utf8'
          )
        );
        return { exitCode: 0 };
      }
      if (receipt.state === 'cancelled') {
        const error = new Error('The workspace command was stopped');
        error.code = 'WORKSPACE_COMMAND_CANCELLED';
        throw error;
      }
      if (receipt.state === 'timed_out') {
        const error = new Error(
          `timeout:${Number.isFinite(execution.timeout) ? execution.timeout : 300}`
        );
        error.code = 'WORKSPACE_COMMAND_TIMED_OUT';
        throw error;
      }
      if (receipt.state === 'sandbox_denied') {
        const error = new Error(receipt.error?.message || 'The workspace sandbox denied execution');
        error.code = 'WORKSPACE_SANDBOX_DENIED';
        throw error;
      }
      return { exitCode: receipt.exitCode };
    },
  });
}

function createWriteStdinTool(sdk, options) {
  return trustBuiltInToolOverride(
    sdk.defineTool({
      name: 'write_stdin',
      label: 'Workspace process',
      description:
        'Read new output from an existing workspace command session, send bounded text to its standard input, or stop it. Empty input polls without writing.',
      parameters: {
        type: 'object',
        required: ['session_id'],
        properties: {
          session_id: {
            type: 'string',
            pattern: '^workspace_process_[a-f0-9]{24}$',
            description: 'Session identifier returned by bash for a command that is still running',
          },
          chars: {
            type: 'string',
            maxLength: 16_384,
            description:
              'Text to write to the running process; omit or use an empty string to poll',
          },
          yield_time_ms: {
            type: 'number',
            minimum: 0,
            maximum: 30_000,
            description: 'Wait for new output or completion (optional)',
          },
          terminate: {
            type: 'boolean',
            description: 'Request process termination; the receipt reports the platform’s cleanup limits',
          },
        },
        additionalProperties: false,
      },
      executionMode: 'parallel',
      async execute(toolCallId, params = {}, signal) {
        const operation = 'write_stdin';
        let receipt;
        let commandOutput = '';
        try {
          if (signal?.aborted) {
            const cancelled = new Error('The workspace operation was stopped');
            cancelled.code = 'WORKSPACE_OPERATION_CANCELLED';
            throw cancelled;
          }
          const process = await options.controller.interactProcess(
            options.conversationId,
            params.session_id,
            {
              input: params.chars || '',
              ...(Number.isFinite(params.yield_time_ms) && { waitMs: params.yield_time_ms }),
              terminate: params.terminate === true,
              signal,
            }
          );
          if (signal?.aborted) {
            const cancelled = new Error('The workspace operation was stopped');
            cancelled.code = 'WORKSPACE_OPERATION_CANCELLED';
            throw cancelled;
          }
          receipt = process.workspace;
          const status =
            process.state === 'running' ? 'still running' : `finished: ${process.state}`;
          const output = boundedBashOutput({ stdout: process.output || '', stderr: '' }).toString(
            'utf8'
          );
          commandOutput = output;
          if (['failed', 'cancelled', 'timed_out', 'sandbox_denied'].includes(process.state)) {
            throw safeWorkspaceError({}, { operation, receipt, commandOutput });
          }
          notify(options.onToolOutcome, {
            toolCallId,
            operation,
            status: 'succeeded',
            workspace: receipt,
          });
          return {
            content: [
              {
                type: 'text',
                text: `${output}${output && !output.endsWith('\n') ? '\n' : ''}Process ${process.processId} is ${status}.`,
              },
            ],
            details: {
              sessionId: process.processId,
              state: process.state,
              outputTruncated: process.outputTruncated === true,
              ...(receipt?.exitCode !== undefined && receipt?.exitCode !== null
                ? { exitCode: receipt.exitCode }
                : {}),
            },
          };
        } catch (error) {
          const safe = safeWorkspaceError(error, { operation, receipt, commandOutput });
          notify(options.onToolOutcome, {
            toolCallId,
            operation,
            status: 'failed',
            errorCode: safe.code,
            ...(receipt && { workspace: receipt }),
          });
          throw safe;
        }
      },
    })
  );
}

function wrapWorkspaceTool(template, operation, options, createRuntimeTool) {
  const wrapped = {
    ...template,
    executionMode: 'sequential',
    async execute(toolCallId, params, signal, onUpdate, context) {
      const skillRead = operation === 'read' && isSkillReadPath(params?.path);
      const operationAbort = combinedAbortSignal(signal, options.getRunSignal?.());
      const operationSignal = operationAbort.signal;
      const operationPhase = (phase) =>
        notify(options.onToolPhase, { toolCallId, operation, phase });
      const executionOptions = {
        ...options,
        toolCallId,
        operationSignal,
        operationPhase,
      };
      let receipt = null;
      let commandOutput = '';
      let operationError;
      executionOptions.captureError = (error) => { operationError = error; };
      try {
        if (!skillRead) {
          await ensureWorkspaceEnabled(options, operation, toolCallId, operationSignal);
        }
        const runtimeTool = createRuntimeTool(
          (value, output) => {
            receipt = value;
            commandOutput = output || '';
          },
          executionOptions,
          params
        );
        const result = await runtimeTool.execute(
          toolCallId,
          params,
          operationSignal,
          onUpdate,
          context
        );
        if (!skillRead) {
          receipt ||= fileWorkspaceReceipt(
            options.controller,
            options.conversationId,
            operation,
            params,
            'completed',
            result?.details
          );
          notify(options.onToolOutcome, {
            toolCallId,
            operation,
            status: 'succeeded',
            workspace: receipt,
          });
        }
        return result;
      } catch (error) {
        if (skillRead) throw error;
        const safe = safeWorkspaceError(operationSignal?.aborted ? { code: 'WORKSPACE_OPERATION_CANCELLED' } : operationError || error, { operation, receipt, commandOutput });
        receipt = failedWorkspaceReceipt(
          options.controller,
          options.conversationId,
          operation,
          params,
          receipt,
          safe.code
        );
        notify(options.onToolOutcome, {
          toolCallId,
          operation,
          status: 'failed',
          errorCode: safe.code,
          workspace: receipt,
        });
        throw safe;
      } finally {
        operationAbort.dispose();
      }
    },
  };
  return trustBuiltInToolOverride(wrapped);
}

async function createWorkspaceTools(options = {}) {
  const controller = options.controller;
  if (
    !controller ||
    [
      'execute',
      'accessFile',
      'readFile',
      'createDirectory',
      'writeFile',
      'listDirectory',
      'findFiles',
      'grepFiles',
      'prepareCommandPermissions',
      'grantCommandPermissions',
      'startProcess',
      'interactProcess',
    ].some((method) => typeof controller[method] !== 'function')
  ) {
    throw new TypeError('Workspace tools require a managed workspace controller');
  }
  if (typeof options.conversationId !== 'string' || !options.conversationId) {
    throw new TypeError('Workspace tools require a conversation ID');
  }
  if (typeof options.requestApproval !== 'function') {
    throw new TypeError('Workspace tools require an Agent-native approval boundary');
  }
  const sdk = validatePiSdk(options.sdk || (await loadPiSdk()));
  const serverPreviewEnabled = controller.fullNetworkPermissionsEnabled?.() === true;
  const toolOptions = { ...options, serverPreviewEnabled };
  const previewEnabled = options.previewController || options.scopedController;
  if (
    previewEnabled &&
    (typeof options.previewController?.createPreview !== 'function' ||
      typeof options.scopedController?.openWorkspacePreview !== 'function')
  ) {
    throw new TypeError('Static previews require preview and scoped browser controllers');
  }
  if (
    previewEnabled &&
    serverPreviewEnabled &&
    (typeof controller.inspectProcess !== 'function' ||
      typeof options.previewController?.createProcessPreview !== 'function')
  ) {
    throw new TypeError('Managed server previews require process inspection support');
  }

  const bashTemplate = workspaceBashTemplate(
    sdk.createBashTool(VIRTUAL_AGENT_CWD, {
      operations: bashOperations(options, () => {}),
      exposeSessionEnvironment: false,
    }),
    { serverPreviewEnabled }
  );
  const readTemplate = createStandardReadTool(sdk, options);
  const writeTemplate = sdk.createWriteTool(VIRTUAL_AGENT_CWD, {
    operations: writeOperations(options),
  });
  const editTemplate = sdk.createEditTool(VIRTUAL_AGENT_CWD, {
    operations: editOperations(options),
  });
  const grepTemplate = sdk.createGrepTool(VIRTUAL_AGENT_CWD);
  const findTemplate = sdk.createFindTool(VIRTUAL_AGENT_CWD);
  const lsTemplate = sdk.createLsTool(VIRTUAL_AGENT_CWD);

  const tools = [
    wrapWorkspaceTool(bashTemplate, 'bash', options, (capture, executionOptions, params = {}) =>
      sdk.createBashTool(workspaceBashCwd(params.workingDirectory), {
        operations: bashOperations(executionOptions, capture, params),
        exposeSessionEnvironment: false,
      })
    ),
    wrapWorkspaceTool(readTemplate, 'read', options, (_capture, executionOptions) =>
      createStandardReadTool(sdk, executionOptions)
    ),
    wrapWorkspaceTool(writeTemplate, 'write', options, (_capture, executionOptions) =>
      sdk.createWriteTool(VIRTUAL_AGENT_CWD, { operations: writeOperations(executionOptions) })
    ),
    wrapWorkspaceTool(editTemplate, 'edit', options, (_capture, executionOptions) =>
      sdk.createEditTool(VIRTUAL_AGENT_CWD, { operations: editOperations(executionOptions) })
    ),
    wrapWorkspaceTool(grepTemplate, 'grep', options, (_capture, executionOptions) =>
      createStandardGrepTool(grepTemplate, executionOptions)
    ),
    wrapWorkspaceTool(findTemplate, 'find', options, (_capture, executionOptions) =>
      createStandardFindTool(findTemplate, executionOptions)
    ),
    wrapWorkspaceTool(lsTemplate, 'ls', options, (_capture, executionOptions) =>
      createStandardLsTool(lsTemplate, executionOptions)
    ),
    createRequestPermissionsTool(sdk, options),
    createWriteStdinTool(sdk, options),
  ];
  if (typeof controller.reviewWorkspaceHistory === 'function') tools.push(createWorkspaceHistoryTool(sdk, options));
  if (previewEnabled) tools.push(createWorkspacePreviewTool(sdk, toolOptions));
  if (previewEnabled && serverPreviewEnabled && typeof controller.listServers === 'function') {
    tools.push(sdk.defineTool({
      name: 'workspace_server', label: 'Workspace server', executionMode: 'sequential',
      description: 'List saved development servers, reattach a preview to its current owned process, or restart its exact saved command. Saved servers survive app restarts but grants and processes do not. Request current full-network/executable permissions for the exact listed command and directory before restart. Restart uses the normal bash path, stops the old process, checks for a port collision and launches a new owned process. After restart, call reattach to reopen its stable preview. Never attach to arbitrary localhost listeners. No automatic crash restart.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'restart', 'reattach'] },
        serverId: { type: 'string', pattern: '^workspace_server_[a-f0-9]{24}$' },
      }, required: ['action'], additionalProperties: false },
      execute: async (toolCallId, params = {}, signal) => {
        let delegated = false;
        try {
          if (signal?.aborted || options.getRunSignal?.()?.aborted) throw new Error('Stopped');
          if (params.action === 'list') {
            const servers = controller.listServers(options.conversationId).map(server => ({
              ...server, command: controller.getServer(options.conversationId, server.serverId).command,
            }));
            const workspace = fileWorkspaceReceipt(controller, options.conversationId, 'ls', {}, 'completed', {
              kind: 'process', backend: 'freedom-workspace-servers',
              command: 'List saved development servers', entryCount: servers.length,
            });
            notify(options.onToolOutcome, { toolCallId, operation: 'workspace_server', status: 'succeeded', workspace });
            return { content: [{ type: 'text', text: JSON.stringify({ servers }) }], details: { servers } };
          }
          if (!['restart', 'reattach'].includes(params.action)) throw new Error('Invalid action');
          const server = controller.getServer(options.conversationId, params.serverId);
          if (params.action === 'restart') {
            // The wrapped bash owns its receipt and terminal callback. Do not
            // emit a second outcome that could replace its running command.
            delegated = true;
            const launched = await tools[0].execute(toolCallId, {
              command: server.command, workingDirectory: server.workingDirectory,
              previewPort: server.port, restartServerId: server.serverId,
            }, signal);
            return { ...launched, content: [...(launched.content || []), {
              type: 'text', text: 'If the server is running, call workspace_server with action reattach to reopen its preview.',
            }] };
          }
          if (!server.processId || server.state !== 'running') throw new Error('Stopped server');
          delegated = true;
          return await createWorkspacePreviewTool(sdk, toolOptions).execute(
            toolCallId, { processId: server.processId }, signal);
        } catch (error) {
          if (delegated) throw error;
          const safe = new Error('Saved server operation unavailable or stopped. List servers and check current permissions before restarting.');
          safe.code = 'WORKSPACE_PREVIEW_UNAVAILABLE';
          notify(options.onToolOutcome, {
            toolCallId, operation: 'workspace_server', status: 'failed', errorCode: safe.code,
            workspace: fileWorkspaceReceipt(controller, options.conversationId, 'workspace_server', {}, 'failed', { kind: 'process' }),
          });
          throw safe;
        }
      },
    }));
  }
  return tools.map(withToolErrorRecovery);
}

module.exports = {
  MAX_MODEL_BASH_OUTPUT_BYTES,
  MAX_MODEL_BASH_OUTPUT_LINES,
  MAX_MODEL_DISCOVERY_OUTPUT_BYTES,
  MAX_MODEL_READ_BYTES,
  MAX_MODEL_READ_LINES,
  WORKSPACE_TOOL_NAMES,
  boundedBashOutput,
  createStandardFindTool,
  createStandardGrepTool,
  createStandardLsTool,
  createRequestPermissionsTool,
  createWriteStdinTool,
  createWorkspacePreviewTool,
  createWorkspaceHistoryTool,
  createWorkspaceTools,
  decisionApproved,
  isSkillReadPath,
  safeWorkspaceError,
  virtualPathToWorkspaceRelative,
  workspaceAction,
  workspaceOperationIsReadOnly,
  workspaceOperationKind,
};
