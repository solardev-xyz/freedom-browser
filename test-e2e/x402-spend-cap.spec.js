// x402 payment card and auto-pay screen: the spend cap (#1589) and the
// card's network row (#1585), in the real sidebar renderer with main's x402
// IPC replaced for this app instance. Pay's confirmation
// (`wallet:confirm-signing`, approved in the window's approvals panel on
// this branch, freedom-core design 0011) is replaced too: what is checked
// here is the grant the card asks to bind, not the panel.
//
// The unit tests fire `change` by hand. Here Chromium does it: clicking Pay
// blurs the cap field, which is what used to turn a typed 0.02 into 10 in
// the same click that approved it.

const { test, expect } = require('./fixtures');

const CHEAP_USDC_ACCEPT = {
  accept: {
    scheme: 'exact',
    amount: '10000',
    asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    network: 'eip155:8453',
    payTo: '0x1111111111111111111111111111111111111111',
  },
  tuple: {
    amount: '10000',
    chainId: 8453,
    asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  },
  balanceKey: '8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  asset: { symbol: 'USDC', decimals: 6 },
  balance: '5000000',
  fundable: true,
  autoPay: { kind: 'none' },
};

function stubMainIpc(electronApp) {
  return electronApp.evaluate(({ ipcMain }, accept) => {
    const replace = (channel, handler) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, handler);
    };
    replace('identity:get-status', () => ({ isUnlocked: true }));
    replace('x402:get-details', () => ({
      success: true,
      detectionId: 'det-1',
      url: 'https://pay.example/article',
      accepts: [accept],
      initialSelectionIndex: 0,
    }));
    replace('x402:get-all-permissions', () => ({
      success: true,
      permissions: globalThis.__x402Permissions || [],
    }));
    replace('x402:cancel', () => ({ success: true }));
    globalThis.__x402Updates = [];
    replace('x402:update-permission', (_event, patch) => {
      globalThis.__x402Updates.push(patch);
      return { success: true };
    });
    globalThis.__confirmCalls = [];
    replace('wallet:confirm-signing', (_event, kind, accountIndex, payload) => {
      globalThis.__confirmCalls.push({ kind, payload });
      return { success: true, token: 'x402-token-1' };
    });
    globalThis.__x402ApproveCalls = [];
    replace('x402:approve', (_event, payload) => {
      globalThis.__x402ApproveCalls.push(payload);
      return { success: true };
    });
  }, CHEAP_USDC_ACCEPT);
}

async function openPaymentCard(electronApp, window) {
  await stubMainIpc(electronApp);
  // The Network row's name comes from the real chain registry, which the
  // wallet loads at start-up.
  await window.waitForFunction(async () => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    return !!walletState.registeredChains?.[8453];
  });
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('x402:approval-needed', {
      webContentsId: 7,
      detectionId: 'det-1',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
  });
  await expect(window.locator('#sidebar-x402-approval')).toBeVisible();
}

// Evidence screenshots only: let Pay's enabled/disabled colour transition
// finish so the picture matches the state just asserted.
const settle = (window) => window.waitForTimeout(400);

const approveCalls = (electronApp) => electronApp.evaluate(() => globalThis.__x402ApproveCalls);

for (const theme of ['dark', 'light']) {
  test.describe(`${theme} theme`, () => {
    test.use({ seedSettings: { theme } });

    test('a cap below 1 USDC is stored as typed; an invalid one keeps Pay disabled', async ({
      electronApp,
      window,
    }, testInfo) => {
      await openPaymentCard(electronApp, window);

      await expect(window.locator('#x402-approval-amount')).toHaveText('0.01 USDC');
      await expect(window.locator('#x402-approval-network')).toHaveText('Base');

      const cap = window.locator('#x402-approval-grant-cap-input');
      const pay = window.locator('#x402-approval-approve');
      const capError = window.locator('#x402-approval-grant-cap-error');

      await window.check('#x402-approval-grant-toggle');

      await cap.fill('0.0000001');
      await expect(pay).toBeDisabled();
      await expect(capError).toBeVisible();
      await expect(capError).toHaveText('Enter an amount like 0.5, with at most 6 decimals.');
      await settle(window);
      await window.screenshot({ path: testInfo.outputPath(`x402-cap-invalid-${theme}.png`) });

      await cap.fill('0.005');
      await expect(pay).toBeDisabled();
      await expect(capError).toHaveText('The spend cap must cover this payment (0.01 USDC).');

      await cap.fill('0.02');
      await expect(pay).toBeEnabled();
      await expect(capError).toBeHidden();
      await settle(window);
      await window.screenshot({ path: testInfo.outputPath(`x402-cap-valid-${theme}.png`) });

      // Focus is still in the field: the click blurs it first.
      await cap.focus();
      await pay.click();

      await expect(window.locator('#sidebar-x402-approval')).toBeHidden();
      const grant = { capAmount: '20000', windowSeconds: 30 * 24 * 60 * 60 };
      // The confirmation binds the same grant the card sends.
      expect(await electronApp.evaluate(() => globalThis.__confirmCalls)).toEqual([
        { kind: 'x402-payment', payload: expect.objectContaining({ detectionId: 'det-1', acceptIndex: 0, grant }) },
      ]);
      expect(await approveCalls(electronApp)).toEqual([
        {
          webContentsId: 7,
          detectionId: 'det-1',
          selectedAcceptIndex: 0,
          grant,
          confirmation: 'x402-token-1',
        },
      ]);
    });

    // This branch's screen only lowers a cap (a raise is a new grant).
    test('the auto-pay screen shows a cap below 1 USDC exactly and saves a lower decimal cap', async ({
      electronApp,
      window,
    }, testInfo) => {
      await stubMainIpc(electronApp);
      const now = Math.floor(Date.now() / 1000);
      await electronApp.evaluate(
        (_electron, perm) => {
          globalThis.__x402Permissions = [perm];
        },
        {
          origin: 'https://pay.example',
          chainId: 8453,
          asset: CHEAP_USDC_ACCEPT.tuple.asset,
          capAmount: '20000',
          spentAmount: '10000',
          createdAt: now,
          expiresAt: now + 30 * 24 * 60 * 60,
        }
      );
      await window.evaluate(async () => {
        const { showX402Permissions } = await import('./lib/wallet/permission-manage.js');
        await showX402Permissions('https://pay.example');
      });

      const capInput = window.locator('#x402-perms-list .x402-perm-input');
      await expect(capInput).toHaveValue('0.02');
      await expect(window.locator('#x402-perms-list .x402-perm-usage-summary')).toHaveText(
        '0.01 of 0.02 USDC spent'
      );
      await settle(window);
      await window.screenshot({ path: testInfo.outputPath(`x402-perms-${theme}.png`) });

      await capInput.fill('0.015');
      await capInput.press('Enter');
      await capInput.blur();
      await expect
        .poll(() => electronApp.evaluate(() => globalThis.__x402Updates))
        .toEqual([
          {
            origin: 'https://pay.example',
            chainId: 8453,
            asset: CHEAP_USDC_ACCEPT.tuple.asset,
            capAmount: '15000',
          },
        ]);
    });
  });
}
