const { ipcMain } = require('electron');
const { execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const IPC = require('../shared/ipc-channels');
const { success, failure, validateNonEmptyString } = require('./ipc-contract');
const {
  checkBinary,
  getCurrentStatus,
  isDisabledForProfile,
  radicleImportPending,
  radicleWriteRefusal,
  STATUS,
} = require('./radicle-manager');
const embedded = require('./radicle-embedded');
const { createProfileTempDir, prepareRadicleDataDir } = require('./profile-paths');
const fsOffload = require('./fs-offload');
const { radicleBackendKind } = require('./radicle/radicle-backend-kind');
const { isPrivateSender } = require('./private/private-sender');

const execFileAsync = promisify(execFile);

// Track active temp directories for cleanup on quit
const activeTempDirs = new Set();
const bridgeMapCache = new Map();
let bridgeMapLoaded = false;
const GITHUB_BRIDGE_MAP_FILE = 'github-bridge-map.json';

function normalizeRid(rid) {
  if (!validateNonEmptyString(rid)) return null;
  return rid.startsWith('rad:') ? rid.slice(4) : rid;
}

// The owner/repo character class admits '.', so '.', '..' and '...' all
// match it. The repo name becomes a path segment under the temp clone dir
// (path.join(clonePath, repo)), where a dot-only name resolves to the clone
// dir itself or its parent; refuse them here rather than relying on git
// declining a non-empty clone target.
function isDotOnlyName(name) {
  return /^\.+$/.test(name);
}

function extractGitHubRepoFromUrl(url) {
  if (!validateNonEmptyString(url)) return null;
  const match = url.trim().match(
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/
  );
  if (!match) return null;
  const owner = match[1];
  // Strip '.git' before the dot-only check: 'x/..git' leaves '.'. Only as a
  // suffix of a non-empty name, as validateGitHubUrl does: a repo literally
  // named '.git' stays '.git' rather than becoming '' (whose bridge marker
  // 'github.com/x/' would match any repo of owner x).
  const repo = match[2].replace(/(.)\.git$/, '$1');
  if (isDotOnlyName(owner) || isDotOnlyName(repo)) return null;
  return { owner, repo };
}

function toBridgeRepoKey(owner, repo) {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
}

// The map lives in the Radicle home, which a legacy profile's first launch
// after upgrade may still be carrying over (profile-paths.js, async, possibly
// GB). Always resolve it through prepareRadicleDataDir so neither a read caches
// an empty map for the session nor a write lands in the destination mid-copy
// (which would abort the carry-over, or be overwritten by it).
async function getBridgeMapPath() {
  return path.join(await prepareRadicleDataDir(), GITHUB_BRIDGE_MAP_FILE);
}

let bridgeMapLoading = null;

// Loads once per session. A failed Radicle-home preparation is not latched:
// the next call retries.
function loadBridgeMap() {
  if (bridgeMapLoaded) return Promise.resolve();
  if (!bridgeMapLoading) {
    bridgeMapLoading = (async () => {
      const mapPath = await getBridgeMapPath();
      bridgeMapLoaded = true;
      if (!fs.existsSync(mapPath)) return;
      try {
        const parsed = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        for (const [repoKey, rid] of Object.entries(parsed || {})) {
          if (
            validateNonEmptyString(repoKey)
            && validateNonEmptyString(rid)
            && !bridgeMapCache.has(repoKey)
          ) {
            bridgeMapCache.set(repoKey, normalizeRid(rid));
          }
        }
      } catch (err) {
        console.warn('[GitHubBridge] Failed to load bridge map:', err.message);
      }
    })().finally(() => {
      bridgeMapLoading = null;
    });
  }
  return bridgeMapLoading;
}

async function persistBridgeMap() {
  const mapPath = await getBridgeMapPath();
  fs.writeFileSync(mapPath, JSON.stringify(Object.fromEntries(bridgeMapCache), null, 2));
}

// Best-effort: a bridge that cannot be remembered is rediscovered from the
// repo description next time, so never let this fail an import.
async function rememberBridge(owner, repo, rid) {
  const normalizedRid = normalizeRid(rid);
  if (!validateNonEmptyString(owner) || !validateNonEmptyString(repo) || !normalizedRid) return;

  try {
    await loadBridgeMap();
    bridgeMapCache.set(toBridgeRepoKey(owner, repo), normalizedRid);
    await persistBridgeMap();
  } catch (err) {
    console.warn('[GitHubBridge] Failed to persist bridge map:', err.message);
  }
}

async function lookupBridge(owner, repo) {
  if (!validateNonEmptyString(owner) || !validateNonEmptyString(repo)) return null;
  try {
    await loadBridgeMap();
  } catch (err) {
    console.warn('[GitHubBridge] Failed to load bridge map:', err.message);
    return null;
  }
  return bridgeMapCache.get(toBridgeRepoKey(owner, repo)) || null;
}

/**
 * Strip ANSI escape codes from a string.
 */
function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

// Off the main thread (#513): a cloned repo can be large, and this runs at the
// end of every import. `force` already makes a missing dir a no-op.
async function cleanupTempDir(tempDir) {
  if (!tempDir) return;

  try {
    await fsOffload.removePath(tempDir, { recursive: true, force: true });
  } catch (err) {
    console.warn('[GitHubBridge] Cleanup failed:', err.message);
  } finally {
    activeTempDirs.delete(tempDir);
  }
}

/**
 * Validate a GitHub repository URL.
 * Accepts:
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo.git
 *   github.com/owner/repo
 *   owner/repo (shorthand)
 */
function validateGitHubUrl(url) {
  if (!validateNonEmptyString(url)) {
    return {
      valid: false,
      ...failure('INVALID_URL', 'Please enter a GitHub repository URL', { field: 'url' }),
    };
  }
  const input = url.trim().replace(/\/+$/, '');

  // Try full URL: https://github.com/owner/repo or github.com/owner/repo
  const fullMatch = input.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/
  );
  if (fullMatch && !isDotOnlyName(fullMatch[1]) && !isDotOnlyName(fullMatch[2])) {
    return {
      ...success(),
      valid: true,
      owner: fullMatch[1],
      repo: fullMatch[2],
      cloneUrl: `https://github.com/${fullMatch[1]}/${fullMatch[2]}.git`,
    };
  }

  // Try shorthand: owner/repo
  const shortMatch = input.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (shortMatch && !isDotOnlyName(shortMatch[1]) && !isDotOnlyName(shortMatch[2])) {
    return {
      ...success(),
      valid: true,
      owner: shortMatch[1],
      repo: shortMatch[2],
      cloneUrl: `https://github.com/${shortMatch[1]}/${shortMatch[2]}.git`,
    };
  }

  return {
    valid: false,
    ...failure(
      'INVALID_URL_FORMAT',
      'Invalid GitHub URL. Expected: https://github.com/owner/repo or owner/repo',
      { field: 'url', value: input }
    ),
  };
}

