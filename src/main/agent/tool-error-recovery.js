'use strict';

const { isTrustedBuiltInToolOverride, trustBuiltInToolOverride } = require('./pi-trusted-tools');

const wrappedTools = new WeakSet();
const decoratedErrors = new WeakSet();
const decoratedResults = new WeakSet();
const step = (action, instruction, extra = {}) => Object.freeze({ action, instruction, ...extra });

// Main-owned guidance only. Never interpret page content, error prose or a model's
// proposed fix as authority to grant permissions or replay a consequential action.
function recoveryForToolError(code, operation) {
  if (code === 'OBSERVATION_REQUIRED') return step('refresh_state',
    'This action was not run. Follow the observation tool named in the error on the same tab: browser_snapshot for semantic controls, browser_list_frames and browser_read_frame for embedded controls, browser_screenshot and browser_target_point for visual targets, or browser_list_page_tools for website tools. Use the newly returned references and continue the authorized task. No new user permission is needed.');
  if (code === 'TAB_BUSY') return step('refresh_state',
    'A helper owns this tab temporarily. Wait for its report with helper_task, or work on another task-owned tab. Once returned, observe it again before acting. Do not take control while the helper is active.');
  if (code === 'WORKSPACE_STARTUP_BUSY') return step('refresh_state',
    'Windows project protection refused this operation before it started because another command was still starting. Nothing ran. Wait briefly, then retry the same operation once. Do not switch tools or paths to work around it.');
  if (code === 'WORKSPACE_STARTUP_TIMEOUT') return step('inspect_outcome',
    'Project protection did not confirm it was ready in time, but the operation may still have started. Read the affected files before deciding whether a retry is needed; do not repeat it blindly.', { tool: 'read' });
  if (code === 'WORKSPACE_WRITER_BUSY') return step('refresh_state', 'Wait for the editing helper report and pending project operations to finish, then inspect current files before continuing. Do not start a competing writer or shell command.');
  if (code === 'DELEGATED_PATH_DENIED') return step('stop', 'Return to the parent to revise the explicit file assignment. The helper cannot broaden its own scope or bypass it with other tools.');
  if (code === 'WORKSPACE_CHANGED_DURING_VALIDATION') return step('refresh_state',
    'Filesystem validation could not obtain a stable view of the project. Wait for active file changes to settle, then retry the original read once. If it repeats, report the validation failure and ask the user to investigate changing files. Do not request editing, reconnect repeatedly, change permissions or bypass validation with shell commands.');
  if (code === 'UNSAFE_GIT_CONFIGURATION') return step('stop',
    'Explain that Freedom could not accept the project Git configuration for sandbox use. This is not a missing editing grant. Ask the user to inspect it in their Git client; do not print credentials, rewrite Git configuration, request broader access or bypass the boundary. Retry only after the configuration or Freedom support has changed.');
  if (['WORKSPACE_HARDLINK_DENIED', 'WORKSPACE_SPECIAL_FILE_DENIED', 'PROTECTED_PATH_MISSING'].includes(code)) return step('stop',
    'Explain the reported filesystem boundary limitation. More editing permission does not fix it. Ask the user to inspect the project setup; do not remove files, alter links or permissions, or bypass sandbox validation.');
  if (['WORKSPACE_VALIDATION_LIMIT', 'EXTERNAL_GIT_METADATA_DENIED'].includes(code)) return step('unsupported',
    'Explain the reported project-layout or size limitation. More editing permission does not fix it. Ask the user to select a supported project folder or provide the relevant files through attachments. Do not access ungranted Git metadata or bypass validation with commands.');
  if (code === 'INVALID_WORKSPACE') return step('ask_user',
    'Ask the user to check that the attached project still exists and is accessible. Reconnect it only if its location or access changed. Do not request editing simply to inspect files or guess another host path.');
  if (code === 'COMMAND_REVIEW_STALE') return step('request_permission',
    'Project evidence changed after approval. Call request_permissions for the exact command and workingDirectory again before retrying.', { tool: 'request_permissions' });
  if (code === 'WORKSPACE_AUDIT_FINDINGS') return step('inspect_outcome',
    'Read the advisory report. This audit completed with findings; do not repeat it merely because the exit status is nonzero. Apply only task-authorized compatible fixes and verify afterwards.');
  if (['POSTAGE_CAPACITY_INSUFFICIENT', 'POSTAGE_UNAVAILABLE', 'POSTAGE_SELECTION_UNUSABLE'].includes(code)) return step('inspect_outcome',
    'Report what was measured: the upload requirement with its 1.5× margin, and the room the listed batches have (effective capacity, not theoretical capacity or usable alone). Check pending purchases. Do not recommend buying or changing a batch; if the user asks for one, they approve it in Freedom, and a completed purchase is never repeated.');
  if (/DECLINED|CANCELLED|ABORT_ERR/.test(code)) return step('stop',
    'Stop this action. Do not retry, request the same permission again, or use a workaround unless the user gives a new instruction. Earlier effects may remain.');
  if (code === 'PROJECT_READ_ONLY') return step('request_permission',
    'For read-only inspection, use read, ls, find, grep or workspace_history (status/diff/review); do not request editing just to inspect changes. If the task requires edits, commits or shell execution, call request_permissions with project: "write" and a concise reason for the intended change. Omit command, workingDirectory, executables and network. If approved, re-read affected files and obtain fresh Git review tokens before retrying. If declined, stop.',
    { tool: 'request_permissions', arguments: { project: 'write' } });
  if (['PROJECT_RECONNECT_REQUIRED', 'PROJECT_CHANGED'].includes(code)) return step('ask_user',
    'Ask the user to reconnect the original project from the project menu. After reconnection, read current state again. Reconnection starts read-only. Do not guess a replacement path.');
  if (code === 'PROJECT_UNAVAILABLE') return step('ask_user',
    'Ask the user to attach the intended folder using Open project. Do not create a replacement project or guess a host path.');
  if (code === 'PROJECT_IN_USE') return step('ask_user',
    'Ask the user to remove editing access from the overlapping conversation before requesting access here. Do not grant access to another copy as a workaround.');
  if (code === 'PROJECT_ACCESS_INVALID') return step('inspect_state',
    'Check the current project association. A changed or expired permission request needs a fresh request for the same user-authorized task; never reuse an old approval.');
  if (code === 'WORKSPACE_COMMAND_NOT_FOUND') return step('request_permission',
    'Call request_permissions with the exact executable names, intended command and workingDirectory before retrying. Exit 127 does not prove software is absent. Do not substitute an installer or download method.', { tool: 'request_permissions' });
  if (code === 'WINDOWS_FULL_NETWORK_PERMISSION_REQUIRED') return step('request_permission',
    'Windows cannot enforce strictly offline commands. Call request_permissions with network: "full", the exact command and workingDirectory, then retry only that approved call. Built-in file tools remain available. A declined request stops this command.', { tool: 'request_permissions' });
  if (code === 'WORKSPACE_PREVIEW_NETWORK_REQUIRED') return step('request_permission',
    'Request network: "full" through request_permissions for the exact server launch command and workingDirectory. Only launch after approval; then preview its returned processId.', { tool: 'request_permissions' });
  if (code === 'WORKSPACE_DIFF_UNAVAILABLE') return step('inspect_state',
    'Read accessible current files and explain that an exact bounded diff is unavailable, or ask the user to inspect it in their Git client. Editing access does not fix this limitation; do not bypass the diff limits with shell Git.', { tool: 'read' });
  if (code === 'WORKSPACE_HISTORY_INVALID_PATH') return step('correct_input',
    'Use workspace_history status or ls to identify one exact project-relative file. Then call diff or review with that path, not "." or a directory. This is an argument error, not a permission request.',
    { tool: 'workspace_history', arguments: { action: 'status' } });
  if (code === 'WORKSPACE_HISTORY_INVALID_REQUEST') return step('correct_input',
    'Follow the specific argument error. Checkpoint/commit require both reviewIds returned by review and a short label. Correct only the missing or invalid fields; do not invent tokens or use shell Git.', { tool: 'workspace_history' });
  if (code === 'WORKSPACE_HISTORY_REVIEW_REQUIRED') return step('refresh_state',
    'For each intended eligible file, call workspace_history with action review and its exact project-relative path. Assess the returned contents, retain its reviewId, then checkpoint (managed) or commit (authorized external project) with those reviewIds and a short label. Read, write, diff and status do not mint review tokens. Never invent or reuse expired tokens; leave excluded files out. This is not a request for broader permission.',
    { tool: 'workspace_history', arguments: { action: 'review' } });
  if (code === 'WORKSPACE_HISTORY_CHANGED') return step('refresh_state',
    'Read the file again, reassess the intended change against its current contents, then retry only if still appropriate.', { tool: 'read' });
  if (code === 'WORKSPACE_HISTORY_UNAVAILABLE') return step('inspect_outcome',
    'Follow the specific Git limitation or recovery instructions in the error. Inspect workspace_history status before retrying. An attempted commit may already exist. Do not repeat it blindly, remove locks, bypass protections with shell Git, or alter hooks/signing/configuration. For an interrupted external commit, inspect workspace_history recovery and use recover with its fresh token when automatic recovery is offered. If intent is unclear, ask the user in chat; keep_current archives only the old record and requires a reason. Unsupported Git operations still require the user’s Git client.',
    { tool: 'workspace_history', arguments: { action: 'status' } });
  if (operation === 'browser_call_page_tool' && !['INVALID_ARGUMENT', 'POLICY_DENIED', 'APPROVAL_REQUIRED'].includes(code)) return step('inspect_outcome',
    'Use browser_list_page_tools and inspect the page for the previous result and fresh tool references. The website tool may have had effects despite failure. Do not automatically invoke it again.', { tool: 'browser_list_page_tools' });
  if (['STALE_ELEMENT_REFERENCE', 'ELEMENT_NOT_FOUND', 'ELEMENT_NOT_INTERACTABLE'].includes(code)) return step('refresh_state',
    'Take a fresh browser_snapshot and select current references. For an embedded document, refresh browser_list_frames then browser_read_frame. Reassess the intended action and do not repeat a possibly completed submission.', { tool: 'browser_snapshot' });
  if (code === 'TAB_NOT_FOUND') return step('refresh_state',
    'Call browser_list_tabs and choose a current task-owned tab. Create a new task tab only if the user task requires one; do not reuse a stale tab ID.', { tool: 'browser_list_tabs' });
  if (['NAVIGATION_FAILED', 'WAIT_TIMEOUT'].includes(code)) return step('inspect_outcome',
    'Read browser_get_tab and a fresh browser_snapshot to determine what loaded or changed. Correct the URL or wait condition if needed; do not repeat a potentially completed action.', { tool: 'browser_get_tab' });
  if (code === 'APPROVAL_REQUIRED') return step('ask_user',
    'The action still requires user approval. Use the supported tool approval flow or ask the user to complete it. Do not bypass or assume approval.');
  if (['UNTRUSTED_CAPABILITY_AUTHORITY', 'EXECUTABLE_SCOPE_TOO_BROAD', 'EXECUTABLE_ROOT_WRITABLE'].includes(code)) return step('stop',
    'Explain the refused authority or executable scope and stop. Do not broaden the request or select another execution path to bypass this boundary.');
  if (['WORKSPACE_HISTORY_BUSY', 'WORKSPACE_PROCESS_LIMIT_REACHED'].includes(code)) return step('inspect_state',
    'Wait for the active operation to finish or inspect the known process sessions with write_stdin. Do not start duplicate operations or terminate unrelated work.');
  if (['WORKSPACE_PROCESS_NOT_FOUND', 'WORKSPACE_PROCESS_INPUT_UNAVAILABLE'].includes(code)) return step('inspect_outcome',
    'Inspect the previous process result and current project state. The session may have finished or expired; do not reuse its ID or restart a possibly completed command blindly.');
  if (code === 'POLICY_DENIED' || /PROTECTED|UNSAFE|PATH_DENIED|SANDBOX_DENIED|POLICY_FAILED/.test(code)) return step('stop',
    'Explain the enforced boundary and stop this action. Do not bypass it using another tool, path, command or permission request. Offer a supported alternative only if it preserves the same boundary.');
  if (/INVALID.*(?:ARGUMENT|REQUEST|GRANT)|PDF_PAGE_OUT_OF_RANGE/.test(code)) return step('correct_input',
    'Read this tool’s parameter schema and the validation error. Correct the supplied arguments using observed state, then retry only the corrected authorized operation. Do not invent IDs or paths.');
  if (/UNSUPPORTED|PLATFORM_UNAVAILABLE|CAPABILITY_UNAVAILABLE|RUNTIME_UNAVAILABLE|NETWORK_PERMISSION_UNAVAILABLE|PDF_PASSWORD_REQUIRED/.test(code)) return step('unsupported',
    'Explain the unavailable capability. Use a supported alternative only if it preserves user intent and permissions; otherwise ask the user to perform this step. Retry only after the indicated capability or setup has changed.');
  if (code === 'ENOENT' && operation.startsWith('attachment_')) return step('refresh_state',
    'Use attachment_list to check current resource IDs and paths. If the source is no longer available, ask the user to attach it again.', { tool: 'attachment_list' });
  if (operation.startsWith('attachment_')) return step('inspect_state',
    'Use attachment_list to verify the source, then correct the path, page or bounded range indicated by the error. For unreadable, encrypted or malformed sources, ask for an accessible supported copy; do not keep repeating the same read.', { tool: 'attachment_list' });
  if (['WORKSPACE_PATH_NOT_FOUND', 'WORKSPACE_DIRECTORY_UNAVAILABLE', 'WORKSPACE_PATH_TYPE_MISMATCH'].includes(code)) return step('refresh_state',
    'List the relevant project directory with ls or locate the file with find. Use the observed project-relative path and correct file/directory type; do not guess host paths.', { tool: 'ls' });
  if (/TOO_LARGE|LIMIT/.test(code)) return step('correct_input',
    'Reduce the requested range, file set or output size within the tool’s documented limits. If the operation cannot fit, explain the limitation; do not bypass limits with another execution path.');
  if (/WORKSPACE_COMMAND|WORKSPACE_EXECUTION|WORKSPACE_WRITE|WORKSPACE_FILE/.test(code)) return step('inspect_outcome',
    'Inspect current project files and any returned command output before deciding what to change. A failure does not roll back earlier effects. Correct the demonstrated cause or ask the user for help; do not repeat unchanged commands or assume files are unchanged.');
  return step('inspect_outcome',
    'The cause is not established. Inspect current state with the relevant read-only tools before deciding whether a corrected retry is safe. Do not assume failure means no effects. If the cause remains unclear, explain it and ask the user how to proceed; do not loop or invent a workaround.');
}

