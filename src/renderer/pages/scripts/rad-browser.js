// Radicle Browser JavaScript
/* global marked, hljs, DOMPurify */
// =============================================
// STATE & CONFIGURATION
// =============================================

const params = new URLSearchParams(window.location.search);
const rid = params.get('rid');
const base = params.get('base');
const PUBLIC_SEED = 'https://seed.radicle.xyz';

// App state
let repoMeta = null; // Repo metadata from API root
let headSha = null; // HEAD commit SHA
let pinnedRevision = false; // true when the URL selects a historical commit
let projectName = ''; // Repo name
let currentView = null; // 'root' | 'tree' | 'blob'
let currentPath = ''; // Current path within repo
let previewUrl = null; // The object URL of the image the file view shows

// DOM elements
const displayRid = document.getElementById('display-rid');
const loadingState = document.getElementById('loading-state');
const errorState = document.getElementById('error-state');
const successState = document.getElementById('success-state');
const connectionError = document.getElementById('connection-error');
const radicleDisabledError = document.getElementById('radicle-disabled-error');
const invalidRidError = document.getElementById('invalid-rid-error');
const errorRid = document.getElementById('error-rid');
const seedBtn = document.getElementById('seed-btn');
const seedStatus = document.getElementById('seed-status');
const seedPrivateNote = document.getElementById('seed-private-note');
const repoCount = document.getElementById('repo-count');
const repoList = document.getElementById('repo-list');
const networkCount = document.getElementById('network-count');
const networkList = document.getElementById('network-list');
const invalidRidInput = document.getElementById('invalid-rid-input');

// Code browser elements
const repoHeaderEl = document.getElementById('repo-header');
const statsBarEl = document.getElementById('stats-bar');
const breadcrumbEl = document.getElementById('breadcrumb-container');
const lastCommitEl = document.getElementById('last-commit');
const fileTreeEl = document.getElementById('file-tree-container');
const fileViewerEl = document.getElementById('file-viewer-container');
const readmeEl = document.getElementById('readme-container');

// Set up highlight.js theme from the resolved Appearance theme. The webview
// preload stamps `data-theme` on <html> before this script runs and rewrites
// it whenever the setting (or, under "system", the OS scheme) changes, so the
// syntax theme follows the same source of truth as the stylesheet instead of
// reading prefers-color-scheme directly (#233).
function updateHljsTheme() {
  const link = document.getElementById('hljs-theme');
  if (document.documentElement.getAttribute('data-theme') === 'light') {
    link.href = '../vendor/hljs-github-light.css';
  } else {
    link.href = '../vendor/hljs-github-dark.css';
  }
}
updateHljsTheme();
new MutationObserver(updateHljsTheme).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['data-theme'],
});

// Show RID in header
displayRid.textContent = rid ? `rad://${rid}` : 'rad://…';

// =============================================
// UTILITIES
// =============================================

// Safe in both text and quoted-attribute contexts. The textContent →
// innerHTML trick escapes & < > but NOT quotes, and this page interpolates
// repository-supplied names (file paths, RIDs) into data-* attributes — a file
// named `x" onmouseover="…` would break out and run with full freedomAPI
// access on this privileged internal page.
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

// Counts from the node or a public seed (seeders, delegates, commits, …) are
// interpolated into innerHTML as bare numbers. The JSON is remote data, so a
// hostile seed can send a string where a number belongs; coerce instead of
// trusting the type, so only digits ever reach the markup.
function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const FULL_REVISION_RE = /^[0-9a-f]{40}$/;

function parseViewerPath(rawPath) {
  const path = String(rawPath || '').replace(/^\/+/, '');
  const [view, revision, ...rest] = path.split('/');
  if ((view === 'tree' || view === 'blob') && FULL_REVISION_RE.test(revision || '')) {
    const contentPath = rest.join('/');
    return {
      logicalPath: contentPath ? `${view}/${contentPath}` : '',
      revision,
    };
  }
  return { logicalPath: path, revision: null };
}

function serializeViewerPath(logicalPath, revision) {
  if (!revision) return logicalPath;
  if (logicalPath.startsWith('blob/')) {
    return `blob/${revision}/${logicalPath.slice(5)}`;
  }
  const treePath = logicalPath.startsWith('tree/') ? logicalPath.slice(5) : '';
  return `tree/${revision}${treePath ? `/${treePath}` : ''}`;
}

// Which commit the viewer reads at. An explicit object id carried by the
// deep link always wins — including when the repository has no resolvable
// head (no project payload, no usable remote), where it is the only thing
// that makes the repo browsable at all.
function resolveRevision(repoHead, requestedRevision) {
  return requestedRevision
    ? { sha: requestedRevision, pinned: true }
    : { sha: repoHead || null, pinned: false };
}

