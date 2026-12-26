// Handshake names that point to IPFS (#1478), end to end against a real
// DNS-over-HTTPS server on loopback: switched on in Settings, looked up only
// when typed, and opened only after the page that names the resolver.

const http = require('http');
const { test, expect } = require('./fixtures');

const CID = 'bafybeifld3uybj6azujisdnxu6cm7mombldpbt3au4g33nwnqx7dsgjrta';

const u16 = (n) => [n >> 8, n & 255];

// Authenticated answers: `sample` has a DNSLink, no other name has a record.
function dnsReply(query) {
  const question = query.subarray(12);
  const owner = [];
  for (let i = 0; question[i]; i += question[i] + 1) {
    owner.push(question.subarray(i + 1, i + 1 + question[i]).toString());
  }
  const name = owner.join('.');
  const head = (answers, authority) => [0, 0, 0x81, 0xa0, 0, 1, 0, answers, 0, authority, 0, 0];
  if (name === '_dnslink.sample') {
    const text = `dnslink=/ipfs/${CID}`;
    const data = [text.length, ...Buffer.from(text)];
    const record = [0xc0, 12, 0, 16, 0, 1, 0, 0, 0, 60, ...u16(data.length), ...data];
    return { name, wire: Buffer.from([...head(1, 0), ...question, ...record]) };
  }
  const soa = [0, 0, ...new Array(19).fill(0), 60];
  const record = [0, 0, 6, 0, 1, 0, 0, 0, 60, ...u16(soa.length), ...soa];
  return { name, wire: Buffer.from([...head(0, 1), ...question, ...record]) };
}

let server;
let asked;

