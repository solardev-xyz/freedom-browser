/**
 * Bytes as `0x`-prefixed hex, checked in constant stack.
 *
 * Shared by the core's verified executors (`core/naming-verified.js`, a
 * call's data and a proven revert's; `core/chain-verified.js`, a Colibri
 * revert's) and the chain replay test.
 *
 * WHY NOT A REGEXP (#478)
 *
 * A value is checked with `isHexData`, never with a pattern like
 * `/^0x(?:[0-9a-fA-F]{2})*$/`. V8 runs that one in constant stack only when it
 * compiles it with optimisation: unrolling the `{2}` into fixed-length text is
 * what lets the outer `*` become a greedy loop that keeps no backtrack entries
 * (`regexp-compiler-tonode.cc`). V8 compiles every new regexp *without*
 * optimisation once the isolate has generated over 1 MB of regexp code and has
 * over 16 MB of executable memory committed (`TooMuchRegExpCode`, `regexp.cc`;
 * both read at V8 13.6.233.17, Node 24.21.0's). Then the loop pushes backtrack
 * state per byte pair and overflows V8's 64 MB regexp stack between 2 and 4 MB
 * of input — measured on Node 24.21.0 with `--no-regexp-optimization` — as
 * `RangeError: Maximum call stack size exceeded`, which the CCIP gateway fetch
 * this came from turned into a silently skipped gateway. Both thresholds are
 * isolate-wide and the first only ever grows, so a long-running Electron main
 * process can cross them too and then reject a valid value of a few MB. In CI
 * it was an intermittent failure on a 4 MB answer: a long in-band coverage run
 * sits right at the threshold, and executable memory moves with GC.
 * `hex-data.test.js` pins this in a `--no-regexp-optimization` child.
 */

// Non-backtracking: one negated class, no quantifier, so V8 needs no backtrack
// stack whatever the input length or regexp tier.
const NON_HEX_DIGIT = /[^0-9a-fA-F]/;

/** True for a `0x`-prefixed, even-length hex string, in constant stack. */
function isHexData(value) {
  return (
    typeof value === 'string' &&
    value.startsWith('0x') &&
    value.length % 2 === 0 &&
    !NON_HEX_DIGIT.test(value.slice(2))
  );
}

module.exports = { isHexData };