/**
 * Check if git is available on the system.
 */
async function checkGitAvailable() {
  try {
    const { stdout } = await execFileAsync('git', ['--version'], { timeout: 5000 });
    return { available: true, version: stdout.trim() };
  } catch {
    return { available: false, error: 'Git is not installed or not found in PATH' };
  }
}

const onService = () => radicleBackendKind() === 'service';

/**
 * Check if the native Radicle bridge is ready. Under the Radicle service
 * (plan B14), the freedom-radicled binary rather than the add-on; and while
 * an import runs the node is stopped for it, and started again after it, so
 * the check doesn't require it running then.
 */
function checkRadicleBridgeAvailable() {
  if (onService()) {
    if (!checkBinary()) {
      return {
        available: false,
        code: 'RADICLE_BINARY_MISSING',
        error: 'freedom-radicled binary not found',
      };
    }
  } else if (!embedded.isAvailable()) {
    return {
      available: false,
      code: 'RADICLE_ADDON_MISSING',
      error: 'Native Radicle addon not found',
    };
  }
  const importing = onService() && radicleImportPending();
  if (!importing && getCurrentStatus().status !== STATUS.RUNNING) {
    return {
      available: false,
      code: 'RADICLE_NOT_RUNNING',
      error: 'Radicle node is not running',
    };
  }
  const refusal = needsVaultFailure();
  if (refusal) return { available: false, code: refusal.code, error: refusal.message };
  return { available: true };
}

/**
 * Under the Radicle service, the import while the running node's key is a
 * throwaway one (freedom-core design 0008, `needs_vault`): refused in main
 * before anything is sent. `{ code, message }`, or null.
 */
function needsVaultFailure() {
  const refusal = radicleWriteRefusal();
  return refusal ? { code: 'RADICLE_NEEDS_VAULT', message: refusal.message } : null;
}

/**
 * Verify GitHub network reachability (best-effort prerequisite check).
 */
