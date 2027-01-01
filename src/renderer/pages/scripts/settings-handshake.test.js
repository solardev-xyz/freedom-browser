// Settings → Advanced → Enable Handshake (#1478).
const { createElement } = require('../../../../test/helpers/fake-dom.js');
const { initHandshakeSettings } = require('./settings-handshake.js');

const RESOLVER = 'https://resolver.example/dns-query';
const flush = () => new Promise(setImmediate);

// Main in miniature: it keeps the address it was given, in its normal form, only
// if it can use it.
async function setup(stored = {}, { usable = (url) => /^https:/i.test(url) } = {}) {
  const settings = { enableHandshake: false, handshakeResolver: '', ...stored };
  let onUpdate;
  const api = {
    getSettings: jest.fn(async () => ({ ...settings })),
    saveSettings: jest.fn(async (patch) => {
      if ('enableHandshake' in patch) settings.enableHandshake = patch.enableHandshake;
      const url = patch.handshakeResolver;
      if (url === '') settings.handshakeResolver = '';
      else if (url && usable(url)) settings.handshakeResolver = new URL(url).href;
      return true;
    }),
    onSettingsUpdated: (fn) => {
      onUpdate = fn;
    },
  };
  const els = {};
  const doc = { getElementById: (id) => (els[id] ||= createElement('input')) };
  initHandshakeSettings(doc, api);
  await flush();
  const change = async (id, props) => {
    Object.assign(els[id], props);
    els[id].dispatch('change');
    await flush();
  };
  return {
    api,
    settings,
    change,
    update: (next) => onUpdate({ ...settings, ...next }),
    toggle: els['enable-handshake'],
    toggleStatus: els['handshake-status'],
    row: els['handshake-resolver-row'],
    field: els['handshake-resolver'],
    status: els['handshake-resolver-status'],
  };
}

test('is off with the resolver row hidden, and turning it on asks for an address', async () => {
  const { toggle, row, status, change, api } = await setup();
  expect(toggle.checked).toBe(false);
  expect(row.hidden).toBe(true);
  await change('enable-handshake', { checked: true });
  expect(api.saveSettings).toHaveBeenCalledWith({ enableHandshake: true });
  expect(row.hidden).toBe(false);
  expect(status.textContent).toBe('Names open once an address is entered.');
});

test('saves the address as typed and shows the one main kept', async () => {
  const { change, field, status, settings } = await setup({ enableHandshake: true });
  await change('handshake-resolver', { value: ` ${RESOLVER} ` });
  expect(settings.handshakeResolver).toBe(RESOLVER);
  expect(field.value).toBe(RESOLVER);
  expect(status.textContent).toBe('');
  await change('handshake-resolver', { value: '' });
  expect(settings.handshakeResolver).toBe('');
  expect(status.textContent).toBe('Names open once an address is entered.');
});

test('an address main refuses stays in the field with an error, and the saved one in use', async () => {
  const { change, field, status, settings } = await setup({
    enableHandshake: true,
    handshakeResolver: RESOLVER,
  });
  await change('handshake-resolver', { value: 'http://192.168.1.2/dns-query' });
  expect(field.value).toBe('http://192.168.1.2/dns-query');
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(status.textContent).toBe("Freedom can't use that address. The saved one stays in use.");
  expect(settings.handshakeResolver).toBe(RESOLVER);

  // The saved address again, in another spelling.
  await change('handshake-resolver', { value: 'HTTPS://Resolver.example:443/dns-query' });
  expect(field.value).toBe(RESOLVER);
  expect(field.getAttribute('aria-invalid')).toBeFalsy();
  expect(status.textContent).toBe('');
});

test('a save that fails says so and puts the switch back', async () => {
  const { change, api, toggle, toggleStatus } = await setup();
  api.saveSettings.mockResolvedValueOnce(false);
  await change('enable-handshake', { checked: true });
  expect(toggle.checked).toBe(false);
  expect(toggleStatus.textContent).toBe("Couldn't save the change. Try again.");
  api.saveSettings.mockRejectedValueOnce(new Error('disk full'));
  await change('enable-handshake', { checked: true });
  expect(toggle.checked).toBe(false);
  await change('enable-handshake', { checked: true });
  expect(toggle.checked).toBe(true);
  expect(toggleStatus.textContent).toBe('');
});

test('follows a change made in another window', async () => {
  const { update, toggle, row, field } = await setup();
  update({ enableHandshake: true, handshakeResolver: RESOLVER });
  expect(toggle.checked).toBe(true);
  expect(row.hidden).toBe(false);
  expect(field.value).toBe(RESOLVER);
});
