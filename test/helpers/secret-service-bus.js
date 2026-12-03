/**
 * The private bus the Linux key-store step makes (freedom-core design 0013,
 * PRF-7j; scripts/ci/keystore-secret-service.sh), as freedom-core's own
 * tests check it (tests/common: `secret_service_bus`).
 *
 * - `secretServiceBus()`: whether this run's session bus is the one the step
 *   made, with a Secret Service of its own on it: FREEDOM_TEST_SECRET_SERVICE
 *   names it, and it is DBUS_SESSION_BUS_ADDRESS. A name that isn't the
 *   session bus, or that looks like a user's own bus, throws, as does a run
 *   that FREEDOM_TEST_SECRET_SERVICE_REQUIRED=1 asks for one and that has
 *   none. Everywhere else it is false, and Jest points the helper at no bus
 *   (jest-no-user-bus.js): a test never reaches a user's keyring.
 * - `secretServiceHolds(item)`: whether that Secret Service holds Freedom's
 *   item `item` (the helper's attributes, service and item), searched with
 *   dbus-send.
 */

const { spawnSync } = require('child_process');

/** The helper's attributes (freedom-cored keystore/secret_service.rs). */
const SERVICE = 'baby.freedom.keystore';

function secretServiceBus(env = process.env, platform = process.platform) {
  if (platform !== 'linux') return false;
  const made = env.FREEDOM_TEST_SECRET_SERVICE;
  if (!made) {
    if (env.FREEDOM_TEST_SECRET_SERVICE_REQUIRED === '1') {
      throw new Error('the step requires the private bus, and made none');
    }
    return false;
  }
  if (env.DBUS_SESSION_BUS_ADDRESS !== made) {
    throw new Error("the session bus isn't the one the step made");
  }
  if (made.includes('/run/user/')) throw new Error(`${made} is a user's own session bus`);
  if (env.XDG_RUNTIME_DIR && made.includes(`${env.XDG_RUNTIME_DIR}/bus`)) {
    throw new Error(`${made} is this user's own session bus`);
  }
  // dbus-run-session's own bus: its address carries the daemon's GUID.
  if (!made.includes('guid=')) throw new Error(`${made}: no bus a step started`);
  return true;
}

/** The object paths in dbus-send's printed reply. */
function objectPaths(text) {
  return [...String(text).matchAll(/object path "([^"]+)"/g)].map((match) => match[1]);
}

function secretServiceHolds(item) {
  if (!secretServiceBus()) throw new Error('no private bus with a Secret Service');
  const out = spawnSync(
    'dbus-send',
    [
      '--session',
      '--print-reply',
      '--dest=org.freedesktop.secrets',
      '/org/freedesktop/secrets',
      'org.freedesktop.Secret.Service.SearchItems',
      `dict:string:string:service,${SERVICE},item,${item}`,
    ],
    { encoding: 'utf8', env: process.env }
  );
  if (out.status !== 0) throw new Error(`dbus-send failed: ${out.stderr}`);
  // SearchItems answers (unlocked, locked): any item in either.
  return objectPaths(out.stdout).some((p) => p.startsWith('/org/freedesktop/secrets/collection/'));
}

module.exports = { SERVICE, secretServiceBus, secretServiceHolds };