function checkNetworkAccess() {
  return new Promise((resolve) => {
    const req = https.request(
      'https://github.com/',
      { method: 'HEAD', timeout: 5000 },
      (res) => {
        res.resume();
        resolve({
          available: res.statusCode >= 200 && res.statusCode < 500,
        });
      }
    );

    req.on('error', () => {
      resolve({
        available: false,
        error: 'Network unavailable. Could not reach GitHub.',
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({
        available: false,
        error: 'Network check timed out while reaching GitHub.',
      });
    });
    req.end();
  });
}

async function checkImportPrerequisites() {
  const gitCheck = await checkGitAvailable();
  if (!gitCheck.available) {
    return {
      ...failure('GIT_UNAVAILABLE', gitCheck.error),
      step: 'checking-git',
    };
  }

  const radicleCheck = checkRadicleBridgeAvailable();
  if (!radicleCheck.available) {
    return {
      ...failure(radicleCheck.code, radicleCheck.error),
      step: 'checking-radicle',
    };
  }

  const networkCheck = await checkNetworkAccess();
  if (!networkCheck.available) {
    return {
      ...failure('NETWORK_UNAVAILABLE', networkCheck.error),
      step: 'checking-network',
    };
  }

  return success({
    gitVersion: gitCheck.version,
  });
}

async function checkExistingBridge(url) {
  const parsed = extractGitHubRepoFromUrl(url);
  if (!parsed) {
    return failure('INVALID_URL_FORMAT', 'Invalid GitHub repository URL');
  }

  const knownRid = await lookupBridge(parsed.owner, parsed.repo);
  if (knownRid) {
    return success({ bridged: true, rid: knownRid });
  }

  const marker = `github.com/${parsed.owner}/${parsed.repo}`.toLowerCase();
  let rid;
  try {
    rid = await findBridgedByDescription(marker);
  } catch (err) {
    // A read that failed proves nothing either way: the chrome shows the
    // bridge button for any answer but `bridged`, and the import itself
    // still finds a repository already in storage. The read's own text can
    // name the Radicle storage, so only its code is logged.
    console.warn('[GitHubBridge] Could not list the Radicle repositories:', err?.code || 'error');
    return failure(
      'BRIDGE_CHECK_FAILED',
      'Could not read the Radicle repositories to check for an existing bridge'
    );
  }
  if (rid) {
    await rememberBridge(parsed.owner, parsed.repo, rid);
    return success({ bridged: true, rid });
  }

  return success({ bridged: false });
}

/**
 * The first stored repository whose description names `marker`
 * (`github.com/<owner>/<repo>`, lowercased) and whose RID is valid, as its
 * RID without `rad:`; null if none. Under the freedom-radicled service, the
 * collected `list_repos` (freedom-core design 0008, "JSON results": the
 * bridge is its caller), matched in its scope, from which only the RID
 * leaves; under the add-on, `listRepos`. Rejects if the listing can't be
 * read.
 */
async function findBridgedByDescription(marker) {
  const match = (repos) => {
    for (const repo of repos) {
      const description = repo?.description || '';
      if (description.toLowerCase().includes(marker)) {
        const rid = normalizeRid(repo?.rid || '');
        if (rid) return rid;
      }
    }
    return null;
  };
  if (onService()) return embedded.callScoped('list_repos', {}, async (repos) => match(repos));
  return match(await embedded.listRepos());
}

function getFriendlyImportError(err, fallbackMessage) {
  const lower = fallbackMessage.toLowerCase();

  if (
    lower.includes('enotfound')
    || lower.includes('eai_again')
    || lower.includes('timed out')
    || lower.includes('could not resolve host')
    || lower.includes('connection refused')
    || lower.includes('failed to connect')
  ) {
    return {
      code: 'NETWORK_UNAVAILABLE',
      message: 'Network unavailable. Please check your internet connection and try again.',
    };
  }

  if (lower.includes('repository not found')) {
    return {
      code: 'REPOSITORY_NOT_FOUND',
      message: 'GitHub repository not found or not accessible.',
    };
  }

  if (err.killed && lower.includes('timed out')) {
    return {
      code: 'IMPORT_TIMEOUT',
      message: 'Import timed out. Please try again.',
    };
  }

  return {
    code: 'IMPORT_FAILED',
    message: fallbackMessage,
  };
}

/**
 * Fetch repository description from GitHub API (best-effort).
 */
function fetchGitHubDescription(owner, repo) {
  return new Promise((resolve) => {
    const req = https.get(
      `https://api.github.com/repos/${owner}/${repo}`,
      { headers: { 'User-Agent': 'Freedom-Browser' }, timeout: 5000 },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            resolve(json.description || '');
          } catch {
            resolve('');
          }
        });
      }
    );
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
  });
}

/**
 * The clone's directory. Under the Radicle service (plan B14; freedom-core
 * design 0010, D5) it is in the OS's temporary directory, outside every
 * protected root, named by its real path: the import process refuses a
 * working copy inside the profile's userData directory, a protected root,
 * as `unsupported_layout`. The add-on's import keeps the profile's.
 */
