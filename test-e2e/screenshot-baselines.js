// Every surface `renderer-screenshots.spec.js` holds a baseline for, grouped by
// the test that takes it and in the order it takes them. One entry per surface:
// the two committed files are `dark-<name>.png` and `light-<name>.png` under
// `SCREENSHOT_DIR`.
//
// This list exists because the guard was only ever one-way. Playwright fails a
// run whose baseline is *missing*, so a surface cannot ship uncompared — but
// nothing at all fails a baseline that is still committed and no longer taken.
// A renamed or deleted `snap()` name left its two PNGs in the tree for good:
// present, reviewed as part of every baseline diff, reading as coverage the
// surface had silently lost.
//
// So the comparison is made two-way against this file, in both directions:
//
//   taken → declared   the spec takes every shot through `declared()`, which
//                      fails a name that is not listed here, and
//                      `renderer-screenshots-gate.test.js` asserts the
//                      committed PNGs are exactly this list across both themes.
//
//   declared → taken   each test ends by checking it actually reached every
//                      surface listed under its own group below, so deleting or
//                      commenting out a `shot()` call fails that test rather
//                      than quietly stranding two committed PNGs. The grouping
//                      is what makes that check possible per test: Playwright
//                      may shard these tests across workers, and a `--grep` may
//                      run one of them, so a file-wide tally would fail every
//                      partial run instead.
//
// Renaming a surface is therefore one edit here plus the renamed baselines;
// deleting one is an edit here plus `git rm`.

const THEMES = ['dark', 'light'];

// Kept in sync with `playwright.config.js`'s `snapshotPathTemplate`, which the
// gate test pins — a template pointed somewhere else would leave the check
// reading an empty directory and passing forever.
const SCREENSHOT_DIR = 'test-e2e/__screenshots__';

// Keyed by the spec's test title with the `(<theme>)` suffix dropped. The gate
// test asserts every key here is a title the spec still declares, so deleting a
// whole test is caught the same way deleting one `shot()` call is.
const SURFACES = {
  'chrome surfaces': [
    '01-landing',
    '02-nodes-menu',
    '03-app-menu',
    '04-find-bar',
    '05-find-bar-no-match',
    '06-permission-prompt',
    '07-permission-indicator-open',
    '08-download-shelf',
    '09-tab-context-menu',
    '10-tab-pinned-muted',
    '11-sidebar-default',
    // back on chrome, after the sidebar
    '24-onchain-trust-popover',
  ],
  'wallet screens': [
    '12-send-form',
    '13-send-review',
    '14-send-pending',
    '15-send-success',
    '16-dapp-tx',
    '17-dapp-sign',
    '18-dapp-connect',
    '19-swarm-connect',
    '20-swarm-publish',
    '21-swarm-messaging',
    '22-swarm-feed',
    '23-dapp-permissions',
    // A Safe's execution and activation, stopped for the executor's fee
    // (design 0005, A): above today's fee, then couldn't compare.
    '28-safe-execute-fee',
    '29-safe-activate-fee',
  ],
  'internal pages and interstitials': [
    '25-tez-unverified',
    '26-tez-conflict',
    '27-error-page',
    '50-page-downloads',
    '51-page-history',
    '52-page-profiles',
    '53-page-payments',
  ],
  'settings sections': [
    '30-settings-profile',
    '31-settings-appearance',
    '32-settings-search',
    '33-settings-downloads',
    '34-settings-shortcuts',
    '35-settings-privacy',
    '36-settings-networks',
    '37-settings-nodes',
    '38-settings-advanced',
    '39-settings-about',
    // A panel below its entry's first, brought up by its route (#604).
    '40-settings-privacy-permissions',
    '41-settings-networks-rpc',
    '42-settings-networks-ens',
    '43-settings-nodes-startup',
    // Secure DNS (#472), numbered after the AI entry points.
    '57-settings-dns-custom-invalid',
    // Cookies (#474), switched off with "Restart now" showing.
    '58-settings-cookies-restart',
    '44-settings-search',
    '45-settings-shortcut-conflict',
  ],
  // Settings → Updates and the hamburger row in the states the settings walk
  // can't reach on its own (#87): the harness drives the update state.
  'update states': [
    '46-settings-updates-downloading',
    '47-settings-updates-ready',
    '48-app-menu-update-ready',
  ],
  'private window': ['60-private-window', '61-private-sidebar', '62-tor-window', '63-tor-page'],
  'internal page: home': ['49-page-home'],
  'AI entry points': ['54-settings-ai-off', '55-settings-ai-on', '56-home-ai-invitation'],
  // The shared blocks (#1198), as the catalog page shows them: one column per
  // theme, so a change to a block shows here before any screen using it.
  'ui catalog': ['70-ui-catalog'],
};

const BASELINES = Object.values(SURFACES).flat();

/** Every file the surfaces above are committed as, both themes. */
const baselineFiles = () =>
  THEMES.flatMap((theme) => BASELINES.map((name) => `${theme}-${name}.png`));

/**
 * Every file one test is on the hook for, in one theme. Throws rather than
 * returning nothing on an unknown group: a mistyped title would otherwise make
 * the declared→taken check pass by having nothing to check.
 */
const groupFiles = (theme, group) => {
  if (!SURFACES[group]) {
    throw new Error(
      `"${group}" is not a surface group in test-e2e/screenshot-baselines.js — known groups: ${Object.keys(SURFACES).join(', ')}`
    );
  }
  return SURFACES[group].map((name) => `${theme}-${name}.png`);
};

module.exports = { THEMES, SCREENSHOT_DIR, SURFACES, BASELINES, baselineFiles, groupFiles };