test.beforeEach(async () => {
  asked = [];
  server = http.createServer((request, response) => {
    const wire = new URL(request.url, 'http://resolver').searchParams.get('dns');
    const reply = dnsReply(Buffer.from(wire, 'base64url'));
    asked.push(reply.name);
    response.writeHead(200, { 'Content-Type': 'application/dns-message' });
    response.end(reply.wire);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

test.afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const resolver = () => `http://127.0.0.1:${server.address().port}/dns-query`;

const enter = async (window, address) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(address);
  await input.press('Enter');
  return input;
};

const pageAt = async (electronApp, part) => {
  let page;
  await expect
    .poll(() => {
      page = electronApp.windows().find((p) => p.url().includes(part));
      return Boolean(page);
    })
    .toBe(true);
  return page;
};

const tabUrl = (window) =>
  window.evaluate(() => {
    const wv = document.querySelector('webview.active, webview:not(.hidden)');
    return wv?.getURL?.() || '';
  });

const errorCode = async (window) => {
  const url = await tabUrl(window);
  return url ? new URL(url).searchParams.get('error') : null;
};

test('a typed name opens its IPFS site after the page that says who vouches for it', async ({
  window,
  electronApp,
  harness,
}) => {
  await harness.setContentFixture(`ipfs://${CID}/`, {
    body: '<!doctype html><title>Sample</title><p>handshake site loaded</p>',
  });

  // Settings → Advanced: off, then on, then an address Freedom can't use. The
  // hint is there once the page has read the settings, so a click counts.
  await enter(window, 'freedom://settings/advanced');
  let settings = await pageAt(electronApp, '/pages/settings.html');
  await expect(settings.locator('#handshake-resolver-status')).toHaveText(/once an address/);
  await expect(settings.locator('#enable-handshake')).not.toBeChecked();
  await expect(settings.locator('#handshake-resolver-row')).toBeHidden();
  await settings.evaluate(() => document.getElementById('enable-handshake').click());
  await expect(settings.locator('#handshake-resolver-row')).toBeVisible();
  const setResolver = (value) =>
    settings.evaluate((address) => {
      const field = document.getElementById('handshake-resolver');
      field.value = address;
      field.dispatchEvent(new Event('change'));
    }, value);

  await enter(window, 'hns://sample');
  await expect.poll(() => errorCode(window)).toBe('hns_no_resolver');
  expect(asked).toEqual([]);

  // Settings opens in a tab of its own this time, beside the error page.
  await enter(window, 'freedom://settings/advanced');
  settings = await pageAt(electronApp, '/pages/settings.html');
  await expect(settings.locator('#handshake-resolver-row')).toBeVisible();
  await setResolver('http://192.168.1.2/dns-query');
  await expect(settings.locator('#handshake-resolver-status')).toHaveText(/can't use/);
  await setResolver(resolver());
  await expect(settings.locator('#handshake-resolver-status')).toHaveText('');

  const input = await enter(window, 'HNS://Sample');
  const page = await pageAt(electronApp, '/pages/hns-attested.html');
  expect([...asked].sort()).toEqual(['_dnslink.sample', 'sample']);
  await expect(page.locator('#name-el')).toHaveText('hns://sample');
  await expect(page.locator('#uri-el')).toHaveText(`ipfs://${CID}/`);
  await expect(page.locator('#resolver-el')).toHaveText(new URL(resolver()).host);
  await expect(input).toHaveValue('hns://sample');

  await page.evaluate(() => document.getElementById('continue-btn').click());
  await expect.poll(() => tabUrl(window)).toContain(`ipfs://${CID}`);
  await expect(input).toHaveValue(new RegExp(`^ipfs://${CID}`));
  expect(asked).toHaveLength(2);

  await enter(window, 'hns://nothing');
  await expect.poll(() => errorCode(window)).toBe('hns_missing');
  expect(asked).toHaveLength(4);
});

test.describe('with Handshake already on', () => {
  test.beforeEach(async ({ window, electronApp }) => {
    await enter(window, 'freedom://settings/advanced');
    const settings = await pageAt(electronApp, '/pages/settings.html');
    const saved = await settings.evaluate(async (address) => {
      await window.freedomAPI.saveSettings({ enableHandshake: true, handshakeResolver: address });
      return window.freedomAPI.getSettings();
    }, resolver());
    expect(saved).toMatchObject({ enableHandshake: true, handshakeResolver: resolver() });
  });

  test('a web page cannot start a lookup', async ({ window, harness }) => {
    const site = 'https://example.test/';
    await harness.setContentFixture(site, {
      body: `<!doctype html><title>Site</title><a href="hns://sample">x</a>
        <script>
          document.querySelector('a').click();
          window.open('hns://sample');
          setTimeout(() => { location.href = 'hns://sample'; }, 200);
          setTimeout(() => { document.title = 'tried'; }, 1000);
        </script>`,
    });
    const input = await enter(window, site);
    await expect(window.locator('.tab.active')).toContainText('tried', { timeout: 10_000 });
    expect(asked).toEqual([]);
    await expect(input).toHaveValue(site);
  });

  test('a private window looks nothing up', async ({ electronApp }) => {
    const [priv] = await Promise.all([
      electronApp.waitForEvent('window', {
        predicate: (page) => page.url().includes('privatePartition='),
      }),
      electronApp.evaluate(({ Menu }) => {
        const find = (items) => {
          for (const item of items) {
            if (/private window/i.test(item.label) && item.click) return item;
            const nested = item.submenu && find(item.submenu.items);
            if (nested) return nested;
          }
          return null;
        };
        find(Menu.getApplicationMenu().items).click();
      }),
    ]);
    await priv.waitForSelector('[data-test="address-input"]', { state: 'visible' });
    await enter(priv, 'hns://sample');
    await expect.poll(() => errorCode(priv)).toBe('hns_private');
    expect(asked).toEqual([]);
  });

  test('switched off again, a typed name is no longer looked up', async ({
    window,
    electronApp,
    harness,
  }) => {
    const site = 'https://example.test/';
    await harness.setContentFixture(site, { body: '<!doctype html><title>Site</title>' });
    const settings = await pageAt(electronApp, '/pages/settings.html');
    await expect(settings.locator('#enable-handshake')).toBeChecked();
    await settings.evaluate(() => document.getElementById('enable-handshake').click());
    await expect(settings.locator('#handshake-resolver-row')).toBeHidden();
    // Now it is an unknown scheme like any other, which leaves the tab where it
    // is. The page opened after it shows that the name has been dealt with.
    await enter(window, 'hns://sample');
    await enter(window, site);
    await expect.poll(() => tabUrl(window)).toBe(site);
    expect(asked).toEqual([]);
  });
});
