// The filled `.safe-status-btn.primary` buttons — Activate on a new
// multi-owner account, "Ledger detected — sign now" and the execute retry on
// the signing board — keep their accent fill in both themes, at rest, under
// the pointer, with keyboard focus and while disabled (#1623).
//
// The light theme's `[data-theme="light"] .safe-status-btn` rule used to win
// over `.safe-status-btn.primary` on source order (same specificity) and paint
// the white label on a near-white background; the shared `:hover` rule, more
// specific than `.primary`, did the same to a hovered primary button in both
// themes. The plain buttons on the same screens must keep their translucent
// look. Each state is rendered by the real renderer modules with the main
// process IPC replaced, so the cascade measured is the one a user sees.

const { test, expect } = require('./fixtures');

const SAFE = {
  index: 2000000,
  name: 'Team Safe',
  address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
  type: 'safe',
  owners: [0, 1000000, 3000000],
  threshold: 2,
  deployed: {},
};
const ACCOUNTS = [
  SAFE,
  {
    index: 0,
    name: 'Main Wallet',
    address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    type: 'mnemonic',
  },
  {
    index: 1000000,
    name: 'Ledger 1',
    address: '0x4200000000000000000000000000000000000006',
    type: 'ledger',
  },
  {
    index: 3000000,
    name: 'Phone',
    address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
    type: 'remote',
  },
];

const boardState = (overrides = {}) => ({
  status: 'collecting',
  collected: 0,
  threshold: 2,
  createdAt: new Date().toISOString(),
  display: { formattedAmount: '1', symbol: 'xDAI', toAddress: '0x' + '1'.repeat(40) },
  executorIndex: 0,
  owners: [
    { index: 1000000, type: 'ledger', signed: false },
    { index: 0, type: 'mnemonic', signed: false },
    { index: 3000000, type: 'remote', signed: false },
  ],
  ...overrides,
});

async function stubIpc(electronApp, { executeState }) {
  await electronApp.evaluate(({ ipcMain }, state) => {
    const replace = (ch, h) => {
      ipcMain.removeHandler(ch);
      ipcMain.handle(ch, h);
    };
    replace('wallet:get-safe-status', () => ({
      success: true,
      status: {
        deployed: false,
        chainId: 100,
        executorIndex: 0,
        executorAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        needsFunds: false,
        estimatedCost: '1000000000000000',
      },
    }));
    // Activate stays in flight, so the button holds its disabled state.
    replace('wallet:activate-safe', () => new Promise(() => {}));
    replace('ledger:get-accounts', () => ({ success: true, accounts: [] }));
    replace('wallet:safe-execute', () => ({
      success: false,
      code: 'SAFE_NEEDS_FUNDS',
      error: 'Main Wallet has too little xDAI for the network fee',
    }));
    replace('wallet:safe-state', () => ({ success: true, state }));
    replace('wallet:safe-sign', () => ({ success: false, error: 'stub' }));
    replace('wallet:safe-cancel-pending', () => ({ success: true }));
  }, executeState);
}

async function showIdentity(window) {
  await window.click('#wallet-toggle-btn');
  // First run opens wallet onboarding; this spec seeds its own accounts.
  await window.evaluate(() => {
    for (const b of document.querySelectorAll('button')) {
      if (b.textContent.trim() === 'Skip for now' && b.offsetParent) b.click();
    }
  });
  await window.evaluate(async (accounts) => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    const sidebar = await import('./lib/sidebar.js');
    sidebar.open();
    document.getElementById('sidebar-setup-cta')?.classList.add('hidden');
    walletState.identityView = document.getElementById('sidebar-identity');
    walletState.identityView?.classList.remove('hidden');
    walletState.viewMode = 'identity';
    walletState.derivedWallets = accounts;
    walletState.activeWalletIndex = accounts[0].index;
    walletState.fullAddresses.wallet = accounts[0].address;
  }, ACCOUNTS);
  await expect(window.locator('#sidebar-identity')).toBeInViewport();
  // Let the sidebar finish sliding in, so the pointer lands on the buttons.
  await expect
    .poll(() =>
      window.evaluate(
        () => document.getElementById('sidebar').getAnimations({ subtree: true }).length
      )
    )
    .toBe(0);
}

const shoot = async (window, name) =>
  window.screenshot({
    path: `test-results/${name}.png`,
    clip: await window.locator('#sidebar').boundingBox(),
  });

async function setTheme(window, theme) {
  await window.evaluate((t) => {
    if (t === 'light') document.documentElement.setAttribute('data-theme', 'light');
    else document.documentElement.removeAttribute('data-theme');
  }, theme);
}

