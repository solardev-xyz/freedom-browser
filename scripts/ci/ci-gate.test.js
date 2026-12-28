/**
 * Guard for the aggregate mechanisms in `.github/workflows/ci.yml`: the
 * `code-changed` and `renderer-changed` gates that decide which suites a
 * prose-only pull request skips, and the `ci-ok` job that is meant to
 * replace those individual job contexts in branch protection. As of
 * 2026-11-24 it has: the `main` ruleset requires `ci-ok` alone and puts pull
 * requests through a merge queue.
 *
 * Both are "never under-test" claims, and both fail silently when they are
 * wrong — a skipped job and a job nobody waits on are indistinguishable from a
 * green one on the pull request page. So they are pinned here:
 *
 * 1. Prose is an input to the jest suite. The doc<->code guards read
 *    `docs/features.md`, `CHANGELOG.md`, `docs/agent-playbooks/`
 *    and `docs/audits/evidence/`, and two `*.test.js` files live under
 *    `docs/` outright — every one of those paths is what the filter calls
 *    prose. Gating the `test` job on `code-changed` would let a docs edit that
 *    breaks one of them merge green and leave `main` red, which is the exact
 *    drift those guards exist to catch. So `test` must run unconditionally
 *    for as long as any jest file reads a prose path, and this derives both
 *    halves of that from the workflow and the tree rather than restating them.
 * 2. A gate that *fails* must run the suites it gates, not skip them. GitHub
 *    reports a job skipped by its own `if` — or skipped because a job it
 *    `needs` failed — as Success to branch protection, so a `code-changed`
 *    that died on a transient checkout/fetch error would, under the obvious
 *    `== 'true'`, hand a code pull request a green merge button with no
 *    Playwright or native-addon job having run. Every gated job must read
 *    `!= 'false'` behind `!cancelled()`, and a copy-pasted `== 'true'` on the
 *    next one has to fail here.
 * 3. `ci-ok` is only as complete as its `needs:` list. A job added to the
 *    workflow and forgotten there stops gating merges the moment branch
 *    protection names `ci-ok` alone.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..', '..');
const workflowPath = '.github/workflows/ci.yml';
const workflow = fs.readFileSync(path.join(repoRoot, workflowPath), 'utf8');

// Whole-line comments carry example paths and job names in prose; every
// assertion below is about what the runner does, so they go first.
const withoutComments = workflow
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

/** Every job in the workflow, mapped to its own block of the file. */
const jobs = () => {
  const body = withoutComments.split(/^jobs:[ \t]*$/m)[1];
  const blocks = new Map();
  let current = null;
  for (const line of body.split('\n')) {
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):[ \t]*$/);
    if (header) {
      current = header[1];
      blocks.set(current, []);
      continue;
    }
    if (current) blocks.get(current).push(line);
  }
  return new Map([...blocks].map(([name, lines]) => [name, lines.join('\n')]));
};

/** The job names a job waits on, inline (`needs: a`) or as a flow sequence. */
const needsOf = (block) => {
  const chunk = block.match(/^ {4}needs:[ \t]*([\s\S]*?)(?=^ {4}[A-Za-z]|$(?![\s\S]))/m);
  if (!chunk) return [];
  return chunk[1].match(/[A-Za-z0-9_-]+/g) || [];
};

// The filter the `code-changed` step actually runs, read out of the step
// rather than restated: a narrowed or widened prose list has to move this
// whole test with it.
const proseFilter = () => {
  // `-q?` so a reintroduced `grep -q` fails the drain guard below with its
  // own message rather than blanking every test that reads the filter.
  const found = withoutComments.match(/grep -q?vE '(\^\([^']+\))'/);
  expect(found).toBeTruthy();
  return new RegExp(found[1]);
};

/** How the gate classifies one changed path. */
const isProse = (relative) => proseFilter().test(relative);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'coverage',
  'ant-bin',
  'ipfs-bin',
  'myotis-bin',
  'arti-bin',
]);

// Every file jest's `**/*.test.js` testMatch picks up, repo-relative.
const jestFiles = (dir = repoRoot, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      jestFiles(path.join(dir, entry.name), out);
    } else if (entry.name.endsWith('.test.js')) {
      out.push(path.relative(repoRoot, path.join(dir, entry.name)).split(path.sep).join('/'));
    }
  }
  return out;
};

