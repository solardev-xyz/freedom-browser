/**
 * This run of main: one id per process, in the intent journal's form
 * (freedom-core design 0013, "The intent journal": 8 to 64 of
 * `[A-Za-z0-9_-]`). A core restart within one run of main keeps it.
 *
 * - The intent journal's lines carry it (wallet/intent-store.js, `run`).
 * - So do Bee's keystore hand-offs, the core's (`nodes.bee_handoff`'s
 *   `run`) and main's own on the no-key-store branch, and each Bee
 *   identity write (`nodes.write_identity`'s `run`; design 0013, 5.4c:
 *   ant-manager.js, identity-manager.js). The core's sweep spares this
 *   run's hand-offs and takes other runs' once stale.
 *
 * Its own module so the node code shares the journal's id without knowing
 * the journal (wallet/intent-store.test.js keeps the vault code apart from
 * it).
 */

const crypto = require('crypto');

const RUN_ID = crypto.randomUUID();

module.exports = { RUN_ID };
