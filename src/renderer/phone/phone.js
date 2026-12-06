// The phone panel's document (freedom-core design 0012, "The phone panel
// (PHN-3)"): main serves it from its own partition with a strict CSP and
// Trusted Types (src/main/wallet/remote/phone-panel.js). It runs main's phone
// jobs' sessions (phone-session.js) and shows the job main says
// (phone-view.js).

import { createPhoneSessionBroker } from './phone-session.js';
import { initPhoneView } from './phone-view.js';

const host = window.phonePanel;
const dark = window.matchMedia('(prefers-color-scheme: dark)');
let theme = 'system';

// Settings > Appearance, which doesn't reach `prefers-color-scheme` on every
// platform, so main tells the panel.
function applyTheme(next) {
  if (next === 'light' || next === 'dark' || next === 'system') theme = next;
  const isDark = theme === 'dark' || (theme !== 'light' && dark.matches);
  if (isDark) document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', 'light');
}
dark.addEventListener('change', () => applyTheme(theme));
applyTheme(theme);

const broker = createPhoneSessionBroker({ host });
broker.start();
initPhoneView({ broker, host, applyTheme });
host.ready();