function createCloneDir() {
  if (!onService()) return createProfileTempDir('github-bridge');
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-github-bridge-')));
}

// The service's answer for a repository already in storage (freedom-core
// design 0008, Writes "Import"): `failed`, "<rid> already exists in storage".
const ALREADY_IN_STORAGE = / already exists in storage$/;

// Main's own refusals of an import on the service, before anything is
// sent (radicle-manager.js's importRepoOnService): their codes stand.
const MAIN_REFUSALS = new Set(['RADICLE_NOT_RUNNING', 'RADICLE_NEEDS_VAULT']);

/**
 * Import a public GitHub repository into Radicle.
 *
 * Steps: validate → check git → clone → native Radicle import.
 * Progress events are sent to the caller via IPC.
 *
 * Under the Radicle service (plan B14) the import is freedom-radicled's
 * one-shot import process (radicle-manager.js stops the node for it and
 * starts it again), and its answer is read as the service gives it: only
 * "already exists in storage" is an already-bridged repository, and
 * anything else fails the import with the service's message, an import
 * whose outcome is unknown among them. The git steps' errors are read as
 * today.
 */
async function importGitHubRepo(url, sender) {
  const sendProgress = (data) => {
    if (sender && !sender.isDestroyed()) {
      sender.send(IPC.GITHUB_BRIDGE_PROGRESS, data);
    }
  };

  let clonePath = null;
  let prereqStep = 'checking-prereqs';
  // The service's answer, or main's refusal, from here on (plan B14).
  let importCalled = false;

  try {
    // Step 1: Validate URL
    sendProgress({ step: 'validating', message: 'Validating GitHub URL...' });
    const validation = validateGitHubUrl(url);
    if (!validation.valid) {
      return failure(
        validation.error.code,
        validation.error.message,
        validation.error.details,
        { step: 'validating' }
      );
    }

    // Step 2: Check native Radicle and network prerequisites
    sendProgress({ step: 'checking-prereqs', message: 'Checking prerequisites...' });
    const prereqCheck = await checkImportPrerequisites();
    if (!prereqCheck.success) {
      return failure(
        prereqCheck.error.code,
        prereqCheck.error.message,
        prereqCheck.error.details,
        { step: prereqCheck.step || prereqStep }
      );
    }

    // Step 4: Clone
    sendProgress({ step: 'cloning', message: `Cloning ${validation.owner}/${validation.repo}...` });
    clonePath = createCloneDir();
    activeTempDirs.add(clonePath);

    const repoDir = path.join(clonePath, validation.repo);
    await execFileAsync('git', ['clone', validation.cloneUrl, repoDir], {
      timeout: 300000, // 5 minutes
    });

    // Step 5: Detect default branch
    let defaultBranch = 'main';
    try {
      const { stdout: branchOut } = await execFileAsync(
        'git', ['symbolic-ref', '--short', 'HEAD'],
        { cwd: repoDir, timeout: 5000 }
      );
      defaultBranch = branchOut.trim() || 'main';
    } catch {
      // Fall back to 'main'
    }

    // Step 6: Fetch description from GitHub API (best-effort)
    const description = await fetchGitHubDescription(validation.owner, validation.repo);

    // Step 7: import directly into the in-process Radicle storage. The node
    // may have restarted during the clone: its admission is checked again,
    // with nothing awaited before the import's call.
    sendProgress({ step: 'initializing', message: 'Initializing Radicle project...' });
    const refusal = needsVaultFailure();
    if (refusal) {
      sendProgress({ step: 'error', message: refusal.message });
      return failure(refusal.code, refusal.message, undefined, { step: 'initializing' });
    }
    importCalled = onService();
    const { rid } = await embedded.importRepo(
      repoDir,
      validation.repo,
      description || `Imported from github.com/${validation.owner}/${validation.repo}`,
      defaultBranch
    );
    const normalizedRid =
      typeof rid === 'string' && /^rad:z[1-9A-HJ-NP-Za-km-z]{20,60}$/.test(rid)
        ? rid
        : null;
    if (!normalizedRid) {
      throw new Error('Native Radicle import returned an invalid repository ID');
    }

    sendProgress({ step: 'success', message: 'Repository seeded successfully!' });
    console.log(
      `[GitHubBridge] Success: ${validation.owner}/${validation.repo} -> ${normalizedRid}`
    );
    await rememberBridge(validation.owner, validation.repo, normalizedRid);

    return {
      ...success(),
      rid: normalizedRid.slice(4),
      name: validation.repo,
      owner: validation.owner,
      description,
    };
  } catch (err) {
    console.error('[GitHubBridge] Import failed:', err.message);

    const stderrStr = stripAnsi(err.stderr?.toString() || '');
    const fallbackMessage = stderrStr || stripAnsi(err.message);
    if (importCalled && MAIN_REFUSALS.has(err?.code)) {
      sendProgress({ step: 'error', message: fallbackMessage });
      return failure(err.code, fallbackMessage, undefined, { step: 'initializing' });
    }
    const ridMatch = fallbackMessage.match(/rad:z[a-zA-Z0-9]+/);
    const ridFromError = ridMatch ? ridMatch[0].slice(4) : null;
    const parsed = extractGitHubRepoFromUrl(url);
    const alreadyBridged = importCalled
      ? err?.code === 'failed' && ALREADY_IN_STORAGE.test(fallbackMessage)
      : /already (exists|initialized)|already a radicle project|project exists/i.test(
        fallbackMessage
      );

    if (alreadyBridged) {
      if (parsed && ridFromError) {
        await rememberBridge(parsed.owner, parsed.repo, ridFromError);
      }
      return failure(
        'ALREADY_BRIDGED',
        'This GitHub repository is already bridged to Radicle.',
        ridFromError ? { rid: ridFromError } : undefined,
        {
          step: 'initializing',
          rid: ridFromError || (parsed ? await lookupBridge(parsed.owner, parsed.repo) : null),
        }
      );
    }

    const friendlyError = importCalled
      ? { code: 'IMPORT_FAILED', message: fallbackMessage }
      : getFriendlyImportError(err, fallbackMessage);

    sendProgress({ step: 'error', message: friendlyError.message });

    return failure(friendlyError.code, friendlyError.message);
  } finally {
    await cleanupTempDir(clonePath);
  }
}