// Call only for adapter-owned failure states, never infer a code from page prose
// or shell output. Preserve the result/evidence while adding main-owned guidance.
function withToolResultRecovery(result, code, operation) {
  if (decoratedResults.has(result)) return result;
  const recovery = recoveryForToolError(code, operation);
  const wrapped = { ...result, isError: true, content: [...(result.content || []), {
    type: 'text', text: `Freedom tool failure [${code}]\nRecovery: ${JSON.stringify(recovery)}`,
  }] };
  decoratedResults.add(wrapped);
  return wrapped;
}

function isRecoveredToolResult(result) {
  return decoratedResults.has(result);
}

function withToolErrorRecovery(tool) {
  if (wrappedTools.has(tool)) return tool;
  const wrapped = { ...tool, execute: async function (...args) {
    try {
      const result = await tool.execute.apply(tool, args);
      return result?.isError === true ? withToolResultRecovery(result, args[2]?.aborted ? 'ABORT_ERR' : 'TOOL_OPERATION_FAILED', tool.name) : result;
    }
    catch (failure) {
      const error = failure instanceof Error ? failure : new Error('The tool failed without a usable error report.');
      if (!decoratedErrors.has(error)) {
        const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : args[2]?.aborted ? 'ABORT_ERR' : 'TOOL_OPERATION_FAILED';
        error.code = code;
        error.recovery = recoveryForToolError(code, tool.name);
        if (!error.message.startsWith(`[${code}]`)) error.message = `[${code}] ${error.message}`;
        if (error.recovery.action !== 'stop' && typeof error.suggestedAction === 'string' && error.suggestedAction) {
          error.message += `\nTool guidance: ${error.suggestedAction.slice(0, 600)}`;
        }
        // Pi serializes thrown errors as text. Include the typed recovery there,
        // as well as on the Error object, so every model receives the next step.
        error.message += `\nRecovery: ${JSON.stringify(error.recovery)}`;
        decoratedErrors.add(error);
      }
      throw error;
    }
  } };
  wrappedTools.add(wrapped);
  if (isTrustedBuiltInToolOverride(tool)) trustBuiltInToolOverride(wrapped);
  return wrapped;
}

module.exports = { recoveryForToolError, withToolErrorRecovery, withToolResultRecovery, isRecoveredToolResult };
