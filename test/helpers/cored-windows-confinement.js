/**
 * freedom-cored's confinement reports on Windows from cored-v0.39.0 on, for
 * main's checks of the hello's `confinement` (core-client.js, through
 * service-client.js's `validConfinement`) and of its log line
 * (core-process.js): `serve` relaunches itself under the restricted token
 * (freedom-core design 0010, D4, and its 2026-12-03 amendment, T11; design
 * 0017, "Windows: the relaunch, as built"), or its broker serves on step 1
 * (T12).
 */

/**
 * `serve`'s report at step 2, exactly as freedom-core's
 * `tests/serve_confined.rs` (`the_hello_reports_the_confinement`) printed it
 * on windows-latest for the release (#594 at c7094130: run 47338653736, job
 * 145060641233): files and programs partial, with the token's gaps; local
 * IPC and the network unclaimed; no memory cap, as the core's job has none;
 * the mitigations; and the walk that put G's entry on its grants, finished.
 */
const STEP2_REPORT =
  '{"mechanism":"restricted-token+job","files":"partial","exec":"partial","ipc":"unavailable","network":"unavailable","gaps":["acl_grants","attributes","parent_process"],"reasons":{"ipc":"the restricted token limits local IPC only through each object\'s ACL: system pipes and RPC that grant Users or Everyone stay reachable, so nothing is claimed (design 0010, D4)","network":"no per-process network rule on Windows without AppContainer; the service\'s gate enforces the policy"},"mitigations":{"dynamic_code":"set","extension_points":"set","image_load":"set"},"walk":{"changed":5,"skipped":0,"reparse_points":0,"linked_outside":0,"refused":0,"without_acls":0,"finished":true}}';

const LATER_STEP = 'needs a restricted token or AppContainer, a later step (design 0010, D4)';
const NO_NETWORK_RULE =
  "no per-process network rule on Windows without AppContainer; the service's gate enforces the policy";
const IPC_THROUGH_ACLS =
  "the restricted token limits local IPC only through each object's ACL: system pipes and RPC that grant Users or Everyone stay reachable, so nothing is claimed (design 0010, D4)";

/**
 * Step 1's report for `serve` (offline, with no memory cap) from a broker
 * that serves itself, as fc-service's `job::fallen_back` makes it at
 * cored-v0.39.0: `files` as the fallback says, with its reason, and the rest
 * as step 1's, with no walk.
 */
function step1(files, reason) {
  return Object.freeze({
    mechanism: 'job',
    files,
    exec: 'partial',
    ipc: 'unavailable',
    network: 'unavailable',
    gaps: ['parent_process'],
    reasons: { files: reason, ipc: LATER_STEP, network: NO_NETWORK_RULE },
    mitigations: { dynamic_code: 'set', extension_points: 'set', image_load: 'set' },
  });
}

/** The broker's step-1 fallbacks (T12), each with the reason it gives. */
const STEP1_FALLBACKS = Object.freeze({
  // An older Windows that lacks a process attribute (R10): `unavailable`.
  'an older Windows': step1(
    'unavailable',
    "this Windows lacks a process attribute the restricted token's relaunch needs (UpdateProcThreadAttribute: Win32 error 50); served on step 1"
  ),
  // A relaunch refused from outside, as serve_confined.rs's
  // `a_refused_relaunch_serves_on_step_one` forces it: `blocked`.
  'a refused relaunch': step1(
    'blocked',
    "the restricted token's relaunch was refused at CreateProcessAsUserW: Win32 error 5; served on step 1"
  ),
  // The walk of the grants' ACLs stopped unfinished, as a first start beside
  // a large Radicle home may: `blocked`, and the next start resumes it.
  'an unfinished walk': step1(
    'blocked',
    'the ACL walk of the read-write grants stopped unfinished: its time budget ran out, after writing 4096 entries; the next start resumes it; served on step 1'
  ),
});

module.exports = { STEP2_REPORT, STEP1_FALLBACKS, IPC_THROUGH_ACLS, NO_NETWORK_RULE, LATER_STEP };
