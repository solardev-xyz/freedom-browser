/**
 * Jest's setup on every test file (jest.config.js `setupFiles`): on Linux
 * the key-store helper reaches the session bus its environment names
 * (DBUS_SESSION_BUS_ADDRESS, else $XDG_RUNTIME_DIR/bus, else
 * /run/user/<uid>/bus), whose Secret Service is the user's own keyring. A
 * test never touches that: unless FREEDOM_TEST_SECRET_SERVICE names this
 * run's session bus (the private one scripts/ci/keystore-secret-service.sh
 * makes, which secret-service-bus.js checks), the helper's environment
 * names a bus that can't be reached, and the helper answers `no_service`,
 * as on a host with no Secret Service.
 */

if (process.platform === 'linux') {
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS;
  if (!bus || process.env.FREEDOM_TEST_SECRET_SERVICE !== bus) {
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/nonexistent/freedom-test-no-session-bus';
  }
}
