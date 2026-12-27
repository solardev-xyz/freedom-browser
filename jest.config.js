/** @type {import('jest').Config} */
module.exports = {
  testMatch: ['**/*.test.js'],
  // Playwright specs (`test-e2e/**/*.spec.js`) must never be loaded by jest,
  // but plain `*.test.js` unit coverage for e2e helper modules is welcome —
  // e.g. test-e2e/live/myotis-sync-guard.test.js. Playwright itself only
  // matches `*.spec.js`, so the two harnesses stay disjoint.
  testPathIgnorePatterns: [
    '/node_modules/',
    '/dist/',
    '/ant-bin/',
    '/ipfs-bin/',
    '/test-e2e/.*\\.spec\\.js$',
  ],
  // No test reaches a user's own session bus, and so their keyring, through
  // the key-store helper (design 0013, PRF-7j).
  setupFiles: ['<rootDir>/test/helpers/jest-no-user-bus.js'],
  collectCoverageFrom: ['src/**/*.js', '!src/**/*.test.js', '!src/renderer/vendor/**'],
  // Coverage thresholds are intentionally below typical "healthy" targets.
  // The Swarm publishing feature landed with heavily-tested services
  // (stamp-service, publish-service,
  // feed-store, swarm-permissions, origin-utils) but a lot of renderer
  // UI glue (stamp-manager, publish-setup, node-status, balance-display)
  // that is manually smoke-tested rather than covered by unit tests.
  //
  // Pre-Swarm levels were 42/33/43/42; they were lowered to 40/33/40/41
  // in 38b07f3 to unblock CI when the UI modules landed. Follow-up:
  // either add renderer UI tests (via jsdom + DOM fixtures) to recover
  // the old global thresholds, or switch to per-path thresholds that
  // enforce high coverage on main-process service code while accepting
  // lower coverage on renderer UI.
  coverageThreshold: {
    global: {
      statements: 40,
      branches: 33,
      functions: 40,
      lines: 41,
    },
  },
  transform: {
    '^.+\\.js$': 'babel-jest',
  },
  // ESM-only dependencies jest has to transpile before it can require
  // them (`aedes` went ESM-only in 1.x, and 2.x brings the ESM-only
  // `mqtt-packet` 10 and `@platformatic/dynamic-buffer`). Node's own unflagged require(esm)
  // (v20.19/v22.12+) does not help here: jest's module registry intercepts
  // require(), and its native require(esm) path is gated on
  // `vm.SourceTextModule.prototype.hasAsyncGraph` — which needs *both*
  // node >= v24.9 and `--experimental-vm-modules`. The `jest` scripts in
  // package.json pass neither, so this transform is load-bearing on every
  // toolchain we run, CI's node 24 included. The optional `.*/node_modules/`
  // also covers a package's own nested copy, such as the @noble/hashes that
  // @ledgerhq/evm-tools keeps under its node_modules.
  transformIgnorePatterns: [
    '/node_modules/(?!(.*/node_modules/)?(@scure|@noble|micro-key-producer|micro-packed|@openlv|websocket-mqtt|ts-pattern|aedes|mqtt-packet|@platformatic/dynamic-buffer)/)',
  ],
};