/** Computed paint of one button, plus the theme's `--accent` as rgb(). */
function paint(window, selector) {
  return window.evaluate((sel) => {
    const el = document.querySelector(sel);
    const probe = document.createElement('div');
    probe.style.background = 'var(--accent)';
    document.body.appendChild(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const cs = getComputedStyle(el);
    return {
      accent,
      background: cs.backgroundColor,
      color: cs.color,
      opacity: cs.opacity,
    };
  }, selector);
}

const WHITE = 'rgb(255, 255, 255)';

async function expectFilled(window, selector, label, { opacity = '1' } = {}) {
  const p = await paint(window, selector);
  expect.soft(p.background, `${label}: background is --accent`).toBe(p.accent);
  expect.soft(p.color, `${label}: label is white`).toBe(WHITE);
  expect.soft(p.opacity, `${label}: opacity`).toBe(opacity);
}

async function expectPlain(window, selector, label, theme, { hover = false } = {}) {
  const p = await paint(window, selector);
  const expected = {
    dark: hover ? 'rgba(255, 255, 255, 0.1)' : 'rgba(255, 255, 255, 0.06)',
    light: hover ? 'rgba(0, 0, 0, 0.06)' : 'rgba(0, 0, 0, 0.03)',
  }[theme];
  expect.soft(p.background, `${label}: translucent background`).toBe(expected);
}

/** Rest, hover and keyboard focus of a primary button. */
async function checkPrimary(window, selector, label, focusShot) {
  await window.mouse.move(0, 0);
  await expectFilled(window, selector, `${label} at rest`);
  await window.hover(selector);
  await expectFilled(window, selector, `${label} hovered`, { opacity: '0.9' });
  await window.mouse.move(0, 0);
  await window.focus(selector);
  await window.keyboard.press('Shift'); // keyboard modality for :focus-visible
  await expectFilled(window, selector, `${label} focused`);
  if (focusShot) await shoot(window, focusShot);
  await window.evaluate(() => document.activeElement?.blur());
}

async function checkPlain(window, selector, label, theme) {
  await window.mouse.move(0, 0);
  await expectPlain(window, selector, `${label} at rest`, theme);
  await window.hover(selector);
  await expectPlain(window, selector, `${label} hovered`, theme, { hover: true });
  await window.mouse.move(0, 0);
}

for (const theme of ['dark', 'light']) {
  test(`Safe primary buttons keep their accent fill in ${theme}`, async ({
    window,
    electronApp,
  }) => {
    test.setTimeout(120_000);
    await stubIpc(electronApp, { executeState: boardState({ collected: 2 }) });
    await setTheme(window, theme);
    await showIdentity(window);

    // --- Activate card -----------------------------------------------------
    await window.evaluate(async () => {
      const status = await import('./lib/wallet/safe-status.js');
      await status.refreshSafeStatusCard();
    });
    const activate = '#safe-status-activate';
    await expect(window.locator(activate)).toBeVisible();
    await shoot(window, `safe-activate-${theme}`);
    await checkPrimary(window, activate, 'Activate', `safe-activate-focus-${theme}`);

    await window.click(activate);
    await expect(window.locator(activate)).toBeDisabled();
    await window.mouse.move(0, 0);
    await expectFilled(window, activate, 'Activate disabled', { opacity: '0.5' });
    await shoot(window, `safe-activate-disabled-${theme}`);

    // --- Signing board: Ledger detected, plus the plain row actions -------
    await window.evaluate(async (state) => {
      const board = await import('./lib/wallet/safe-signing.js');
      await board.openSafeSigningBoard(2000000, state);
    }, boardState());
    const ledger = '#safe-signing-content [data-sign-owner="1000000"]';
    await expect(window.locator(ledger)).toHaveClass(/\bprimary\b/);
    await shoot(window, `safe-board-ledger-${theme}`);
    await checkPrimary(window, ledger, 'Ledger sign');
    await checkPlain(window, '#safe-signing-content [data-sign-owner="0"]', 'Sign', theme);
    await checkPlain(
      window,
      '#safe-signing-content [data-sign-owner="3000000"]',
      'Show QR code',
      theme
    );
    await checkPlain(window, '#safe-signing-discard', 'Discard', theme);

    // --- Signing board: execute failed, retry banner ----------------------
    await window.evaluate(async () => {
      (await import('./lib/wallet/safe-signing.js')).closeSafeSigning();
    });
    await window.evaluate(
      async (state) => {
        const board = await import('./lib/wallet/safe-signing.js');
        await board.openSafeSigningBoard(2000000, state);
      },
      boardState({ collected: 2 })
    );
    const retry = '#safe-signing-retry-execute';
    await expect(window.locator(retry)).toBeVisible();
    await shoot(window, `safe-board-retry-${theme}`);
    await checkPrimary(window, retry, 'Execute retry');
  });

  test(`plain Safe status buttons keep their look in ${theme}`, async ({ window, electronApp }) => {
    await stubIpc(electronApp, { executeState: boardState() });
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('wallet:get-safe-status');
      ipcMain.handle('wallet:get-safe-status', () => ({
        success: true,
        status: {
          deployed: false,
          chainId: 100,
          executorIndex: 0,
          executorAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          needsFunds: true,
          estimatedCost: '1000000000000000',
        },
      }));
    });
    await setTheme(window, theme);
    await showIdentity(window);
    await window.evaluate(async () => {
      await (await import('./lib/wallet/safe-status.js')).refreshSafeStatusCard();
    });
    await expect(window.locator('#safe-status-refresh')).toBeVisible();
    await checkPlain(window, '#safe-status-refresh', "I've added funds", theme);
  });
}