// Repository entry names are arbitrary text to this page — `100%.md`,
// `notes#1.md` and `a?b.txt` are all legal file names. The main-process
// boundary decodeURIComponent()s every path segment and rejects invalid
// escape sequences, so each segment must be encoded here: unencoded, `%`
// makes the decode throw (400) and `#`/`?` truncate the request URL.
function encodePathSegments(rawPath) {
  return String(rawPath ?? '')
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

// Internal viewer URL for a repository. The RID comes from a seed node's
// repository listing — attacker-controlled data — so it is encoded rather
// than interpolated: a value like `zabc&base=https://evil.example` would
// otherwise inject a `base` parameter that wins `URLSearchParams.get()` and
// point this privileged page's API reads at another origin.
function buildViewerHref(itemRid, apiBase) {
  const query = new URLSearchParams({ rid: String(itemRid ?? ''), base: String(apiBase ?? '') });
  return `rad-browser.html?${query.toString()}`;
}

function timeAgo(timestamp) {
  const seconds = Math.floor(Date.now() / 1000 - timestamp);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes !== 1 ? 's' : ''} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours !== 1 ? 's' : ''} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days !== 1 ? 's' : ''} ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} month${months !== 1 ? 's' : ''} ago`;
  const years = Math.floor(days / 365);
  return `${years} year${years !== 1 ? 's' : ''} ago`;
}

function formatNumber(n) {
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return String(n);
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0) + ' ' + sizes[i];
}

function getLanguage(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  const map = {
    rs: 'rust',
    js: 'javascript',
    ts: 'typescript',
    jsx: 'javascript',
    tsx: 'typescript',
    py: 'python',
    rb: 'ruby',
    go: 'go',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    hpp: 'cpp',
    cc: 'cpp',
    cs: 'csharp',
    java: 'java',
    kt: 'kotlin',
    swift: 'swift',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    fish: 'bash',
    ps1: 'powershell',
    html: 'xml',
    htm: 'xml',
    xml: 'xml',
    svg: 'xml',
    css: 'css',
    scss: 'scss',
    less: 'less',
    sass: 'scss',
    json: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    cfg: 'ini',
    conf: 'ini',
    md: 'markdown',
    markdown: 'markdown',
    sql: 'sql',
    graphql: 'graphql',
    gql: 'graphql',
    dockerfile: 'dockerfile',
    makefile: 'makefile',
    r: 'r',
    lua: 'lua',
    perl: 'perl',
    pl: 'perl',
    php: 'php',
    ex: 'elixir',
    exs: 'elixir',
    erl: 'erlang',
    hs: 'haskell',
    ml: 'ocaml',
    mli: 'ocaml',
    clj: 'clojure',
    vim: 'vim',
    diff: 'diff',
    patch: 'diff',
    tf: 'hcl',
    nix: 'nix',
    zig: 'zig',
    proto: 'protobuf',
    cmake: 'cmake',
  };
  return map[ext] || null;
}

function sortEntries(entries) {
  const dirs = entries.filter((e) => e.kind === 'tree' || e.kind === 'submodule');
  const files = entries.filter((e) => e.kind === 'blob');
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return [...dirs, ...files];
}

// Resolve a relative path against a base path
// e.g., resolvePath('docs/api', '../README.md') => 'README.md'
// e.g., resolvePath('', 'HACKING.md') => 'HACKING.md'
function resolvePath(basePath, relativePath) {
  // Handle absolute paths (starting with /)
  if (relativePath.startsWith('/')) {
    return relativePath.slice(1);
  }

  // Split base path into segments (empty string = root)
  const baseSegments = basePath ? basePath.split('/').filter(Boolean) : [];

  // Split relative path and process each segment
  const relSegments = relativePath.split('/').filter(Boolean);
  const result = [...baseSegments];

  for (const segment of relSegments) {
    if (segment === '..') {
      result.pop();
    } else if (segment !== '.') {
      result.push(segment);
    }
  }

  return result.join('/');
}

// Handle clicks on links within rendered markdown (README, etc.)
function handleMarkdownLinkClick(event) {
  const link = event.target.closest('a');
  if (!link) return;

  const href = link.getAttribute('href');
  if (!href) return;

  // Prevent default navigation
  event.preventDefault();

  // External URLs - open in new tab
  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
    window.freedomAPI?.openInNewTab?.(href);
    return;
  }

  // Anchor links - scroll within page
  if (href.startsWith('#')) {
    const target = document.querySelector(href);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth' });
    }
    return;
  }

  // Relative or absolute path within repo
  // Determine base path from current view
  let basePath = '';
  if (currentView === 'tree' && currentPath) {
    basePath = currentPath;
  } else if (currentView === 'blob' && currentPath) {
    // For blob view, base is the parent directory
    const lastSlash = currentPath.lastIndexOf('/');
    basePath = lastSlash > 0 ? currentPath.slice(0, lastSlash) : '';
  }

  // Resolve the path
  const resolvedPath = resolvePath(basePath, href);

  // Determine if it's likely a file or directory
  // Heuristic: if it has an extension, treat as blob; otherwise tree
  // Also handle trailing slash as directory
  const isDirectory =
    href.endsWith('/') || !resolvedPath.includes('.') || resolvedPath.endsWith('/');

  if (isDirectory) {
    const cleanPath = resolvedPath.replace(/\/$/, '');
    navigate(cleanPath ? `tree/${cleanPath}` : '');
  } else {
    navigate(`blob/${resolvedPath}`);
  }
}

// =============================================
// DATA FETCHING
// =============================================

// Repo-scoped API root. The RID is encoded as a single path segment (the
// main process decodes it back before validating), so it can never widen
// the path it sits in.
const repoApiRoot = `${base}/api/v1/repos/rad:${encodeURIComponent(rid ?? '')}`;

async function fetchRepoMeta() {
  const res = await fetch(repoApiRoot);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function fetchTree(sha, path) {
  const encoded = encodePathSegments(path);
  const url = encoded
    ? `${repoApiRoot}/tree/${sha}/${encoded}`
    : `${repoApiRoot}/tree/${sha}/`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function fetchBlob(sha, path) {
  const res = await fetch(`${repoApiRoot}/blob/${sha}/${encodePathSegments(path)}`);
  if (res.status === 413) {
    // Too large to show as text. Whether its raw bytes can still be
    // downloaded is the raw endpoint's answer to a HEAD: 413 past its own
    // cap. Any other failure of the HEAD leaves the download offered.
    let downloadable = true;
    try {
      const head = await fetch(rawFileUrl(sha, path), { method: 'HEAD' });
      downloadable = head.status !== 413;
    } catch (err) {
      console.error('Error checking file size:', err);
    }
    return { name: path.split('/').pop(), tooLarge: true, downloadable };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

// A file's bytes at a commit, from the raw endpoint.
function rawFileUrl(sha, path) {
  return `${repoApiRoot}/raw/${sha}/${encodePathSegments(path)}`;
}

// The extensions the raw endpoint serves as images, which the file view
// shows; every other binary file is offered as a download only.
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico']);

function isImageFile(name) {
  return IMAGE_EXTENSIONS.has(String(name).split('.').pop().toLowerCase());
}

async function fetchRawFile(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.blob();
}

// The viewer saves a file from its own bytes, fetched here: a radapi: URL
// is served only to this page's requests.
async function downloadRawFile(url, name) {
  const objectUrl = URL.createObjectURL(await fetchRawFile(url));
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

async function fetchReadme(sha) {
  try {
    const res = await fetch(`${repoApiRoot}/readme/${sha}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchStats(sha) {
  try {
    const res = await fetch(`${repoApiRoot}/stats/tree/${sha}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchRemotes() {
  try {
    const res = await fetch(`${repoApiRoot}/remotes`);
    if (!res.ok) return [];
    return await res.json();
  } catch {
    return [];
  }
}

// Get head SHA from delegates' remotes (fallback when xyz.radicle.project is missing)
function getHeadFromRemotes(remotes, defaultBranch) {
  // Find delegates (canonical sources)
  const delegates = remotes.filter((r) => r.delegate);
  const branches = [defaultBranch, 'master', 'main'].filter(Boolean);

  for (const delegate of delegates) {
    const heads = delegate.heads || {};
    for (const branch of branches) {
      if (heads[branch]) {
        return { sha: heads[branch], branch };
      }
    }
  }

  // Fallback: try any remote with master/main
  for (const remote of remotes) {
    const heads = remote.heads || {};
    for (const branch of branches) {
      if (heads[branch]) {
        return { sha: heads[branch], branch };
      }
    }
  }

  return null;
}

// =============================================
// RENDERING
// =============================================

function renderRepoHeader(meta) {
  const project = meta.payloads?.['xyz.radicle.project']?.data || {};

  const name = project.name || `rad:${rid}`;
  const desc = project.description || '';
  const visibility = meta.visibility?.type || 'public';
  const delegates = toCount(meta.delegates?.length);
  const seeding = toCount(meta.seeding);

  projectName = name;

  // Update page header
  document.querySelector('.header-text h1').textContent = name;

  let html = `
      <h2>${escapeHtml(name)}</h2>
      ${desc ? `<p class="description">${escapeHtml(desc)}</p>` : ''}
      <div class="repo-meta">
        <div class="repo-meta-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
            <circle cx="9" cy="7" r="4"/>
            <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
            <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
          </svg>
          <span class="value">${seeding} seeders</span>
        </div>
        <div class="repo-meta-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>
            <circle cx="9" cy="7" r="4"/>
          </svg>
          <span class="value">${delegates} delegate${delegates !== 1 ? 's' : ''}</span>
        </div>
        <div class="repo-meta-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"/>
            <path d="M12 6v6l4 2"/>
          </svg>
          <span class="value">${escapeHtml(visibility)}</span>
        </div>
      </div>
    `;
  repoHeaderEl.innerHTML = html;
}

function renderStats(stats) {
  if (!stats) {
    statsBarEl.classList.add('hidden');
    return;
  }
  statsBarEl.classList.remove('hidden');
  statsBarEl.innerHTML = `
      <div class="stat-item">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="4"/>
          <line x1="1.05" y1="12" x2="7" y2="12"/>
          <line x1="17.01" y1="12" x2="22.96" y2="12"/>
        </svg>
        <strong>${formatNumber(toCount(stats.commits))}</strong> commits
      </div>
      <div class="stat-item">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="6" y1="3" x2="6" y2="15"/>
          <circle cx="18" cy="6" r="3"/>
          <circle cx="6" cy="18" r="3"/>
          <path d="M18 9a9 9 0 0 1-9 9"/>
        </svg>
        <strong>${formatNumber(toCount(stats.branches))}</strong> branch${toCount(stats.branches) !== 1 ? 'es' : ''}
      </div>
      <div class="stat-item">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
          <circle cx="9" cy="7" r="4"/>
          <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
          <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
        </svg>
        <strong>${formatNumber(toCount(stats.contributors))}</strong> contributors
      </div>
    `;
}

function renderBreadcrumb(currentPath) {
  if (!currentPath) {
    breadcrumbEl.innerHTML = '';
    return;
  }

  const parts = currentPath.split('/').filter(Boolean);
  let html = '<nav class="breadcrumb">';
  html += `<a href="#" data-nav="root">${escapeHtml(projectName)}</a>`;

  let accumulated = '';
  for (let i = 0; i < parts.length; i++) {
    html += '<span class="separator">/</span>';
    accumulated += (accumulated ? '/' : '') + parts[i];
    if (i === parts.length - 1) {
      html += `<span class="current">${escapeHtml(parts[i])}</span>`;
    } else {
      html += `<a href="#" data-nav="tree" data-path="${escapeHtml(accumulated)}">${escapeHtml(parts[i])}</a>`;
    }
  }

  html += '</nav>';
  breadcrumbEl.innerHTML = html;

  // Bind click handlers
  breadcrumbEl.querySelectorAll('a').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const nav = a.dataset.nav;
      if (nav === 'root') {
        navigate('');
      } else if (nav === 'tree') {
        navigate('tree/' + a.dataset.path);
      }
    });
  });
}

function renderLastCommit(commit) {
  if (!commit) {
    lastCommitEl.classList.add('hidden');
    return;
  }
  lastCommitEl.classList.remove('hidden');
  lastCommitEl.className = 'last-commit';

  const author = commit.author?.name || commit.committer?.name || 'Unknown';
  const summary = commit.summary || '';
  const sha = String(commit.id || '').slice(0, 7);
  const time = commit.committer?.time ? timeAgo(commit.committer.time) : '';

  lastCommitEl.innerHTML = `
      <span class="commit-author">${escapeHtml(author)}</span>
      <span class="commit-message">${escapeHtml(summary)}</span>
      ${sha ? `<span class="commit-sha">${escapeHtml(sha)}</span>` : ''}
      ${time ? `<span class="commit-time">${escapeHtml(time)}</span>` : ''}
    `;
}

function renderTree(tree) {
  const entries = sortEntries(tree.entries || []);
  if (entries.length === 0) {
    fileTreeEl.innerHTML = '<div class="empty-state"><p>Empty directory</p></div>';
    return;
  }

  const hasCommitHeader = !lastCommitEl.classList.contains('hidden');
  let html = `<div class="file-tree${hasCommitHeader ? '' : ' no-commit-header'}">`;

  for (const entry of entries) {
    const isDir = entry.kind === 'tree';
    const isSub = entry.kind === 'submodule';
    let icon, iconClass, nameClass;

    if (isDir) {
      icon =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
      iconClass = 'folder';
      nameClass = 'name folder-name';
    } else if (isSub) {
      icon =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
      iconClass = 'submodule';
      nameClass = 'name';
    } else {
      icon =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
      iconClass = 'file';
      nameClass = 'name';
    }

    const entryPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
    const navType = isDir || isSub ? 'tree' : 'blob';

    html += `
        <div class="file-tree-row" data-nav="${navType}" data-path="${escapeHtml(entryPath)}">
          <span class="icon ${iconClass}">${icon}</span>
          <span class="${nameClass}">${escapeHtml(entry.name)}</span>
        </div>
      `;
  }

  html += '</div>';
  fileTreeEl.innerHTML = html;

  // Bind click handlers
  fileTreeEl.querySelectorAll('.file-tree-row').forEach((row) => {
    row.addEventListener('click', () => {
      const nav = row.dataset.nav;
      const path = row.dataset.path;
      navigate(nav + '/' + path);
    });
  });
}

function renderReadme(blob) {
  if (!blob || !blob.content) {
    readmeEl.innerHTML = '';
    return;
  }

  // Configure marked with highlight.js
  const renderer = new marked.Renderer();
  renderer.code = function ({ text, lang }) {
    let highlighted;
    if (lang && hljs.getLanguage(lang)) {
      highlighted = hljs.highlight(text, { language: lang }).value;
    } else {
      highlighted = hljs.highlightAuto(text).value;
    }
    return `<pre><code class="hljs">${highlighted}</code></pre>`;
  };

  marked.setOptions({
    renderer: renderer,
    gfm: true,
    breaks: false,
  });

  const rawHtml = marked.parse(blob.content);
  const cleanHtml = DOMPurify.sanitize(rawHtml);

  readmeEl.innerHTML = `
      <div class="readme-section">
        <div class="readme-header">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
            <polyline points="14 2 14 8 20 8"/>
          </svg>
          ${escapeHtml(blob.name || 'README.md')}
        </div>
        <div class="readme-body">
          <div class="markdown-body">${cleanHtml}</div>
        </div>
      </div>
    `;

  // Intercept link clicks to navigate within the repo
  // Use a flag to ensure we only add the listener once
  if (!readmeEl._hasLinkHandler) {
    readmeEl.addEventListener('click', handleMarkdownLinkClick);
    readmeEl._hasLinkHandler = true;
  }
}

function downloadLink(url, name) {
  return `<a class="file-download" href="${escapeHtml(url)}" download="${escapeHtml(name)}">Download</a>`;
}

function wireDownloadLink() {
  const link = fileViewerEl.querySelector('.file-download');
  if (!link) return;
  let busy = false;
  link.addEventListener('click', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    link.textContent = 'Downloading…';
    try {
      await downloadRawFile(link.getAttribute('href'), link.getAttribute('download'));
      link.textContent = 'Download';
    } catch (err) {
      console.error('Error downloading file:', err);
      link.textContent = 'Download failed';
    } finally {
      busy = false;
    }
  });
}

async function showImage(url, name) {
  const holder = fileViewerEl.querySelector('.file-viewer-image');
  try {
    const bytes = await fetchRawFile(url);
    // The view moved on while the image loaded.
    if (!holder.isConnected) return;
    previewUrl = URL.createObjectURL(bytes);
    const image = document.createElement('img');
    image.alt = name;
    image.src = previewUrl;
    holder.replaceChildren(image);
  } catch (err) {
    console.error('Error loading image:', err);
    if (holder.isConnected) holder.textContent = 'Could not load image';
  }
}

function renderBlob(blob, rawUrl) {
  if (!blob) {
    fileViewerEl.innerHTML = '<div class="empty-state"><p>Could not load file</p></div>';
    return;
  }

  const name = blob.name || '';
  if (blob.binary || blob.tooLarge) {
    const image = !blob.tooLarge && isImageFile(name);
    // Past the raw endpoint's cap too, it can't be downloaded either.
    const download = blob.tooLarge && blob.downloadable === false ? '' : downloadLink(rawUrl, name);
    let body = '<div class="file-viewer-image"></div>';
    if (blob.tooLarge && !download) {
      body = '<div class="file-viewer-binary">Too large to open or download here</div>';
    } else if (blob.tooLarge) {
      body = '<div class="file-viewer-binary">Too large to show here</div>';
    } else if (!image) {
      body = '<div class="file-viewer-binary">Binary file</div>';
    }
    fileViewerEl.innerHTML = `
        <div class="file-viewer">
          <div class="file-viewer-header">
            <div class="file-info">
              <span>${escapeHtml(name)}</span>
            </div>
            ${download}
          </div>
          ${body}
        </div>
      `;
    wireDownloadLink();
    if (image) showImage(rawUrl, name);
    return;
  }

  const content = blob.content || '';
  const lines = content.split('\n');
  // Remove trailing empty line from split
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const lineCount = lines.length;
  const byteSize = new TextEncoder().encode(content).length;
  const lang = getLanguage(name);

  let html = `
      <div class="file-viewer">
        <div class="file-viewer-header">
          <div class="file-info">
            <span>${escapeHtml(name)}</span>
            <span>${lineCount} line${lineCount !== 1 ? 's' : ''}</span>
            <span>${formatBytes(byteSize)}</span>
          </div>
          ${downloadLink(rawUrl, name)}
        </div>
    `;

  // For large files, skip highlighting
  if (byteSize > 100 * 1024) {
    html += `<div class="file-viewer-plain">${escapeHtml(content)}</div>`;
  } else {
    let highlighted;
    if (lang && hljs.getLanguage(lang)) {
      highlighted = hljs.highlight(content, { language: lang }).value;
    } else {
      highlighted = hljs.highlightAuto(content).value;
    }

    // Split highlighted content by lines
    const highlightedLines = highlighted.split('\n');
    // Remove trailing empty from split
    if (highlightedLines.length > 0 && highlightedLines[highlightedLines.length - 1] === '') {
      highlightedLines.pop();
    }

    html += '<div class="file-viewer-content"><table>';
    for (let i = 0; i < highlightedLines.length; i++) {
      html += `<tr><td class="line-number">${i + 1}</td><td class="line-code">${highlightedLines[i] || ' '}</td></tr>`;
    }
    html += '</table></div>';
  }

  html += '</div>';
  fileViewerEl.innerHTML = html;
  wireDownloadLink();
}

// =============================================
// NAVIGATION / ROUTING
// =============================================

async function navigate(newPath) {
  // Parse the path: "" = root, "tree/src/lib" = dir, "blob/src/main.rs" = file
  let viewType, viewPath;

  if (!newPath || newPath === '') {
    viewType = 'root';
    viewPath = '';
  } else if (newPath.startsWith('tree/')) {
    viewType = 'tree';
    viewPath = newPath.slice(5); // Remove "tree/"
  } else if (newPath.startsWith('blob/')) {
    viewType = 'blob';
    viewPath = newPath.slice(5); // Remove "blob/"
  } else {
    viewType = 'root';
    viewPath = '';
  }

  // Update URL
  const url = new URL(window.location);
  const serializedPath = serializeViewerPath(newPath, pinnedRevision ? headSha : null);
  if (serializedPath) {
    url.searchParams.set('path', serializedPath);
  } else {
    url.searchParams.delete('path');
  }
  history.pushState({ path: newPath }, '', url);

  await renderView(viewType, viewPath);
}

async function renderView(viewType, viewPath) {
  currentView = viewType;
  currentPath = viewPath;

  // Clear containers
  fileTreeEl.innerHTML = '';
  fileViewerEl.innerHTML = '';
  readmeEl.innerHTML = '';
  lastCommitEl.classList.add('hidden');
  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  if (viewType === 'root') {
    // Root view: stats + tree + readme
    renderBreadcrumb('');
    statsBarEl.classList.remove('hidden');

    try {
      // Show loading indicator in tree area
      fileTreeEl.innerHTML =
        '<div class="loading-inline"><div class="spinner"></div><span>Loading files…</span></div>';

      const [tree, readme] = await Promise.all([fetchTree(headSha, ''), fetchReadme(headSha)]);

      renderLastCommit(tree.lastCommit);
      renderTree(tree);
      renderReadme(readme);
    } catch (err) {
      console.error('Error loading root view:', err);
      fileTreeEl.innerHTML = '<div class="empty-state"><p>Failed to load file tree</p></div>';
    }
  } else if (viewType === 'tree') {
    // Subdirectory view
    renderBreadcrumb(viewPath);
    statsBarEl.classList.add('hidden');

    try {
      fileTreeEl.innerHTML =
        '<div class="loading-inline"><div class="spinner"></div><span>Loading files…</span></div>';

      const tree = await fetchTree(headSha, viewPath);
      renderLastCommit(tree.lastCommit);
      renderTree(tree);
    } catch (err) {
      console.error('Error loading tree:', err);
      fileTreeEl.innerHTML = '<div class="empty-state"><p>Failed to load directory</p></div>';
    }
  } else if (viewType === 'blob') {
    // File view
    renderBreadcrumb(viewPath);
    statsBarEl.classList.add('hidden');

    try {
      fileViewerEl.innerHTML =
        '<div class="loading-inline"><div class="spinner"></div><span>Loading file…</span></div>';

      const blob = await fetchBlob(headSha, viewPath);
      renderBlob(blob, rawFileUrl(headSha, viewPath));
    } catch (err) {
      console.error('Error loading blob:', err);
      fileViewerEl.innerHTML = '<div class="empty-state"><p>Failed to load file</p></div>';
    }
  }
}

// Handle browser back/forward
window.addEventListener('popstate', (e) => {
  if (!repoMeta) return; // Not in code browser mode
  const state = e.state;
  const path = state?.path || '';
  let viewType, viewPath;

  if (!path) {
    viewType = 'root';
    viewPath = '';
  } else if (path.startsWith('tree/')) {
    viewType = 'tree';
    viewPath = path.slice(5);
  } else if (path.startsWith('blob/')) {
    viewType = 'blob';
    viewPath = path.slice(5);
  } else {
    viewType = 'root';
    viewPath = '';
  }

  renderView(viewType, viewPath);
});

// =============================================
// ERROR STATE HELPERS (preserved from original)
// =============================================

function showState(state) {
  loadingState.classList.add('hidden');
  errorState.classList.add('hidden');
  successState.classList.add('hidden');
  connectionError.classList.add('hidden');
  radicleDisabledError.classList.add('hidden');
  invalidRidError.classList.add('hidden');

  if (state === 'loading') loadingState.classList.remove('hidden');
  else if (state === 'error') errorState.classList.remove('hidden');
  else if (state === 'success') successState.classList.remove('hidden');
  else if (state === 'connection-error') connectionError.classList.remove('hidden');
  else if (state === 'radicle-disabled') radicleDisabledError.classList.remove('hidden');
  else if (state === 'invalid-rid') invalidRidError.classList.remove('hidden');
}

async function fetchAvailableRepos() {
  try {
    const res = await fetch(`${base}/api/v1/repos?show=all`);
    if (!res.ok) return [];
    return await res.json();
  } catch (e) {
    console.error('Failed to fetch repos:', e);
    return [];
  }
}

function renderRepoList(repos) {
  repoCount.textContent = repos.length;

  if (repos.length === 0) {
    repoList.innerHTML = '<div class="empty-state"><p>No repositories seeded yet</p></div>';
    return;
  }

  repoList.innerHTML = repos
    .map((repo) => {
      const repoRid = (repo.rid || '').replace('rad:', '');
      const shortRid = repoRid.slice(0, 12) + '…';
      const repoData = repo.payloads?.['xyz.radicle.project']?.data || {};
      const name = repoData.name || repo.name || 'Unnamed';
      const desc = repoData.description || repo.description || 'No description';
      const seeders = toCount(repo.seeding);
      return `
        <div class="repo-item" data-rid="${escapeHtml(repoRid)}">
          <div class="repo-item-header">
            <span class="repo-item-name">${escapeHtml(name)}</span>
            <span class="repo-item-rid">${escapeHtml(shortRid)}</span>
          </div>
          <div class="repo-item-desc">${escapeHtml(desc)}</div>
          <div class="repo-item-meta">
            <span class="seeders">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                <circle cx="9" cy="7" r="4"/>
                <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
              </svg>
              ${seeders} seeders
            </span>
          </div>
        </div>
      `;
    })
    .join('');

  repoList.querySelectorAll('.repo-item').forEach((item) => {
    item.addEventListener('click', () => {
      const itemRid = item.dataset.rid;
      window.location.href = buildViewerHref(itemRid, base);
    });
  });
}

async function fetchNetworkRepos() {
  try {
    const res = await fetch(`${PUBLIC_SEED}/api/v1/repos?show=all`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const repos = await res.json();
    return repos.sort((a, b) => toCount(b.seeding) - toCount(a.seeding));
  } catch (e) {
    console.error('Failed to fetch network repos:', e);
    return [];
  }
}

function renderNetworkRepoList(repos) {
  networkCount.textContent = repos.length;

  if (repos.length === 0) {
    networkList.innerHTML =
      '<div class="empty-state"><p>Could not load network repositories</p></div>';
    return;
  }

  const topRepos = repos.slice(0, 20);

  networkList.innerHTML = topRepos
    .map((repo) => {
      const repoData = repo.payloads?.['xyz.radicle.project']?.data || {};
      const name = repoData.name || 'Unnamed';
      const desc = repoData.description || 'No description';
      const repoRid = (repo.rid || '').replace('rad:', '');
      const shortRid = repoRid.slice(0, 12) + '…';
      const seeders = toCount(repo.seeding);

      return `
        <div class="repo-item network" data-rid="${escapeHtml(repoRid)}">
          <div class="repo-item-header">
            <span class="repo-item-name">${escapeHtml(name)}</span>
            <span class="repo-item-rid">${escapeHtml(shortRid)}</span>
          </div>
          <div class="repo-item-desc">${escapeHtml(desc)}</div>
          <div class="repo-item-meta">
            <span class="seeders">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                <circle cx="9" cy="7" r="4"/>
                <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
              </svg>
              ${seeders} seeders
            </span>
          </div>
        </div>
      `;
    })
    .join('');

  networkList.querySelectorAll('.repo-item').forEach((item) => {
    item.addEventListener('click', () => {
      const itemRid = item.dataset.rid;
      window.location.href = buildViewerHref(itemRid, base);
    });
  });
}

function getErrorMessage(resultOrError) {
  if (!resultOrError) return 'Unknown error';
  if (typeof resultOrError.error === 'string') return resultOrError.error;
  if (resultOrError.error?.message) return resultOrError.error.message;
  if (resultOrError.message) return resultOrError.message;
  return 'Unknown error';
}

// The seed's line while it fetches: what the fetch is doing, and that it can
// take a while. One seed's fetch of a repository of heartwood's size takes
// about 5 minutes (#1448).
function seedProgressText(status) {
  return `${seedPhaseText(status)} A large repository can take several minutes.`;
}

function seedPhaseText(status) {
  const progress = status?.progress;
  switch (progress?.phase) {
    case 'resolving':
      return `Found ${progress.candidates} candidate peer${progress.candidates === 1 ? '' : 's'}…`;
    case 'connecting':
      return `Connecting to ${progress.addr || progress.nid} (${progress.index}/${progress.total})…`;
    case 'fetching':
      return `Fetching repository (${progress.index}/${progress.total})…`;
    case 'peer-failed':
      // The Radicle service may fold peer failures into one summary, with a
      // count and no position.
      if (Number.isInteger(progress.count)) {
        return `${progress.count} seed${progress.count === 1 ? '' : 's'} failed; trying another…`;
      }
      return `Trying another seed (${progress.index}/${progress.total})…`;
    default:
      return status.seedersKnown != null
        ? `Fetching from the network… (${status.seedersKnown} seeds known)`
        : 'Fetching from the network…';
  }
}

// Whether this window may seed (freedom-core design 0008, question 11): a
// private window only with Allow seeding from private windows on. Main
// answers from the window and the setting, and decides each seed itself
// too, so a page that can't ask keeps the button. Otherwise a note takes
// its place, naming where the setting is.
async function refreshSeedOffer() {
  let available = true;
  try {
    const answer = await window.freedomAPI?.getRadicleSeedAvailability?.();
    if (typeof answer?.available === 'boolean') available = answer.available;
  } catch {
    // Main refuses the seed itself if it must.
  }
  seedBtn.classList.toggle('hidden', !available);
  seedPrivateNote.classList.toggle('hidden', available);
}

// The repository-not-found state's Seed offer: shown by the window's
// availability, which follows the setting while the page is open. Wired
// once, however often the state is shown.
let seedOffered = false;
async function offerSeed() {
  await refreshSeedOffer();
  if (seedOffered) return;
  seedOffered = true;
  seedBtn.addEventListener('click', seedRepository);
  window.freedomAPI?.onSettingsUpdated?.(() => refreshSeedOffer());
}

// How long the page waits for the seed's last status before it stops
// watching. Main bounds a user's seed at 15 minutes (radicle-manager.js,
// SEED_FETCH_TIMEOUT_MS), the service answers within 30 s of that, and
// main's hang watchdog 15 s later: past all three, main has told the page.
const SEED_WATCH_MS = 17 * 60 * 1000;

// Whether storage has the repository now, by main's status read, which asks
// storage again (`inStorage`). A fetch can land after its own failure: one
// past its deadline goes on in the service (#1448). One read, when a seed
// ends otherwise, so a retry after an earlier fetch landed opens the
// repository rather than failing.
async function repositoryInStorage(requestedRid) {
  try {
    const result = await window.freedomAPI?.getRadicleSeedStatus?.(requestedRid);
    return result?.success === true && result.status?.inStorage === true;
  } catch {
    return false;
  }
}

async function seedRepository() {
  if (!rid) return;

  seedBtn.disabled = true;
  seedStatus.className = 'seed-status show seeding';
  seedStatus.textContent = 'Setting seeding policy…';

  let unsubscribe = () => {};
  let timeout;
  try {
    if (!window.freedomAPI?.seedRadicle) {
      throw new Error('Freedom API not available');
    }
    let resolveTerminal;
    let rejectTerminal;
    const terminal = new Promise((resolve, reject) => {
      resolveTerminal = resolve;
      rejectTerminal = reject;
    });
    const requestedRid = `rad:${rid}`;
    const handleStatus = (status) => {
      if (!status || status.rid !== requestedRid) return;
      if (status.inStorage || status.state === 'fetched') {
        resolveTerminal(status);
      } else if (status.state === 'failed') {
        rejectTerminal(
          new Error(
            status.lastError || 'The network fetch failed — no seed could deliver the repository'
          )
        );
      } else if (status.state === 'cancelled') {
        rejectTerminal(new Error('The network fetch was cancelled'));
      } else {
        seedStatus.textContent = seedProgressText(status);
      }
    };

    unsubscribe = window.freedomAPI.onRadicleSeedStatus?.(handleStatus) || (() => {});

    // seedRadicle writes the policy and starts a background network fetch.
    // Status transitions arrive over IPC; the invoke result is also fed into
    // the same handler so a fetch that completes immediately cannot race us.
    const result = await window.freedomAPI.seedRadicle(rid);
    // A private window's seed waits on main's prompt, and its Cancel leaves
    // the page as it was.
    if (result?.error?.code === 'RADICLE_SEED_CANCELLED') {
      seedBtn.disabled = false;
      seedStatus.className = 'seed-status';
      seedStatus.textContent = '';
      return;
    }
    if (!result.success) throw new Error(getErrorMessage(result));
    handleStatus(result.status);
    timeout = setTimeout(
      () =>
        rejectTerminal(
          new Error('The fetch is still running in the background — reload this page later')
        ),
      SEED_WATCH_MS
    );
    try {
      await terminal;
    } catch (err) {
      if (!(await repositoryInStorage(requestedRid))) throw err;
    }
    seedStatus.className = 'seed-status show success';
    seedStatus.textContent = 'Repository fetched! Reloading…';
    setTimeout(() => window.location.reload(), 800);
  } catch (err) {
    seedBtn.disabled = false;
    seedStatus.className = 'seed-status show error';
    seedStatus.textContent = `Could not fetch repository: ${err.message}`;
  } finally {
    if (timeout) clearTimeout(timeout);
    unsubscribe();
  }
}

// =============================================
// MAIN INIT
// =============================================

async function init() {
  if (params.get('error') === 'disabled') {
    const input = params.get('input') || '';
    displayRid.textContent = input || 'rad://…';
    showState('radicle-disabled');
    return;
  }

  // Handle invalid RID error (passed from navigation.js)
  if (params.get('error') === 'invalid-rid') {
    const input = params.get('input') || '';
    displayRid.textContent = input ? `rad://${input}` : 'rad://…';
    invalidRidInput.textContent = input || '(empty)';
    showState('invalid-rid');
    return;
  }

  if (!rid) {
    showState('error');
    errorRid.textContent = 'No RID provided';
    return;
  }

  errorRid.textContent = `rad://${rid}`;

  if (!base) {
    showState('connection-error');
    return;
  }

  // If navigation.js passed status=offline, verify the actual node status
  // This handles the case where user activates the node and then refreshes
  if (params.get('status') === 'offline') {
    try {
      const status = await window.freedomAPI?.getRadicleStatus?.();
      if (status?.status !== 'running') {
        // Node is still not running, show error immediately
        showState('connection-error');
        return;
      }
      // Node is now running, continue with normal flow
    } catch {
      // Couldn't check status, show error
      showState('connection-error');
      return;
    }
  }

  try {
    // First, check if we can connect to the node
    const nodeRes = await fetch(`${base}/`, {
      signal: AbortSignal.timeout(3000),
    }).catch(() => null);

    if (!nodeRes || !nodeRes.ok) {
      showState('connection-error');
      return;
    }

    // Fetch repo metadata
    const meta = await fetchRepoMeta();

    if (!meta) {
      // 404 — repository not found
      await offerSeed();
      showState('error');
      const repos = await fetchAvailableRepos();
      renderRepoList(repos);
      fetchNetworkRepos().then(renderNetworkRepoList);
      return;
    }

    // Success — we have the repo
    repoMeta = meta;
    const projectPayload = meta.payloads?.['xyz.radicle.project'];
    headSha = projectPayload?.meta?.head;
    let defaultBranch = projectPayload?.data?.defaultBranch;

    // Fallback: if no head SHA from project payload, try to get it from remotes
    if (!headSha) {
      const remotes = await fetchRemotes();
      const headInfo = getHeadFromRemotes(remotes, defaultBranch);
      if (headInfo) {
        headSha = headInfo.sha;
        defaultBranch = headInfo.branch;
      }
    }

    // A direct `rad://RID/tree/<commit>/...` or `/blob/<commit>/...`
    // pins all reads and subsequent in-repo navigation to that commit.
    // Resolved BEFORE the no-head bail-out below: an explicit object id in
    // the link is a revision the API can serve on its own, so a repo whose
    // head is unresolvable (no project payload, no usable remote) is still
    // browsable through the pinned link.
    const requested = parseViewerPath(params.get('path'));
    const urlPath = requested.logicalPath;
    const resolved = resolveRevision(headSha, requested.revision);
    headSha = resolved.sha;
    pinnedRevision = resolved.pinned;

    if (!headSha) {
      // No head SHA and no pinned revision — can't browse files
      showState('success');
      renderRepoHeader(meta);
      repoHeaderEl.insertAdjacentHTML(
        'beforeend',
        '<div class="empty-state no-history"><p>No commit history found for this repository</p></div>'
      );
      return;
    }

    showState('success');
    renderRepoHeader(meta);

    // Stats follow the selected revision, not necessarily default-branch HEAD.
    fetchStats(headSha).then(renderStats);

    // Set initial state in history
    if (!history.state) {
      history.replaceState({ path: urlPath }, '');
    }

    // Route to the right view
    let viewType = 'root';
    let viewPath = '';

    if (urlPath.startsWith('tree/')) {
      viewType = 'tree';
      viewPath = urlPath.slice(5);
    } else if (urlPath.startsWith('blob/')) {
      viewType = 'blob';
      viewPath = urlPath.slice(5);
    }

    await renderView(viewType, viewPath);
  } catch (err) {
    console.error('Error fetching repo:', err);
    if (err.name === 'TimeoutError' || err.message.includes('fetch')) {
      showState('connection-error');
    } else {
      await offerSeed();
      showState('error');
      const repos = await fetchAvailableRepos();
      renderRepoList(repos);
      fetchNetworkRepos().then(renderNetworkRepoList);
    }
  }
}

init();
// Paste JS here (everything between <script> and </script>)