// A `path.join(__dirname, …)`/`path.resolve(__dirname, …)` built from string
// literals — the one shape every doc<->code guard in this repo uses to reach
// out of its own directory. Only the literal head of the expression is read,
// so `'…/captures/' + network` still resolves to the directory it walks into,
// and a path built from a variable resolves to nothing rather than to a guess.
const DIRNAME_PATH = /path\.(?:join|resolve)\(\s*__dirname\s*,((?:\s*(?:'[^']*'|"[^"]*")\s*,?)+)/g;

/** The prose paths a source file reads, if any. */
const proseReadsIn = (source, fromDir) => {
  const hits = new Set();
  for (const [, args] of source.matchAll(DIRNAME_PATH)) {
    const parts = (args.match(/'[^']*'|"[^"]*"/g) || []).map((literal) => literal.slice(1, -1));
    const resolved = path.resolve(fromDir, ...parts);
    if (!resolved.startsWith(repoRoot + path.sep) || !fs.existsSync(resolved)) continue;
    const relative = path.relative(repoRoot, resolved).split(path.sep).join('/');
    if (isProse(relative)) hits.add(relative);
  }
  return [...hits];
};

// This file's own detector tests name real docs, so it would answer the sweep
// below all by itself — and keep answering it after the last real guard was
// deleted. It is evidence about the detector, not about the suite.
const SELF = 'scripts/ci/ci-gate.test.js';

/** Jest files the gate would classify as prose, or that read prose. */
const jestFilesTiedToProse = () =>
  jestFiles()
    .filter((file) => file !== SELF)
    .map((file) => ({
      file,
      reads: isProse(file)
        ? [file]
        : proseReadsIn(
            fs.readFileSync(path.join(repoRoot, file), 'utf8'),
            path.dirname(path.join(repoRoot, file))
          ),
    }))
    .filter(({ reads }) => reads.length > 0);

describe('the code-changed prose filter', () => {
  it.each([
    'CHANGELOG.md',
    'changelog.d/fixed--a-thing.md',
    'docs/features.md',
    'docs/agent-playbooks/merge-process.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
  ])('classifies %s as prose', (file) => {
    expect(isProse(file)).toBe(true);
  });

  it.each([
    'src/shared/shortcuts.js',
    'package.json',
    'scripts/assemble-changelog.js',
    '.github/workflows/ci.yml',
    'test-e2e/settings.spec.js',
    'src/renderer/pages/settings.html',
  ])('classifies %s as code', (file) => {
    expect(isProse(file)).toBe(false);
  });
});

// The sweep below only ever proves a positive about today's tree. These pin
// what the detector actually recognises, so it cannot quietly stop seeing the
// reads that justify the ungated `test` job.
describe('the prose-read detector', () => {
  it('sees a doc reached through path.join segments', () => {
    expect(proseReadsIn(`path.join(__dirname, 'docs', 'features.md')`, repoRoot)).toEqual([
      'docs/features.md',
    ]);
  });

  it('sees a doc reached through a relative path.resolve', () => {
    expect(
      proseReadsIn(
        `path.resolve(__dirname, '../../docs/features.md')`,
        path.join(repoRoot, 'src/shared')
      )
    ).toEqual(['docs/features.md']);
  });

  it('sees the directory a concatenated path walks into', () => {
    expect(
      proseReadsIn(
        `path.resolve(__dirname, '../../../docs/audits/evidence/' + network)`,
        path.join(repoRoot, 'src/main/myotis')
      )
    ).toEqual(['docs/audits/evidence']);
  });

  it('does not fire on a code path, or on a path that does not exist', () => {
    expect(proseReadsIn(`path.join(__dirname, 'src', 'shared', 'shortcuts.js')`, repoRoot)).toEqual(
      []
    );
    expect(proseReadsIn(`path.join(__dirname, 'docs', 'no-such-doc.md')`, repoRoot)).toEqual([]);
  });
});

describe('the test job', () => {
  it('has prose in its own input: the doc<->code guards read it', () => {
    // Named individually rather than as a count, so the failure reads as
    // "these guards are what makes the assertion below load-bearing".
    expect(
      jestFilesTiedToProse()
        .map(({ file }) => file)
        .sort()
    ).not.toEqual([]);
  });

  it('runs on every pull request, because of that', () => {
    const block = jobs().get('test');
    expect(block).toBeTruthy();
    // The message a re-gate should read: the jest suite is where this repo's
    // doc<->code guards live, so skipping it on a prose-only pull request is
    // under-testing, not saving 100 seconds.
    expect({
      tiedToProse: jestFilesTiedToProse().length > 0,
      gated: needsOf(block).includes('code-changed') || /code-changed\.outputs/.test(block),
    }).toEqual({ tiedToProse: true, gated: false });
  });

  it('still runs the whole jest suite, not a subset', () => {
    // A `test` job narrowed to named files would drop the guards out of CI
    // just as effectively as the gate would.
    expect(jobs().get('test')).toContain('run: npm run test:coverage');
  });
});

describe('the triggers', () => {
  /**
   * The `branches:` filter under `on: push:`, as the patterns it lists.
   *
   * Read as patterns and matched against real branch names below rather than
   * pinned as text: the list is a claim about which branches keep their push
   * run, and `branches: [main]` looks just as correct as the right answer
   * until you ask it about `release/0.9.0`.
   */
  const pushBranches = () => {
    const on = withoutComments.match(/^on:\n([\s\S]*?)^[a-z]/m);
    expect(on).toBeTruthy();
    const push = on[1].match(/^ {2}push:\n((?: {4,}\S.*\n)*)/m);
    expect(push).toBeTruthy();
    const inline = push[1].match(/^ {4}branches: \[(.*)\]$/m);
    const block = push[1].match(/^ {4}branches:[ \t]*\n((?: {6}- .*\n)+)/m);
    const listed = inline
      ? inline[1].split(',')
      : (block ? block[1].split('\n') : []).map((line) => line.replace(/^ *- */, ''));
    const patterns = listed
      .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    // An unfiltered `push:` (no `branches:` at all) is the state this filter
    // replaced, and would read as "nothing listed" rather than a failure.
    expect(patterns).not.toEqual([]);
    return patterns;
  };

  /** GitHub's branch-filter glob: `*` stops at a `/`, `**` does not. */
  const matches = (pattern, ref) => {
    const literal = (text) => text.replace(/[.+^${}()|[\]\\?]/g, '\\$&');
    const source = pattern
      .split('**')
      .map((between) => between.split('*').map(literal).join('[^/]*'))
      .join('.*');
    return new RegExp(`^${source}$`).test(ref);
  };

  const covers = (ref) => pushBranches().some((pattern) => matches(pattern, ref));

  /** The events under `on:`, as that block's own top-level keys. */
  const triggers = () => {
    const on = withoutComments.match(/^on:\n([\s\S]*?)^[a-z]/m);
    expect(on).toBeTruthy();
    return (on[1].match(/^ {2}([a-z_]+):/gm) || []).map((line) => line.trim().replace(':', ''));
  };

  it('are the whole set, not just the two a pull request sees', () => {
    // Pinned as the exact set, because the failure this exists to catch is a
    // trigger that is *missing*: a `branches:` filter narrow enough to drop
    // the duplicate feature-branch push also drops every ref an automation
    // pushes, and nothing else in this file would notice. Adding a trigger
    // should have to say so here.
    expect(triggers().sort()).toEqual(['merge_group', 'pull_request', 'push', 'workflow_dispatch']);
  });

  it('report on a merge queue head, which no other trigger reaches', () => {
    // A merge queue pushes its candidate head to
    // `gh-readonly-queue/<base>/pr-<n>-<sha>`. That is not a pull request ref,
    // and the `branches:` filter above does not list it — correctly, since a
    // queue branch is machinery nobody develops on. So `merge_group:` is the
    // only trigger that can produce a run there. Without it a queue run
    // reports no `ci-ok` and no `test` on the queue head at all, and every
    // queued pull request waits on checks that cannot arrive until the
    // queue's own timeout evicts it. `release-process.md`'s "The merge
    // queue" says enabling one was a settings change; this is the half that
    // is not.
    expect(covers('gh-readonly-queue/main/pr-400-0123456789ab')).toBe(false);
    expect(triggers()).toContain('merge_group');
  });

  it('do not run a push that a pull request already covers', () => {
    // A branch push and the `pull_request` run for the same head are two runs
    // of this workflow under two different `github.ref`s, so `concurrency`
    // does not collapse them — and both gates short-circuit to true on a
    // non-pull-request event. An unfiltered `push:` therefore paid the full
    // 10-14 minutes on every same-repo feature-branch push next to the gated
    // PR run, which is the whole saving handed back.
    expect(
      ['chore/ci-gate-ci-ok', 'alan/backdrop-closes-trust-popover', 'fix/kebab'].filter(covers)
    ).toEqual([]);
  });

  it('still run the branches the release process reads CI from', () => {
    // The other half, and the one `branches: [main]` got wrong. A release or
    // hotfix branch has no pull request of its own: `release-process.md` §1
    // puts every `-rc.N` version bump straight onto it, §8 expects same-cycle
    // `fix(build): …` commits there, and a fix that does arrive as a pull
    // request still lands as a merge commit whose tree no `pull_request` run
    // saw. §5 gates every pre-tag "CI is green" check on these runs off the
    // Actions tab precisely because §8 makes the pull request into `main`
    // optional, so there is often no `gh pr checks` to ask instead.
    // Counted 2026-09-22 over the runs still in Actions retention,
    // release/0.8.5 took 13 of these runs and release/0.8.0 took 8. Without
    // them `release.yml`, which does not gate on CI, publishes the tagged
    // pre-release to testers with no CI signal for that tree at all.
    expect(
      ['main', 'release/0.9.0', 'release/cut-0.8.5', 'hotfix/0.8.5.1'].filter((ref) => !covers(ref))
    ).toEqual([]);
  });
});

describe('the path filters', () => {
  /** The `if echo "$changed" | grep …` line of each filter step. */
  const filterLines = () => withoutComments.match(/^.*\| grep .*$/gm) || [];
  /** One filter per gate: a job that publishes an `outputs:` block. */
  const gateCount = () =>
    [...jobs()].filter(([, block]) => /^ {4}outputs:[ \t]*$/m.test(block)).length;

  it('drain their input instead of exiting at the first hit', () => {
    // `grep -q` exits as soon as it has an answer; with `set -o pipefail` the
    // still-writing `echo` then dies of SIGPIPE, the pipeline returns 141 and
    // the `else` branch writes a positive `code=false` / `renderer=false` for
    // a pull request full of code. Reproduced with the step's own line: 1 500
    // paths (46 KB) answer `true`, 2 500 (79 KB) answer `false`. It is the one
    // shape the fail-open `if` below cannot cover, because the gate concluded.
    expect(filterLines()).toHaveLength(gateCount());
    expect(filterLines().filter((line) => /grep -[A-Za-z]*q/.test(line))).toEqual([]);
  });

  it('read both sides of a rename', () => {
    // `git diff --name-only` with rename detection prints only a rename's
    // destination, so `git mv src/x.js docs/x.js` reads as a prose-only pull
    // request that deleted nothing.
    const diffs = withoutComments.match(/^.*git diff .*--name-only.*$/gm) || [];
    expect(diffs).toHaveLength(gateCount());
    expect(diffs.filter((line) => !line.includes('--no-renames'))).toEqual([]);
  });
});

describe('the gate jobs', () => {
  /**
   * The gates, read out of the workflow rather than listed here: a job that
   * publishes an `outputs:` block is one.
   *
   * Derived because a hard-coded pair is invisible to its own guard. A third
   * gate added below would not appear in `gatedJobs()` at all, so a consumer
   * carrying `needs: <new gate>` and no `if:` — skipped to Success when that
   * gate fails, the exact shape the fail-open test exists to catch — would
   * pass this suite untouched.
   */
  const GATES = [...jobs()]
    .filter(([, block]) => /^ {4}outputs:[ \t]*$/m.test(block))
    .map(([name]) => name);

  it('are discovered from the workflow, not listed here', () => {
    // A derivation that quietly matched nothing would leave every guard below
    // iterating an empty list, so pin that it still finds the gates in the
    // file today. Containment, not equality: a third gate should inherit these
    // guards without having to edit this line.
    expect(GATES).toEqual(expect.arrayContaining(['code-changed', 'renderer-changed']));
  });

  /**
   * Every job that waits on a gate, as `[name, condition, needs]`.
   *
   * Keyed on `needs:`, not on the condition: a job that `needs` a gate and
   * carries no `if:` at all is gated too — GitHub skips it through the
   * implicit `success()` when the gate fails, and reports that skip as
   * Success. Reading only the conditions would give this guard the same blind
   * spot it exists to close. `ci-ok` is the one deliberate exception; it waits
   * on every job by design and its `always()` is pinned in its own block.
   */
  const gatedJobs = () =>
    [...jobs()]
      .filter(([name]) => name !== 'ci-ok')
      .map(([name, block]) => [
        name,
        (block.match(/^ {4}if:[ \t]*(.*)$/m) || [])[1] || '',
        needsOf(block),
      ])
      .filter(
        ([, condition, needs]) =>
          needs.some((job) => GATES.includes(job)) ||
          /needs\.[A-Za-z0-9_-]+\.outputs\./.test(condition)
      );

  it.each(GATES)('%s has consumers to protect', (gate) => {
    expect(
      gatedJobs().filter(
        ([, c, needs]) => needs.includes(gate) || c.includes(`needs.${gate}.outputs.`)
      )
    ).not.toEqual([]);
  });

  // The failure message to read here: `== 'true'` skips on a gate that never
  // concluded, and a skipped job reports Success to branch protection — so a
  // transient failure of a five-minute filter job is enough to make an
  // untested code change mergeable. Fail open on anything but a positive
  // "prose only".
  it('fail open on a gate that did not conclude, and only then', () => {
    // A missing `if:` fails this too: an empty condition matches nothing, and
    // a job that `needs` a gate without one is skipped-to-Success on a gate
    // failure exactly as `== 'true'` would be.
    const failsOpen = (condition, needs) =>
      needs.some((gate) =>
        new RegExp(
          `^\\$\\{\\{ !cancelled\\(\\) && needs\\.${gate}\\.outputs\\.[A-Za-z0-9_-]+ != 'false' \\}\\}$`
        ).test(condition)
      );
    expect(
      gatedJobs().map(([name, condition, needs]) => [name, failsOpen(condition, needs)])
    ).toEqual(gatedJobs().map(([name]) => [name, true]));
  });

  it("never gate on a positive == 'true', which skips a failed gate", () => {
    expect(gatedJobs().filter(([, condition]) => /==\s*'true'/.test(condition))).toEqual([]);
  });

  it('run everything on an event that is not a pull request', () => {
    // The other half of the `merge_group:` trigger. A queue run has no
    // `github.base_ref` and no pull request diff to read, and the merged
    // result of a batch is the last tree that should be waved through as
    // prose — so every gate must answer "changed" on any event that is not a
    // `pull_request`, before it reaches the diff at all.
    // Every output, not just the first: `code-changed` publishes both
    // `code` and `full_matrix`, and a queue run that skipped the macOS jobs
    // would be exactly as wrong as one that skipped everything.
    const defaultsToChanged = (gate) => {
      const block = jobs().get(gate);
      const outputs = [...block.matchAll(/^ {6}([a-z_]+): \$\{\{ steps\.filter\.outputs\./gm)].map(
        (m) => m[1]
      );
      if (outputs.length === 0) return false;
      const early = block.match(/if \[ "\$EVENT" != "pull_request" \]; then([\s\S]*?)exit 0/);
      if (!early) return false;
      return outputs.every((output) =>
        early[1].includes(`echo "${output}=true" >> "$GITHUB_OUTPUT"`)
      );
    };
    expect(GATES.map((gate) => [gate, defaultsToChanged(gate)])).toEqual(
      GATES.map((gate) => [gate, true])
    );
  });

  it('are themselves ungated, so nothing can skip the gate itself', () => {
    for (const gate of GATES) {
      const block = jobs().get(gate);
      expect(block).toBeTruthy();
      expect(needsOf(block)).toEqual([]);
      expect(block).not.toMatch(/^ {4}if:/m);
    }
  });
});

describe('ci-ok', () => {
  it('waits on every other job in the workflow', () => {
    const all = [...jobs().keys()].filter((name) => name !== 'ci-ok').sort();
    expect(needsOf(jobs().get('ci-ok')).sort()).toEqual(all);
  });

  it('runs whatever else happened, since a gate failure skips its consumers', () => {
    // `always()` is why `ci-ok` may be left out of the gated-job guard above.
    expect(jobs().get('ci-ok')).toMatch(/^ {4}if: always\(\)$/m);
  });

  it('goes red on a job that failed or was cancelled', () => {
    expect(jobs().get('ci-ok')).toContain('join(needs.*.result');
    expect(jobs().get('ci-ok')).toMatch(/"failure"[\s\S]*"cancelled"/);
  });
});

describe('the macOS/Windows jobs on a pull request', () => {
  // macOS runners are the workflow's bottleneck, so a pull request into `main`
  // without the `full-ci` label runs only the Linux leg of `e2e-desktop` and skips the
  // macOS-only jobs; the merge queue runs all of it. These pin that the
  // narrowing is opt-out-able, fails open, and never reaches a queue run.
  const block = (name) => {
    const found = jobs().get(name);
    expect(found).toBeTruthy();
    return found;
  };
  const gateScript = () => block('code-changed');

  it('skip the macOS-only jobs on the full_matrix output', () => {
    for (const name of ['e2e-agent', 'e2e-automation']) {
      expect(block(name)).toMatch(
        /^ {4}if: \$\{\{ !cancelled\(\) && needs\.code-changed\.outputs\.full_matrix != 'false' \}\}$/m
      );
    }
  });

  it("narrow e2e-desktop to Linux only on a positive full_matrix == 'false'", () => {
    const os = block('e2e-desktop').match(/^ {8}os: (.*)$/m);
    expect(os).toBeTruthy();
    expect(os[1]).toBe(
      `\${{ fromJSON(needs.code-changed.outputs.full_matrix == 'false' && '["ubuntu-latest"]' || '["ubuntu-latest", "windows-latest", "macos-latest"]') }}`
    );
  });

  it('read the full-ci label live, so a re-run after labelling picks it up', () => {
    // A re-run replays the original event payload; only an API read sees a
    // label added since.
    expect(gateScript()).toMatch(/gh api "repos\/\$GH_REPO\/pulls\/\$PR_NUMBER"/);
    expect(gateScript()).toContain(`any(.labels[]; .name == "full-ci")`);
    expect(gateScript()).toMatch(/^ {6}pull-requests: read$/m);
  });

  it('fail open when the label lookup errors', () => {
    expect(gateScript()).toMatch(/else\n\s+echo "::warning::[^\n]*"\n\s+labelled=true\n/);
  });

  it('keep labelled prose-only pull requests skipping the macOS jobs', () => {
    expect(gateScript()).toMatch(
      /echo "code=false" >> "\$GITHUB_OUTPUT"\n(?:\s+#.*\n)*\s+labelled=false\n/
    );
  });

  // Run the gate's real script under bash with `gh` and `git` stubbed, so the
  // decision table is pinned by what the script does, not by its text.
  const runGate = ({
    event = 'pull_request',
    base,
    label = false,
    labelError = false,
    changed,
  }) => {
    const { spawnSync } = require('child_process');
    const os = require('os');
    const script = workflow.match(
      /^ {6}- name: Decide whether anything outside the docs changed\n[\s\S]*?^ {8}run: \|\n((?: {10}.*\n|\n)+)/m
    );
    expect(script).toBeTruthy();
    const body = script[1].replace(/^ {10}/gm, '');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gate-'));
    try {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, 'gh'),
        labelError ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho ${label}\n`,
        { mode: 0o755 }
      );
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/sh\n[ "$1" = diff ] && printf '%s\\n' ${changed.map((f) => `'${f}'`).join(' ')}\nexit 0\n`,
        { mode: 0o755 }
      );
      const output = path.join(dir, 'output');
      fs.writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', body], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          EVENT: event,
          BASE: base,
          PR_NUMBER: '1',
          GH_REPO: 'o/r',
          GITHUB_OUTPUT: output,
        },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      return Object.fromEntries(
        fs
          .readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('='))
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  (process.platform === 'win32' ? it.skip : it)(
    'narrow only a pull request into main, the one base with a merge queue',
    () => {
      const code = ['src/main/index.js'];
      expect(runGate({ base: 'main', changed: code }).full_matrix).toBe('false');
      expect(runGate({ base: 'main', label: true, changed: code }).full_matrix).toBe('true');
      expect(runGate({ base: 'main', labelError: true, changed: code }).full_matrix).toBe('true');
      // `release/**` and `hotfix/**` have no queue and `release.yml` does not
      // gate on CI, so their pull requests keep macOS/Windows on their own run.
      for (const base of ['release/0.9.0', 'hotfix/0.8.5.1']) {
        expect(runGate({ base, changed: code })).toEqual({ code: 'true', full_matrix: 'true' });
      }
      // Prose only still skips everything, whatever the base.
      expect(runGate({ base: 'release/0.9.0', changed: ['docs/x.md'] })).toEqual({
        code: 'false',
        full_matrix: 'false',
      });
      expect(runGate({ event: 'merge_group', base: '', changed: [] })).toEqual({
        code: 'true',
        full_matrix: 'true',
      });
    }
  );

  it('do not trigger on labeled, which would cancel the run in flight', () => {
    // `labeled` fires for any label and shares the concurrency group with the
    // run for the head commit, so adding one would cancel and duplicate it.
    const on = withoutComments.match(/^on:\n([\s\S]*?)^[a-z]/m);
    const pr = on[1].match(/^ {2}pull_request:[ \t]*\n((?: {4,}\S.*\n)*)/m);
    expect(pr ? pr[1] : '').not.toMatch(/labeled/);
  });
});

describe('the self-hosted Linux runners', () => {
  // The project's own runners (`freedom-linux`) take the Linux jobs only on
  // `merge_group`, `push` and `workflow_dispatch`. This pins what *this*
  // repository's ci.yml does. It is not a defence against a fork: a
  // `pull_request` run uses the pull request's own copy of the workflow (and
  // of this test), so a fork can route itself to the runners whatever this
  // file says. What stops that is the "Approve and run" step for outside
  // contributors; see the top of `jobs:` in ci.yml and
  // https://github.com/solardev-xyz/freedom-browser/issues/1332.
  const SELF_HOSTED_JOBS = [
    'blacksmith-watchdog',
    'code-changed',
    'ci-ok',
    'e2e-browser',
    'e2e-renderer',
    'e2e-settings-wallet',
    'packed-asar-contents',
    'renderer-changed',
    'test',
  ];
  const SELF_HOSTED_MATRIX_JOBS = ['native-addons'];
  // The container cannot host `e2e-agent-linux`, `e2e-desktop` or `zizmor`:
  // an AppArmor profile load on the host, user namespaces for the
  // preview-network-isolation qualification, and `pip` for zizmor-action's
  // install. `e2e-live`'s Bee and IPFS nodes need the real network, which the
  // containers' isolated network (no inbound connections) does not give them.
  // `myotis-native-e2e` has not been qualified on the self-hosted runners yet.
  // (`e2e-desktop`'s macOS leg may go to Blacksmith, below; that is not these
  // runners.)
  const HOSTED_ONLY_JOBS = [
    'e2e-agent-linux',
    'e2e-desktop',
    'e2e-live',
    'myotis-native-e2e',
    'zizmor',
  ];
  // The events routed to the self-hosted runners. Not "reviewed": a queued
  // pull request runs there whether or not anyone approved it.
  const ROUTED = ['merge_group', 'push', 'workflow_dispatch'];

  // GitHub-hosted runner labels are single strings of this shape. Anything
  // else (a custom label such as `freedom-linux` on its own, an array, an
  // unknown string) counts as self-hosted, so a new spelling can't slip past
  // a check that only looked for the word `self-hosted`.
  const isGitHubHosted = (label) =>
    typeof label === 'string' && /^(ubuntu|macos|windows)-[a-z0-9.-]+$/.test(label);
  // Blacksmith's macOS runners, pinned in their own block below. Kept apart
  // from the project's own Linux runners, so neither list can absorb the other.
  const isBlacksmith = (label) =>
    typeof label === 'string' && /^blacksmith-[a-z0-9-]+$/.test(label);
  const isSelfHostedLinux = (label) => !isGitHubHosted(label) && !isBlacksmith(label);

  const runsOn = (name) => {
    const block = jobs().get(name);
    expect(block).toBeTruthy();
    const found = block.match(/^ {4}runs-on: (.*)$/m);
    expect(found).toBeTruthy();
    return found[1];
  };

  // The `os` values a job's matrix can take: literal entries, plus every
  // quoted label inside an expression-valued `os:` (e2e-desktop's).
  const matrixOses = (name) =>
    [
      ...jobs()
        .get(name)
        .matchAll(/^ {8,12}(?:- )?os: (.*)$/gm),
    ].flatMap((m) =>
      m[1].startsWith('${{') ? [...m[1].matchAll(/"([^"]+)"/g)].map((q) => q[1]) : [m[1]]
    );

  // Evaluates the small subset of the Actions expression language the
  // runs-on lines use (`contains`, `fromJSON`, `&&`, `||`, `==`, `!=`, string
  // and integer literals, `github.event_name`, `github.run_attempt`,
  // `github.repository`, the pull request's head repository, `matrix.os`,
  // `vars.MACOS_RUNNER`), so the test checks what each line
  // resolves to rather than only its text. Anything outside the subset throws
  // instead of evaluating to something plausible. An unset repository variable
  // reads as '' in Actions, which is what `macosRunner` defaults to.
  // `headRepo` only exists on a `pull_request` payload, and is null there too
  // once a fork is deleted.
  const REPO = 'solardev-xyz/freedom-browser';
  const resolve = (value, { event, os, attempt = 1, macosRunner = '', headRepo = null }) => {
    const expr = value.match(/^\$\{\{ (.*) \}\}$/);
    if (!expr) return value;
    const js = expr[1]
      .replace(/\bfromJSON\(('[^']*')\)/g, 'JSON.parse($1)')
      .replace(/\bcontains\(/g, 'contains(')
      .replace(/\bgithub\.event_name\b/g, 'event')
      .replace(/\bgithub\.event\.pull_request\.head\.repo\.full_name\b/g, 'headRepo')
      .replace(/\bgithub\.repository\b/g, 'repo')
      .replace(/\bgithub\.run_attempt\b/g, 'attempt')
      .replace(/\bvars\.MACOS_RUNNER\b/g, 'macosRunner')
      .replace(/\bmatrix\.os\b/g, 'os');
    const leftover = js
      .replace(/'[^']*'/g, '')
      .replace(/\b(JSON\.parse|contains|event|attempt|macosRunner|headRepo|repo|os|\d+)\b/g, '')
      .replace(/&&|\|\||==|!=|[(),\s]/g, '');
    if (leftover) throw new Error(`unsupported expression: ${expr[1]}`);
    const contains = (list, item) => Array.isArray(list) && list.includes(item);
    const scope = { contains, event, os, attempt, macosRunner, headRepo, repo: REPO };
    return new Function(...Object.keys(scope), `return (${js});`)(...Object.values(scope));
  };

  const EVENTS = [...ROUTED, 'pull_request', 'pull_request_target', 'schedule', 'workflow_run'];
  // Run attempts and `MACOS_RUNNER` values every routing check walks, so a
  // re-run or the manual switch can't route a job somewhere new either.
  const ATTEMPTS = [1, 2, 3];
  const MACOS_RUNNERS = ['', 'blacksmith', 'github'];
  // Where the head branch lives on `event`: this repository, a fork or a
  // deleted fork for a pull request, no pull request payload otherwise.
  const headReposOn = (event) =>
    event.startsWith('pull_request') ? [REPO, 'someone/freedom-browser', null] : [null];
  // Every combination of the above a run can start with.
  const RUNS = EVENTS.flatMap((event) =>
    headReposOn(event).flatMap((headRepo) =>
      ATTEMPTS.flatMap((attempt) =>
        MACOS_RUNNERS.map((macosRunner) => ({ event, headRepo, attempt, macosRunner }))
      )
    )
  );

  // Every label a job can resolve to on `event`, one per matrix os and run.
  const labelsOn = (name, event) => {
    const oses = matrixOses(name);
    return (oses.length ? oses : [undefined]).flatMap((os) =>
      RUNS.filter((run) => run.event === event).map((run) => resolve(runsOn(name), { ...run, os }))
    );
  };

  it('are reached by exactly the jobs the containers were qualified for', () => {
    const reaching = [...jobs().keys()].filter((name) =>
      EVENTS.some((event) => labelsOn(name, event).some(isSelfHostedLinux))
    );
    expect(reaching.sort()).toEqual([...SELF_HOSTED_JOBS, ...SELF_HOSTED_MATRIX_JOBS].sort());
    const named = [...jobs().keys()].filter((name) =>
      /self-hosted|freedom-linux/.test(runsOn(name))
    );
    expect(named.sort()).toEqual(reaching.sort());
  });

  it.each(SELF_HOSTED_JOBS)('%s runs on freedom-linux only for the routed events', (name) => {
    for (const run of RUNS) {
      const label = resolve(runsOn(name), run);
      if (ROUTED.includes(run.event)) expect(label).toEqual(['self-hosted', 'freedom-linux']);
      else expect(label).toBe('ubuntu-latest');
    }
  });

  it.each(SELF_HOSTED_MATRIX_JOBS)(
    '%s switches only its ubuntu-latest entry, and only for the routed events',
    (name) => {
      const oses = matrixOses(name);
      expect(oses).toContain('ubuntu-latest');
      for (const os of oses) {
        for (const run of RUNS) {
          const label = resolve(runsOn(name), { ...run, os });
          if (os === 'ubuntu-latest' && ROUTED.includes(run.event)) {
            expect(label).toEqual(['self-hosted', 'freedom-linux']);
          } else if (!isBlacksmith(label)) {
            // A Blacksmith entry is pinned in its own block below.
            expect(label).toBe(os);
          }
        }
      }
    }
  );

  it.each(HOSTED_ONLY_JOBS)('%s stays off the self-hosted Linux runners', (name) => {
    expect(runsOn(name)).not.toMatch(/self-hosted|freedom-linux/);
    for (const event of EVENTS) {
      for (const label of labelsOn(name, event)) {
        expect([event, label, isSelfHostedLinux(label)]).toEqual([event, label, false]);
      }
    }
  });

  it('leave every other run on GitHub-hosted labels, own-branch pull requests on macOS aside', () => {
    for (const name of jobs().keys()) {
      const oses = matrixOses(name);
      for (const os of oses.length ? oses : [undefined]) {
        for (const run of RUNS.filter(({ event }) => !ROUTED.includes(event))) {
          const label = resolve(runsOn(name), { ...run, os });
          // Never the project's Linux runners; Blacksmith only for a pull
          // request from this repository (pinned per job below).
          const ownPullRequest = run.event === 'pull_request' && run.headRepo === REPO;
          const allowed = isGitHubHosted(label) || (ownPullRequest && isBlacksmith(label));
          expect([name, os, run, allowed]).toEqual([name, os, run, true]);
        }
      }
    }
  });

  it('are used by no other workflow', () => {
    const dir = path.join(repoRoot, '.github/workflows');
    for (const file of fs.readdirSync(dir)) {
      if (file === 'ci.yml') continue;
      const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
      // Every literal runs-on, and every matrix `os`/`runner` a runs-on
      // expression can pick, must be a GitHub-hosted label. Only those lines:
      // an artifact may well be named `freedom-linux-…`.
      for (const line of lines) {
        const runs = line.match(/^\s*runs-on: (.*)$/);
        if (runs) {
          const value = runs[1].trim();
          // `release.yml`'s `smoke-mac-arm64` may go to Blacksmith's macOS
          // runner (never the project's Linux runners); that one line is
          // pinned, event by event, in `scripts/ci/release-blacksmith.test.js`.
          if (
            file === 'release.yml' &&
            value.includes("&& 'blacksmith-6vcpu-macos-15' || 'macos-15' }}") &&
            !/self-hosted|freedom-linux/.test(value)
          ) {
            continue;
          }
          if (value.startsWith('${{')) {
            expect([file, value]).toEqual([
              file,
              expect.stringMatching(/^\$\{\{ matrix\.(os|runner) \}\}$/),
            ]);
          } else {
            expect([file, value, isGitHubHosted(value)]).toEqual([file, value, true]);
          }
        }
        const entry = line.match(/^\s*(?:- )?(?:os|runner): (.*)$/);
        if (entry) {
          const values = entry[1].trim().startsWith('[')
            ? entry[1]
                .replace(/[[\]]/g, '')
                .split(',')
                .map((v) => v.trim())
            : [entry[1].trim()];
          for (const value of values) {
            expect([file, value, isGitHubHosted(value)]).toEqual([file, value, true]);
          }
        }
      }
    }
  });

  // Blacksmith's macOS runners (paid, https://github.com/solardev-xyz/freedom-org/issues/28)
  // share these helpers, so they live in this block. The rule: the four macOS
  // jobs below go to Blacksmith on the routed events and on pull requests from
  // this repository's own branches (never a fork's), on attempt 1 only
  // (auto-retry's attempt 2 is the automatic fallback to GitHub), and never
  // when `MACOS_RUNNER` is `github`; everything else keeps its GitHub label.
  describe('and the Blacksmith macOS runners', () => {
    const BLACKSMITH_LABEL = 'blacksmith-6vcpu-macos-26';
    // Job, matrix os (if any), the GitHub label it falls back to, and the
    // name the jobs API reports. `native-addons (mac-x64)` is absent on
    // purpose: Blacksmith has no Intel Macs.
    const BLACKSMITH_JOBS = [
      { job: 'e2e-agent', os: undefined, github: 'macos-latest', name: 'e2e-agent' },
      { job: 'e2e-automation', os: undefined, github: 'macos-latest', name: 'e2e-automation' },
      {
        job: 'e2e-desktop',
        os: 'macos-latest',
        github: 'macos-latest',
        name: 'e2e-desktop (macos-latest)',
      },
      {
        job: 'native-addons',
        os: 'macos-15',
        github: 'macos-15',
        name: 'native-addons (mac-arm64)',
      },
    ];
    const key = ({ job, os }) => `${job}|${os ?? ''}`;
    const onBlacksmith = ({ event, headRepo, attempt, macosRunner }) =>
      (ROUTED.includes(event) || (event === 'pull_request' && headRepo === REPO)) &&
      attempt === 1 &&
      macosRunner !== 'github';

    it('are reached by exactly the four macOS jobs, and only by their macOS entry', () => {
      const reaching = new Set();
      for (const job of jobs().keys()) {
        const oses = matrixOses(job);
        for (const os of oses.length ? oses : [undefined]) {
          for (const run of RUNS) {
            const label = resolve(runsOn(job), { ...run, os });
            if (isBlacksmith(label)) {
              expect(label).toBe(BLACKSMITH_LABEL);
              reaching.add(key({ job, os }));
            }
          }
        }
      }
      expect([...reaching].sort()).toEqual(BLACKSMITH_JOBS.map(key).sort());
    });

    it.each(BLACKSMITH_JOBS.map((entry) => [entry.name, entry]))(
      '%s: Blacksmith on attempt 1 of a routed event or own-branch pull request, GitHub otherwise',
      (_name, { job, os, github }) => {
        for (const run of RUNS) {
          const label = resolve(runsOn(job), { ...run, os });
          expect([run, label]).toEqual([run, onBlacksmith(run) ? BLACKSMITH_LABEL : github]);
        }
      }
    );

    it('keep the job names required checks and ci-ok read', () => {
      // e2e-desktop switches in runs-on, not in the matrix value its name
      // carries; native-addons names its legs by target.
      expect(matrixOses('e2e-desktop')).toContain('macos-latest');
      expect(jobs().get('native-addons')).toMatch(
        /- target: mac-arm64\n {12}os: macos-15\n[\s\S]*- target: mac-x64\n {12}os: macos-15-intel\n/
      );
      expect(jobs().get('native-addons')).toMatch(
        /^ {4}name: native-addons \(\$\{\{ matrix\.target \}\}\)$/m
      );
    });

    describe('the blacksmith-watchdog job', () => {
      const block = () => jobs().get('blacksmith-watchdog');
      const condition = () => block().match(/^ {4}if: (.*)$/m)[1];

      it('runs exactly where a Blacksmith job can be queued', () => {
        for (const run of RUNS) {
          expect([run, resolve(condition(), run)]).toEqual([run, onBlacksmith(run)]);
        }
      });

      it('watches every job that can run on Blacksmith, by its API name', () => {
        const list = block().match(/^ {10}WATCH_JOBS: \|\n((?: {12}.*\n)+)/m);
        expect(list).toBeTruthy();
        const watched = list[1]
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        expect(watched.sort()).toEqual(BLACKSMITH_JOBS.map((entry) => entry.name).sort());
      });

      it('starts with the run and cannot turn ci-ok red on a healthy run', () => {
        // No `needs`: it is watching before the macOS jobs are even queued,
        // and no gate can skip it.
        expect(needsOf(block())).toEqual([]);
        expect(block()).not.toMatch(/^ {4}outputs:/m);
        expect(block()).toMatch(/^ {6}actions: write$/m);
        expect(block()).toMatch(/^ {8}run: node scripts\/ci\/blacksmith-watchdog\.js$/m);
        // A failed step would make the job `failure` and a timed-out one
        // `cancelled`; ci-ok goes red on either. So every step, checkout and
        // setup-node included, is `continue-on-error` with its own timeout,
        // and the step timeouts add up to less than the job's.
        const jobTimeout = Number(block().match(/^ {4}timeout-minutes: (\d+)$/m)[1]);
        const steps = block()
          .split(/^ {6}- /m)
          .slice(1);
        expect(steps).toHaveLength(3);
        const stepTimeouts = steps.map((step) => {
          expect(step).toMatch(/^ {8}continue-on-error: true$/m);
          return Number(step.match(/^ {8}timeout-minutes: (\d+)$/m)[1]);
        });
        expect(stepTimeouts.reduce((a, b) => a + b, 0)).toBeLessThan(jobTimeout);
        // The script stops itself before its step's timeout, whatever the API
        // does, and its hard stop comes after its slowest path to a
        // force-cancel (pinned in blacksmith-watchdog.test.js).
        const { SLOWEST_FORCE_CANCEL_MS, HARD_STOP_MS } = require('./blacksmith-watchdog');
        expect(HARD_STOP_MS).toBeGreaterThan(SLOWEST_FORCE_CANCEL_MS);
        expect(HARD_STOP_MS).toBeLessThan(stepTimeouts[2] * 60 * 1000);
      });
    });
  });
});
