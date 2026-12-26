// Settings → Advanced → Enable Handshake (#1478). Saves on change, as every
// Settings row does. Main alone decides which resolver address is usable
// (normalizeHnsResolver in src/main/hns-resolver.js): this saves what was typed
// and reads back what was kept.
//
// Classic page script, loaded after settings.js. `initHandshakeSettings` is
// exported for Jest; in the page `module` is undefined and it runs at once.

function initHandshakeSettings(doc, api) {
  const byId = (id) => doc.getElementById(id);
  const els = {
    toggle: byId('enable-handshake'),
    status: byId('handshake-status'),
    row: byId('handshake-resolver-row'),
    field: byId('handshake-resolver'),
    fieldStatus: byId('handshake-resolver-status'),
  };
  if (Object.values(els).some((el) => !el)) return;

  let stored = null;
  // The field holds an address main refused, shown with its error until fixed.
  let refused = false;

  const say = (el, message, kind = '') => {
    el.textContent = message;
    el.className = kind ? `rpc-status ${kind}` : 'rpc-status';
  };

  const paint = () => {
    if (!stored) return;
    const on = stored.enableHandshake === true;
    const resolver = stored.handshakeResolver || '';
    els.toggle.checked = on;
    els.row.hidden = !on;
    if (!refused && doc.activeElement !== els.field) els.field.value = resolver;
    if (refused) {
      els.field.setAttribute('aria-invalid', 'true');
      const kept = resolver ? ' The saved one stays in use.' : '';
      say(els.fieldStatus, `Freedom can't use that address.${kept}`, 'error');
    } else {
      els.field.removeAttribute('aria-invalid');
      say(els.fieldStatus, resolver ? '' : 'Names open once an address is entered.');
    }
  };

  const save = async (patch) => {
    const ok = await api.saveSettings(patch).catch(() => false);
    // Read back what main kept. If that fails, the next broadcast repaints.
    stored = await api.getSettings().catch(() => stored);
    say(els.status, ok ? '' : "Couldn't save the change. Try again.", ok ? '' : 'error');
    return ok;
  };

  els.toggle.addEventListener('change', async () => {
    await save({ enableHandshake: els.toggle.checked });
    paint();
  });

  els.field.addEventListener('change', async () => {
    const value = els.field.value.trim();
    const ok = await save({ handshakeResolver: value });
    const kept = stored?.handshakeResolver || '';
    // Main keeps the address in its normal form, or the one before if it can't
    // use this one.
    refused = ok && value !== '' && (URL.canParse(value) ? new URL(value).href : value) !== kept;
    if (ok && !refused) els.field.value = kept;
    paint();
  });

  api.onSettingsUpdated?.((settings) => {
    if (!settings) return;
    stored = settings;
    paint();
  });

  api
    .getSettings()
    .then((settings) => {
      // A broadcast that landed while this was in flight is newer.
      if (!stored) stored = settings;
      paint();
    })
    .catch((err) => console.error('[settings] could not read the Handshake setting:', err));
}

if (typeof module === 'object' && module.exports) {
  module.exports = { initHandshakeSettings };
} else {
  initHandshakeSettings(document, freedomAPI);
}