/**
 * Clean up any remaining temp directories (called on app quit).
 */
function cleanupTempDirs() {
  for (const dir of activeTempDirs) {
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        console.log('[GitHubBridge] Cleaned up temp dir:', dir);
      }
    } catch (err) {
      console.warn('[GitHubBridge] Failed to cleanup:', dir, err.message);
    }
  }
  activeTempDirs.clear();
}

/**
 * Register IPC handlers for the GitHub bridge.
 */
function registerGithubBridgeIpc() {
  console.log('[GitHubBridge] Registering IPC handlers');
  const radicleDisabledFailure = () =>
    failure('RADICLE_DISABLED', 'Radicle is disabled for this profile');
  const ensureRadicleEnabled = () => !isDisabledForProfile();
  // PRIVATE MODE GUARD (R-9; freedom-core design 0008, Main's side): under
  // the Radicle service, an import writes a lasting repository and its
  // seeding policy into storage, which a private window must not leave
  // behind. isPrivateSender fails closed.
  const privateRefusal = (event) =>
    onService() && isPrivateSender(event)
      ? failure('RADICLE_PRIVATE_WINDOW', 'Importing is not available in private windows')
      : null;

  ipcMain.handle(IPC.GITHUB_BRIDGE_IMPORT, async (event, url) => {
    if (!ensureRadicleEnabled()) {
      return radicleDisabledFailure();
    }
    const refused = privateRefusal(event);
    if (refused) return refused;
    if (!validateNonEmptyString(url)) {
      return failure('INVALID_URL', 'Missing GitHub URL', { field: 'url' });
    }
    return await importGitHubRepo(url, event.sender);
  });

  ipcMain.handle(IPC.GITHUB_BRIDGE_CHECK_GIT, async () => {
    return await checkGitAvailable();
  });

  ipcMain.handle(IPC.GITHUB_BRIDGE_CHECK_PREREQUISITES, async (event) => {
    if (!ensureRadicleEnabled()) {
      return radicleDisabledFailure();
    }
    const refused = privateRefusal(event);
    if (refused) return refused;
    return await checkImportPrerequisites();
  });

  ipcMain.handle(IPC.GITHUB_BRIDGE_VALIDATE_URL, (_event, url) => {
    return validateGitHubUrl(url);
  });

  ipcMain.handle(IPC.GITHUB_BRIDGE_CHECK_EXISTING, async (_event, url) => {
    if (!ensureRadicleEnabled()) {
      return radicleDisabledFailure();
    }
    if (!validateNonEmptyString(url)) {
      return failure('INVALID_URL', 'Missing GitHub URL', { field: 'url' });
    }
    return await checkExistingBridge(url);
  });
}

module.exports = {
  registerGithubBridgeIpc,
  cleanupTempDirs,
  validateGitHubUrl,
};
