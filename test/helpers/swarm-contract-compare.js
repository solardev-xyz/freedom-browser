/**
 * What window.swarm's contract holds the core's backend to
 * (src/main/page/page-swarm.contract.test.js), case by case: a run of
 * test/helpers/swarm-contract-backends.js's `runCase` against the case's
 * recorded reference (the vectors, recorded from the JS reference through
 * the same dispatcher), with the vectors' deviations asserted as such.
 *
 * `compareCase(kase, record)` gives `{ problems, deviations }`: every way
 * the run differs from what the contract wants, as text (empty when it
 * holds), and the deviation ids asserted. Its request checks
 * (`requestProblems`, `coreWants`, `sameRequests`, and `interleaves` for
 * calls made at once) hold the behaviour cases (swarm-contract-cases.js)
 * too.
 */

const crypto = require('crypto');
const { heldOf, swarmVectors } = require('./swarm-vectors');
const { swarmIdentityModel } = require('./swarm-identity-model');

// The feed prompt's identities modelled from a case alone
// (swarm-identity-model.js): the fixture, keys.json's test keys and the
// core's vault's main wallet, never the prompt main showed. Null without
// keys.json, where nothing checks a feed prompt's identities.
let identityModel;
function model() {
  if (identityModel === undefined) identityModel = swarmIdentityModel(swarmVectors('keys.json'));
  return identityModel;
}

/**
 * Canonical JSON: keys sorted, `undefined`, bigints and byte arrays named,
 * so two values compare equal whatever realm built them (the module
 * registry's or the test's).
 */
function canonical(value) {
  if (value === undefined) return '"<undefined>"';
  if (typeof value === 'bigint') return `"<bigint ${value}>"`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    const tag = Object.prototype.toString.call(value);
    return `"<${tag} ${Buffer.from(ArrayBuffer.isView(value) ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value).toString('hex')}>"`;
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`;
}

const isDeepStrictEqual = (a, b) => canonical(a) === canonical(b);

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const show = (value) => {
  const text = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v));
  return text && text.length > 600 && !process.env.SWARM_CONTRACT_FULL ? `${text.slice(0, 600)}…` : text;
};

/**
 * A typed answer with each large string (`string_digest`: its UTF-16
 * length and its UTF-8 bytes' SHA-256, as the generator writes one) as a
 * marker naming its digest.
 */
function markDigests(typed) {
  const [tag] = Object.keys(typed);
  if (tag === 'string_digest') return { string: `<digest ${typed.string_digest} ${typed.sha256}>` };
  if (tag === 'object') return { object: typed.object.map(([key, member]) => [key, markDigests(member)]) };
  if (tag === 'array') return { array: typed.array.map((item) => (item.hole ? item : markDigests(item))) };
  return typed;
}

/** `value` with each string the typed answer digests replaced by its marker, where its digest matches. */
function foldDigests(value, typed) {
  const [tag] = Object.keys(typed);
  if (tag === 'string_digest') {
    const same =
      typeof value === 'string' && value.length === typed.string_digest && sha256(Buffer.from(value, 'utf8')) === typed.sha256;
    return same ? `<digest ${typed.string_digest} ${typed.sha256}>` : value;
  }
  if (tag === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    const out = { ...value };
    for (const [key, member] of typed.object) if (Object.hasOwn(out, key)) out[key] = foldDigests(out[key], member);
    return out;
  }
  if (tag === 'array' && Array.isArray(value)) {
    return value.map((item, i) => (typed.array[i] && !typed.array[i].hole ? foldDigests(item, typed.array[i]) : item));
  }
  return value;
}

/** A step's recorded answer as the page got it: `{ result }`, `{ error }`, `{ digest }`, and its typed form if any. */
function expectedAnswer(step) {
  if (step.result_typed !== undefined) return { result: heldOf(markDigests(step.result_typed), []), typed: step.result_typed };
  if (step.error_typed !== undefined) return { error: heldOf(markDigests(step.error_typed), []), typed: step.error_typed };
  if (step.result_digest !== undefined) return { digest: step.result_digest };
  if ('error' in step) return { error: step.error };
  return { result: step.result };
}

/** Whether a run's answer is `want`: a digest is a large result's JSON length and SHA-256. */
function sameAnswer(got, want) {
  if (want.digest) {
    if (!('result' in got)) return false;
    const text = JSON.stringify(got.result);
    return text.length === want.digest.json_length && sha256(Buffer.from(text, 'utf8')) === want.digest.sha256;
  }
  const { typed, ...plain } = want;
  if (typed) {
    const key = 'result' in plain ? 'result' : 'error';
    got = key in got ? { [key]: foldDigests(got[key], typed) } : got;
  }
  return isDeepStrictEqual(got, plain);
}

/**
 * A history row as SQLite hands it back: a number bound to the `name`
 * column (TEXT affinity) reads as its REAL text, `7.0`, as the reference's
 * better-sqlite3 gave it.
 */
function sqliteName(row) {
  if (typeof row?.name !== 'number' || !Number.isFinite(row.name)) return row;
  return { ...row, name: Number.isInteger(row.name) ? `${row.name}.0` : String(row.name) };
}

// Main's own headers, which it sends first on every node call
// (core/swarm-grammar.js `MAIN_HEADERS`); the reference's Swarm client sent
// the first of them on most.
const MAIN_HEADERS = [
  ['accept', 'application/json, text/plain, */*'],
  ['accept-encoding', 'identity'],
];
const isMain = ([name, value]) => MAIN_HEADERS.some(([n, v]) => n === name && v === value);

/**
 * Main's own headers on a request the core's executor sent, before `wire`
 * leaves them out (Codex round 3 on #1390): both are required, so a
 * regression that stops sending one fails. A ranged read's
 * `accept-encoding` reaches the node as `identity, identity`, Node's fetch
 * adding its own to a request with `Range` (the Fetch standard).
 */
function mainHeadersMissing(request) {
  const headers = request.headers || [];
  const value = (name) => headers.find(([n]) => n === name)?.[1];
  const missing = [];
  if (value('accept') !== MAIN_HEADERS[0][1]) missing.push('accept');
  const encoding = value('accept-encoding');
  const ranged = value('range') !== undefined;
  if (!(encoding === 'identity' || (ranged && encoding === 'identity, identity'))) missing.push('accept-encoding');
  return missing.length ? `lacks main's ${missing.join(' and ')}` : null;
}

// fc-swarm-provider's machine/node.rs `INLINE_BODY`.
const INLINE_BODY = 64 * 1024;

/**
 * Whether the core streams this call's body: every `bytes_up` (POST
 * `/bytes`) and `bzz_tar` (POST `/bzz` of a tar), and a `bzz_file` (POST
 * `/bzz` of anything else) past `INLINE_BODY`, a smaller one going inline
 * (fc-swarm-provider's methods/writes.rs `bytes_up`, methods/publish.rs
 * `Upload::File`).
 */
function streamedOnCore(request) {
  if (request.method !== 'POST') return false;
  if (request.path === '/bytes') return true;
  if (request.path !== '/bzz') return false;
  const type = (request.headers || []).find(([name]) => name === 'content-type')?.[1];
  return type === 'application/x-tar' || (request.body?.bytes ?? 0) > INLINE_BODY;
}

/**
 * How a request's body must be framed on the wire, which the recorded
 * headers leave out with the rest of the transport's own (Codex round 5
 * on #1390): `null` when it is. The reference (its Swarm client's fetch,
 * and page-upload.js's `http.request`, which set `content-length` themselves)
 * gave every call but a GET a `content-length` of its body, an empty one
 * 0, and a GET none. So does the core's executor for a call whose body is
 * base64 bytes; a streamed upload (swarm-shell.js "A streamed upload")
 * goes chunked, with no `content-length` (design 0015's
 * `session-transport`: "On either stack a streamed upload goes chunked";
 * `streamedOnCore`).
 */
function framingProblem(request) {
  let want;
  if (request.method === 'GET') want = 'none';
  else if (streamedOnCore(request)) want = 'transfer-encoding: chunked';
  else want = `content-length: ${request.body?.bytes ?? 0}`;
  return request.framing === want ? null : `framed ${request.framing}, not ${want}`;
}

/**
 * A request as it is compared: what crossed to the node. Main's executor
 * makes every call, with main's own headers first, so those headers are
 * left out on both sides (the run's and the reference's), and so is the
 * reference's transport (`via`).
 */
function wire(request) {
  const out = { method: request.method, path: request.path };
  if (request.query?.length) out.query = request.query;
  const headers = (request.headers || []).filter((h) => !isMain(h));
  if (headers.length) out.headers = headers;
  if (request.body) out.body = request.body;
  out.status = request.status ?? null;
  if (request.soc_valid !== undefined) out.soc_valid = request.soc_valid;
  return out;
}

/**
 * The requests the core makes in place of the reference's, by the
 * request-level marks the vectors give (`deviation_requests` in
 * swarm-grammar.json): the second `GET /stamps` of a write
 * (`stamps-one-read`) and the `GET /chunks/<root>` after a feed entry's
 * `POST /bytes` (`feed-wrap-root`) aren't made; an index lookup's
 * `GET /feeds` asks `swarm-only-root-chunk: true` (`index-probe`); and
 * readData's whole `GET /bytes` is the verified walk's chunk reads and
 * ranged `/bytes` (`read-data-verified`, a `{ walk }` mark here); a SOC
 * signed with a high `s` makes no node request (`signed-soc-low-s`: the
 * core refuses it before the row and the batch); a sign-in's
 * `GET /addresses` for an expiry `Date.parse` reads as NaN isn't made
 * (`sign-in-expiry`: the core refuses it before the node). An ACT read's
 * own `accept` of any type (#1187's act-service.js) is main's own `accept`
 * on the core's call (design 0015's `act_bytes` and `act_bzz`: the
 * reference's or main's own), which `wire` leaves out.
 */
const DROPPED_REQUESTS = new Set(['stamps-one-read', 'feed-wrap-root', 'signed-soc-low-s', 'sign-in-expiry']);

function coreWants(requests) {
  const out = [];
  for (const request of requests) {
    if (DROPPED_REQUESTS.has(request.deviation)) continue;
    if (request.deviation === 'read-data-verified') {
      out.push({ walk: request.path.slice('/bytes/'.length) });
      continue;
    }
    const want = wire(request);
    if (request.deviation === 'index-probe') want.headers = [...(want.headers || []), ['swarm-only-root-chunk', 'true']];
    if (want.headers?.some(([name]) => name === 'swarm-act-publisher')) {
      want.headers = want.headers.filter(([name, value]) => !(name === 'accept' && value === '*/*'));
    }
    out.push(want);
  }
  return out;
}

// A SOC signature as the query carries it: 65 bytes, hex.
const SIG = /^[0-9a-f]{130}$/;

/** The one `sig` member's place in a query, else -1 (none, or more than one). */
function onlySig(query) {
  const at = (query || []).flatMap(([name], i) => (name === 'sig' ? [i] : []));
  return at.length === 1 ? at[0] : -1;
}

/** Whether a request is a SOC upload, `POST /soc/<owner>/<identifier>`. */
const isSocUpload = (request) => request?.method === 'POST' && request.path.startsWith('/soc/');

/**
 * What every request a step made must hold, whichever case made it (the
 * vectors' and the behaviour cases', Codex round 3 on #1391): main's own
 * two headers (`mainHeadersMissing`); its framing (`framingProblem`); and
 * a SOC upload's one `sig`, 65 bytes in lower-case hex, that the node found
 * its owner's (`soc_valid`). `requests` are runCase's records of step
 * `k`'s; each problem as text.
 */
function requestProblems(k, requests) {
  const problems = [];
  for (const r of requests) {
    const at = `step ${k}: ${r.method} ${r.path}`;
    const lack = mainHeadersMissing(r);
    if (lack) problems.push(`${at} ${lack}`);
    const framing = framingProblem(r);
    if (framing) problems.push(`${at} ${framing}`);
    if (!isSocUpload(r)) continue;
    const sig = onlySig(r.query);
    if (sig === -1 || !SIG.test(r.query[sig][1])) problems.push(`${at}: not one sig of 65 bytes in lower-case hex: ${show(r.query)}`);
    if (r.soc_valid !== true) problems.push(`step ${k}: a SOC whose signature isn't its owner's: ${r.path}`);
  }
  return problems;
}

/**
 * A feed update's SOC as the reference's clock would have written it: its
 * payload is the update's time (8 bytes, seconds) and a reference, so the
 * core's clock gives another time and so another signature. When the
 * bodies differ only in those 8 bytes, the time is the run's (`window`),
 * both queries have exactly one `sig` in the same place and the core's is
 * a signature the node found the owner's (`soc_valid`), the core's request
 * gets the reference's time and signature and nothing else: its query's
 * other members, headers and status are compared as they came (Codex
 * round 4 on #1390).
 */
function retimedSoc(got, want, window) {
  if (got?.method !== 'POST' || !got.path.startsWith('/soc/') || got.path !== want?.path || got.soc_valid !== true) return got;
  const a = Buffer.from(got.body?.base64 ?? '', 'base64');
  const b = Buffer.from(want.body?.base64 ?? '', 'base64');
  if (a.length !== b.length || a.length < 16 || !a.subarray(0, 8).equals(b.subarray(0, 8))) return got;
  if (!a.subarray(16).equals(b.subarray(16))) return got;
  const seconds = Number(a.readBigUInt64BE(8));
  if (seconds < Math.floor(window.from / 1000) - 2 || seconds > Math.ceil(window.to / 1000) + 2) return got;
  const at = onlySig(got.query);
  if (at === -1 || at !== onlySig(want.query) || !SIG.test(got.query[at][1])) return got;
  const query = got.query.map((member, i) => (i === at ? want.query[at] : member));
  return { ...got, query, body: { ...got.body, base64: want.body.base64 } };
}

// The verified walk's intermediate chunk calls the core holds open at once
// (fc-swarm-provider's read_data.rs `OPEN_AT_ONCE`; the grammar's "8 open
// at once"): those may reach the node in any order. The leaves' own chunks
// go one at a time (`LEAF_CHUNKS_AT_ONCE`, swarm-contract-node.js).
const OPEN_AT_ONCE = 8;

/**
 * Whether `got` is the verified walk `walk` (swarm-contract-node.js
 * `verifiedWalk`): request for request, each path, header and status, as
 * many as the walk has, in its groups' order (the tree's chunks, the
 * ranged `/bytes`, the leaves fetched again), and within a group in the
 * walk's order but for the calls open at once, which may arrive at most
 * seven places from it.
 */
function sameWalk(got, walk) {
  if (got.length !== walk.length) return false;
  const used = new Set();
  return got.every((one, i) => {
    const j = walk.findIndex(
      (w, n) =>
        !used.has(n) && w.group === walk[i].group && Math.abs(n - i) < OPEN_AT_ONCE && isDeepStrictEqual(strip(one), w.request)
    );
    if (j === -1) return false;
    used.add(j);
    return true;
  });
}

/**
 * Whether the core's requests (`got`, as `wire` gives them) are `wants`
 * (`coreWants`'), each in order, as compareCase compares a vectors step: a
 * feed update's SOC taken at the reference's clock when the core's was
 * within the run's `window` (`retimedSoc`), a `{ walk }` mark standing for
 * that root's verified walk (`walks`, by root: the step's, from runCase).
 */
function sameRequests(got, wants, { window, walks = {} } = {}) {
  let at = 0;
  for (const want of wants) {
    if (want.walk) {
      const walk = walks[want.walk];
      if (!walk || !sameWalk(got.slice(at, at + walk.length), walk)) return false;
      at += walk.length;
      continue;
    }
    const one = window ? retimedSoc(got[at], want, window) : got[at];
    if (!isDeepStrictEqual(strip(one), strip(want))) return false;
    at += 1;
  }
  return at === got.length;
}

/**
 * Whether `got` (a step's requests, as `wire` gives them) is the requests
 * of `sequences` made at once (each a list of `coreWants`'): every
 * request one of theirs, exactly, each sequence's in its own order, none
 * missing and none over. Only the order between sequences is free. A
 * `{ walk }` mark is that root's verified walk (`walks`): the
 * requests that are the walk's must be it (`sameWalk`, the calls it holds
 * open at once in any order), all after what comes before the mark in its
 * sequence and before what comes after it.
 */
function interleaves(got, sequences, { walks = {} } = {}) {
  let rest = got;
  let seqs = sequences;
  for (const root of sequences.flat().flatMap((want) => (want.walk ? [want.walk] : []))) {
    const walk = walks[root];
    if (!walk) return false;
    const ofWalk = (one) => walk.some((w) => isDeepStrictEqual(strip(one), w.request));
    const mine = rest.filter(ofWalk);
    if (!sameWalk(mine, walk)) return false;
    const start = { walk: root, at: 'start' };
    const end = { walk: root, at: 'end' };
    seqs = seqs.map((seq) => seq.flatMap((want) => (want.walk === root ? (walk.length ? [start, end] : []) : [want])));
    if (!walk.length) continue;
    // The walk's span in `got`, as two marks where it begins and ends.
    const first = rest.findIndex(ofWalk);
    const last = rest.length - 1 - [...rest].reverse().findIndex(ofWalk);
    rest = rest.flatMap((one, i) => {
      if (!ofWalk(one)) return [one];
      return [...(i === first ? [start] : []), ...(i === last ? [end] : [])];
    });
  }
  const seen = new Map();
  const from = (places) => {
    const at = places.reduce((sum, n) => sum + n, 0);
    if (at === rest.length) return places.every((n, i) => n === seqs[i].length);
    const key = places.join(',');
    if (!seen.has(key)) {
      seen.set(
        key,
        seqs.some(
          (seq, i) =>
            places[i] < seq.length &&
            isDeepStrictEqual(strip(rest[at]), strip(seq[places[i]])) &&
            from(places.map((n, j) => (j === i ? n + 1 : n)))
        )
      );
    }
    return seen.get(key);
  };
  return from(seqs.map(() => 0));
}

/** Whether a node rule's `match` takes request `r` (swarm-contract-node.js `matches`). */
const ruleTakes = (match, r) =>
  (!match.method || match.method === r.method) &&
  (!match.path || match.path === r.path) &&
  (!match.prefix || r.path.startsWith(match.prefix));

/**
 * Where among `wants` (the reference's requests as the core makes them)
 * the core's own refusal is: the last request whose reply the case
 * scripts, by a node rule or by `stamps_label_bytes` (the stamps reply
 * past the cap); a `{ walk }` mark is its root's `GET /bytes`. -1 when the
 * case scripts none.
 */
function failingAt(kase, wants) {
  const rules = kase.node?.rules || [];
  const scripted = (r) =>
    rules.some(({ match }) => ruleTakes(match, r)) ||
    (kase.node?.stamps_label_bytes !== undefined && r.method === 'GET' && r.path === '/stamps');
  for (let i = wants.length - 1; i >= 0; i--) {
    if (scripted(wants[i].walk ? { method: 'GET', path: `/bytes/${wants[i].walk}` } : wants[i])) return i;
  }
  return -1;
}

/** A request without what isn't compared: the node's own SOC check. */
function strip(request) {
  if (!request || typeof request !== 'object') return request;
  const { soc_valid: _valid, ...rest } = request;
  return rest;
}

/** A refusal's text's wait, in whole seconds: "Retry in 60 s." */
const RETRY_IN = /Retry in (\d+) s/g;

/**
 * The core's clock writes the times the reference's fixed clock did
 * (`clocks`: the case's and its steps'): a number or an ISO time the run
 * wrote within its window, where the reference has one of the clocks, is
 * taken as that clock. Walks `got` along `want`.
 */
function clockFixer(clocks, window) {
  const iso = new Set(clocks.map((t) => new Date(t).toISOString()));
  const within = (t) => t >= window.from - 1000 && t <= window.to + 1000;
  const spent = window.to - window.from + 1000;
  /*
   * An error's text with the wait its `data.retryAfterMs` gives, which the
   * same running clock shortened (`fixed`: the error with that wait taken
   * as the reference's): the text differs from the reference's in its one
   * "Retry in N s" alone, N is the core's wait in seconds rounded up, as
   * the core writes it, and N is within the run's seconds of the
   * reference's (which that wait taken as the reference's implies; the
   * text is held to it all the same). Taken as the reference's text;
   * anything else stays.
   */
  const fixRetryText = (fixed, got, want) => {
    const gotMs = got.data?.retryAfterMs;
    const wantMs = want.data?.retryAfterMs;
    if (typeof got.message !== 'string' || typeof want.message !== 'string') return fixed;
    if (typeof gotMs !== 'number' || typeof wantMs !== 'number' || fixed.data?.retryAfterMs !== wantMs) return fixed;
    const waits = [...want.message.matchAll(RETRY_IN)];
    if (waits.length !== 1) return fixed;
    const [{ 0: text, 1: wantSeconds, index }] = waits;
    const n = Math.ceil(gotMs / 1000);
    const reference = Number(wantSeconds);
    if (reference !== Math.ceil(wantMs / 1000) || n > reference || n < reference - Math.ceil(spent / 1000)) return fixed;
    const shortened = `${want.message.slice(0, index)}Retry in ${n} s${want.message.slice(index + text.length)}`;
    return got.message === shortened ? { ...fixed, message: want.message } : fixed;
  };
  // A batch's `expiresAt` (#1416's storage status): the clock it was read
  // at plus the batch's TTL, so the run's clock moves it by as much as it
  // moves a clock.
  const movedFromAClock = (got, want) => {
    const shift = Date.parse(got) - Date.parse(want);
    return clocks.some((c) => shift >= window.from - c - 1000 && shift <= window.to - c + 1000);
  };
  const fix = (got, want, key) => {
    if (typeof want === 'number' && clocks.includes(want) && typeof got === 'number' && within(got)) return want;
    if (key === 'expiresAt' && typeof want === 'string' && typeof got === 'string' && ISO_TIME.test(want) && ISO_TIME.test(got)) {
      if (movedFromAClock(got, want)) return want;
    }
    // A wait the core's running clock has shortened since its window began.
    if (key === 'retryAfterMs' && typeof want === 'number' && typeof got === 'number' && got <= want && got >= want - spent) {
      return want;
    }
    if (typeof want === 'string' && iso.has(want) && typeof got === 'string' && within(Date.parse(got))) return want;
    if (Array.isArray(got) && Array.isArray(want)) return got.map((item, i) => fix(item, want[i]));
    if (got && want && typeof got === 'object' && typeof want === 'object' && !Array.isArray(got)) {
      const fixed = Object.fromEntries(Object.entries(got).map(([name, value]) => [name, fix(value, want[name], name)]));
      return fixRetryText(fixed, got, want);
    }
    return got;
  };
  return fix;
}

const ISO_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

// A sign-in message's `Issued At:` line (#1416), and the time it holds as
// main's storage-service.js writes it: whole seconds, `Z`.
const ISSUED_AT = /^Issued At: (.*)$/m;
const WHOLE_SECONDS = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const isSignIn = (value) =>
  value !== null &&
  typeof value === 'object' &&
  Object.keys(value).sort().join() === 'address,message,signature' &&
  Object.values(value).every((member) => typeof member === 'string');

/**
 * A sign-in the core signed at its own clock (#1416, freedom-core #684),
 * taken as the reference's when it is the reference's in all else: its
 * message the reference's but for `Issued At`, a whole second within the
 * run's window; its address the reference's; and its signature the node
 * wallet's over that message (EIP-191, recovered to that address). The
 * clock moves `Issued At`, and so the signature, and nothing else.
 */
function signInFixed(got, want, window) {
  const answer = got?.result;
  const reference = want?.result;
  if (!isSignIn(answer) || !isSignIn(reference) || answer.address !== reference.address) return got;
  const issued = ISSUED_AT.exec(answer.message);
  if (!issued || !ISSUED_AT.test(reference.message) || !WHOLE_SECONDS.test(issued[1])) return got;
  if (answer.message.replace(ISSUED_AT, '') !== reference.message.replace(ISSUED_AT, '')) return got;
  const at = Date.parse(issued[1]);
  if (!(at >= Math.floor(window.from / 1000) * 1000 && at <= window.to)) return got;
  let signer;
  try {
    signer = require('ethers').verifyMessage(answer.message, answer.signature);
  } catch {
    return got;
  }
  return signer === reference.address ? want : got;
}

/** A store file's text with the core's times fixed, as it would read with the reference's clock. */
function fixedText(got, want, fix) {
  if (typeof got !== 'string' || typeof want !== 'string') return got;
  try {
    return JSON.stringify(fix(JSON.parse(got), JSON.parse(want)), null, 2);
  } catch {
    return got;
  }
}

/** The prompts a step's recorded events show. */
const promptsOf = (step) => (step.events || []).filter((e) => e.prompt).map((e) => e.prompt);

// The writes that sign with their feed's own identity (page-swarm.js
// `FIXED_PUBLISHER`, freedom-core #753).
const FIXED_PUBLISHER = new Set(['swarm_updateFeed', 'swarm_writeFeedEntry']);

// A feed name as main's methods accept one (page-swarm.js `feedName`).
function feedNameOf(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || value.includes('/')) return undefined;
  for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) < 32) return undefined;
  return value;
}

/** A string member of a step's typed params, or undefined. */
function stepString(step, field) {
  const members = Array.isArray(step.params?.object) ? step.params.object : [];
  const typed = members.find(([key]) => key === field)?.[1];
  return typeof typed?.string === 'string' ? typed.string : undefined;
}

/**
 * The feed a step's fixed write names, as the core looks it up
 * (fc-swarm-provider's feed_write.rs): an update's `feedId`, any non-empty
 * string; an entry's `name`, as `feedName` accepts one. The case's model,
 * not main's: main reads neither (freedom-core #783).
 */
function stepFeedName(step) {
  if (step.method === 'swarm_updateFeed') {
    const id = stepString(step, 'feedId');
    return id ? id : undefined;
  }
  return feedNameOf(stepString(step, 'name'));
}

/**
 * Whether the core looks up a step's fixed feed (feed_write.rs's params,
 * before its record): a name it takes, and for an update a 64-hex
 * reference. The case's model, as `stepFeedName`.
 */
function stepLooksUp(step) {
  if (stepFeedName(step) === undefined) return false;
  return step.method !== 'swarm_updateFeed' || /^[0-9a-fA-F]{64}$/.test(stepString(step, 'reference') ?? '');
}

/** The case's stored record of a step's fixed feed, or null. */
function storedFeed(kase, step) {
  const name = stepFeedName(step);
  let feeds;
  try {
    feeds = JSON.parse(kase.feeds);
  } catch {
    feeds = null;
  }
  const stored = name !== undefined ? feeds?.origins?.[kase.origin]?.feeds : null;
  return stored && Object.hasOwn(stored, name) ? stored[name] : null;
}

/**
 * The publisher main's prompt must name for a step's fixed feed, found from
 * the case alone (`model`, never the received view): the identity the
 * fixture says the feed's writes sign with, its own (`identityId`) while the
 * site stores it, else the site's active one, as the core lists it, its
 * owner from the test keys; null for no such feed. The feed's stored owner,
 * which can name another key, plays no part (freedom-core #756).
 */
function publisherWanted(kase, step, mainWallet) {
  return model()?.publisherOf(kase, storedFeed(kase, step), mainWallet) ?? null;
}

/** A step's params as the page sent them. */
function paramsOf(step) {
  try {
    return step.plain !== undefined ? step.plain : heldOf(step.params, step.parts || []);
  } catch {
    return undefined;
  }
}

/**
 * The feed prompt main shows for `step` as the case alone models it
 * (`model`), without a fixed feed's publisher: for a prompt the reference
 * didn't record (`MAIN_ASKS`).
 */
function viewWanted(kase, step, mainWallet) {
  return model()?.viewOf(kase, step, paramsOf(step), mainWallet) ?? null;
}

/**
 * A prompt main showed for step `step`, checked and made comparable with the
 * reference's. For a fixed feed's prompt (told from the step's method,
 * freedom-core #753, a change of main's own prompt since the recording):
 * `problems` gets a view with no `publisher` of its own, one other than
 * `publisherWanted`'s (null included), and an identity the harness
 * submitted on it. Then `publisher` is taken out of main's view and
 * `identity` out of the answer's choices, as out of the reference's
 * (`wantedPrompt`). What the harness submitted is never compared.
 */
function gotPrompt(prompt, { kase, step, k, problems, mainWallet = null }) {
  const { submitted, ...shown } = prompt || {};
  if (shown.kind !== 'swarm.feed' || !FIXED_PUBLISHER.has(step.method)) return shown;
  const view = shown.view && typeof shown.view === 'object' ? shown.view : {};
  if (!Object.hasOwn(view, 'publisher')) {
    problems.push(`step ${k}: the feed prompt for ${step.method} names no publisher`);
  } else {
    const wanted = publisherWanted(kase, step, mainWallet);
    if (!isDeepStrictEqual(view.publisher, wanted)) {
      problems.push(`step ${k}: the feed prompt named ${show(view.publisher)} as the publisher, against ${show(wanted)}`);
    }
  }
  if (submitted && typeof submitted === 'object' && Object.hasOwn(submitted, 'identity')) {
    problems.push(`step ${k}: an identity was picked on the fixed feed prompt: ${show(submitted)}`);
  }
  const { publisher: _publisher, ...rest } = view;
  return { ...shown, view: rest, answer: withoutPick(shown.answer) };
}

// An answer's choices without an identity pick.
function withoutPick(answer) {
  if (!answer?.choices || typeof answer.choices !== 'object') return answer;
  const { identity: _identity, ...choices } = answer.choices;
  return { ...answer, choices };
}

/** The reference's prompt for step `step`, its pick taken out on a fixed feed's. */
function wantedPrompt(prompt, step) {
  if (prompt?.kind !== 'swarm.feed' || !FIXED_PUBLISHER.has(step.method)) return prompt;
  return { ...prompt, answer: withoutPick(prompt.answer) };
}

/**
 * The feed store the reference left, as main leaves it where every feed
 * prompt of the case was a fixed feed's (freedom-core #753, a change of
 * main's own since the recording): the reference made the picked identity
 * active again on each, which only set its last use; main's names the
 * feed's publisher and makes no identity active, so each identity's
 * `lastUsedAt` is the seed's. Any other case's store is the reference's.
 */
function feedsWithoutFixedActivations(kase, feedsText) {
  const feedPrompts = kase.steps.flatMap((step) => promptsOf(step).filter((p) => p.kind === 'swarm.feed').map(() => step));
  if (feedPrompts.length === 0 || feedPrompts.some((step) => !FIXED_PUBLISHER.has(step.method))) return feedsText;
  let after;
  let seeded;
  try {
    after = JSON.parse(feedsText);
    seeded = JSON.parse(kase.feeds);
  } catch {
    return feedsText;
  }
  let changed = false;
  for (const [origin, entry] of Object.entries(after?.origins || {})) {
    const before = seeded?.origins?.[origin]?.identities || {};
    for (const [id, identity] of Object.entries(entry?.identities || {})) {
      const was = Object.hasOwn(before, id) ? before[id] : null;
      if (!identity || typeof identity !== 'object' || !was || !Object.hasOwn(identity, 'lastUsedAt') || !Object.hasOwn(was, 'lastUsedAt')) continue;
      if (identity.lastUsedAt !== was.lastUsedAt) {
        identity.lastUsedAt = was.lastUsedAt;
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(after, null, 2) : feedsText;
}

/**
 * The stores a case leaves as the contract wants them: the reference's, or
 * where a deviation answered in its place (`deviated`, the answer it gave)
 * what that leaves (`deviationAfter`), each with main's own fixed-feed
 * change (`feedsWithoutFixedActivations`).
 */
function afterWanted(kase, deviated = null, beforeAnyNode = false) {
  const deviation = deviationOf(kase);
  const how = deviation ? deviationWant(kase) : 'reference';
  const after = how !== 'reference' && deviated ? deviationAfter(kase, how, deviated, beforeAnyNode) : kase.after;
  return { ...after, feeds: feedsWithoutFixedActivations(kase, after.feeds) };
}

/**
 * The `swarm.request`s main sends the core for a step, each its method and
 * approval: the step's own where the reference's reached its backend (its
 * `service` event, with the approval the reference gave it;
 * `swarm_unsubscribe` never reaches the core, D5). A `MAIN_ASKS` case
 * names its own.
 */
function sentWanted(step, asks) {
  if (asks) return asks.sent;
  const out = [];
  const service = (step.events || []).find((event) => event.service)?.service;
  if (service && step.method !== 'swarm_unsubscribe') {
    // How main approved it: as the reference recorded it where it did;
    // else, for a method main sends with its approval, `user` where the
    // step showed a prompt that approves it (any but the vault's unlock and
    // the manifest's sheet), `auto` where its rule answered; nothing for the
    // rest.
    const approves = promptsOf(step).some((prompt) => prompt.kind !== 'vault.unlock' && prompt.kind !== 'swarm.manifest');
    let approval = null;
    if (APPROVED_METHODS.has(step.method)) approval = service.approval ?? (approves ? 'user' : 'auto');
    out.push({ method: step.method, approval });
  }
  return out;
}

// The methods main sends with how it approved them (page-swarm.js): the
// uploads, the sends, feeds and signing, an ACT open, and storage's add and
// sign-in.
const APPROVED_METHODS = new Set([
  'swarm_publishData',
  'swarm_publishFiles',
  'swarm_publishChunk',
  'swarm_publishSingleOwnerChunk',
  'swarm_sendPss',
  'swarm_sendGsoc',
  'swarm_createFeed',
  'swarm_updateFeed',
  'swarm_writeFeedEntry',
  'swarm_writeSingleOwnerChunk',
  'swarm_getSigningIdentity',
  'swarm_getEncryptionKey',
  'swarm_deriveSharedSecrets',
  'swarm_openAct',
  'swarm_addBatch',
  'swarm_signIn',
]);

/**
 * The vectors' `core` answers the browser's own route test now reads
 * otherwise: the suite holds these cases to the reference's answer, and
 * counts them. Not changed here: they are freedom-core's vectors to
 * update.
 */
const KNOWN_CORE_VECTOR_DIFFERENCES = Object.freeze({
  'subscribe-gsoc-topic-remote-node-tor':
    "Tor on, no proxy, a node at a normal address: the vectors' core answer refuses it (subscribe-proxy, written " +
    'before design 0015\'s 2026-11-28 amendment, "Question 4\'s test"); Freedom\'s Tor carries `.onion` names only, so ' +
    "main's route test reads the node DIRECT and the core subscribes, as the reference did. A core vectors update, " +
    'after the user answers U-1 (the SWM-6 to SWM-9 plan, point 14)',
});

// Main's answer to a feed or signing prompt the user closed (page-swarm.js
// `FEED_REJECTED`).
const FEED_REJECTED = Object.freeze({ code: 4001, message: 'User rejected feed access' });
// What the harness answers a prompt main shows in a `MAIN_ASKS` case.
const CLOSED_BY_THE_USER = 'dismissed';

/**
 * The cases where main asks the user where the reference's main sent the
 * write its site's rule answered (freedom-cored 0.49.0, freedom-core #753;
 * page-swarm.js `ruleCovers`, `ruleRefusal`): a change of main's own since
 * the recording, the core's answers unchanged. A rule covers only the
 * signer it was turned on for, so main sends `auto` only where the core
 * reads it as covering the site's active signer; and a write the rule
 * answered that the core refuses `not_auto_approved` becomes that write's
 * prompt. The harness closes each prompt main shows (`closesPrompts`), and
 * the case is held to `answer`, the prompts' kinds (each closed, a fixed
 * feed's naming its publisher), the `swarm.request`s main sent (`sent`:
 * each method and approval), its node requests (`reference`: the recorded
 * ones, up to the core's refusal; `none`), and the recorded stores. Each is
 * one step.
 */
const MAIN_ASKS = Object.freeze({
  'write-feed-rule-off-before-write': {
    why: "the rule turned off mid-write: the core's late refusal, then this write's prompt (closed)",
    answer: FEED_REJECTED,
    prompts: ['swarm.feed'],
    requests: 'reference',
    sent: [{ method: 'swarm_writeFeedEntry', approval: 'auto' }],
  },
  'write-soc-rule-off-before-write': {
    why: "the rule turned off mid-write: the core's late refusal, then this write's prompt (closed)",
    answer: FEED_REJECTED,
    prompts: ['swarm.feed'],
    requests: 'reference',
    sent: [{ method: 'swarm_writeSingleOwnerChunk', approval: 'auto' }],
  },
  'create-feed-ethereum-wallet': {
    why: 'an Ethereum wallet identity gives the site no signer, so its feed rule covers nothing: the prompt (closed)',
    answer: FEED_REJECTED,
    prompts: ['swarm.feed'],
    requests: 'none',
    sent: [],
  },
  'signing-identity-ethereum-wallet': {
    why: 'an Ethereum wallet identity gives the site no signer, so its signing rule covers nothing: the prompt (closed)',
    answer: FEED_REJECTED,
    prompts: ['swarm.feed'],
    requests: 'none',
    sent: [],
  },
  'write-soc-ethereum-wallet-first': {
    why: 'an Ethereum wallet identity gives the site no signer, so its signing rule covers nothing: the prompt (closed)',
    answer: FEED_REJECTED,
    prompts: ['swarm.feed'],
    requests: 'none',
    sent: [],
  },
  'write-soc-app-scoped-index-missing': {
    why: "an app-scoped identity with no index gives the site no signer, so its signing rule covers nothing; the prompt's identity read refuses it",
    answer: { code: -32603, message: 'App-scoped identity is missing a publisher key index' },
    prompts: [],
    requests: 'none',
    sent: [],
  },
  'write-soc-app-scoped-index-string': {
    why: "an app-scoped identity whose index is a string gives the site no signer, so its signing rule covers nothing; the prompt's identity read refuses it",
    answer: { code: -32603, message: 'App-scoped identity is missing a publisher key index' },
    prompts: [],
    requests: 'none',
    sent: [],
  },
});

/** Whether the harness closes the prompts main shows in `kase` (`MAIN_ASKS`). */
const closesPrompts = (kase) => Object.hasOwn(MAIN_ASKS, kase?.id);

/**
 * The deviation a case is held to, or null for the reference's answers. A
 * known core-vectors difference (`KNOWN_CORE_VECTOR_DIFFERENCES`) is held
 * to the reference. `subscribe-proxy`'s refusal is main's own route test
 * (subscription-registry.js, SWM-7's PR 7.3).
 */
function deviationOf(kase) {
  if (!kase.deviation || Object.hasOwn(KNOWN_CORE_VECTOR_DIFFERENCES, kase.id)) return null;
  return kase.deviation;
}

/** The core's text for each transport failure class (fc-swarm-provider machine/node.rs). */
const TRANSPORT_TEXTS = Object.freeze({
  unreachable: 'fetch failed',
  error: 'fetch failed: other side closed',
  aborted: 'This operation was aborted',
});

/** What the core answers in a deviation's place: `exact` (the case's `core`), `cancelled`, `transport`, or the reference's. */
function deviationWant(kase) {
  if (kase.core && typeof kase.core === 'object') return 'exact';
  if (kase.deviation === 'deadlines') return 'cancelled';
  if (kase.deviation === 'transport-error-text') return 'transport';
  return 'reference';
}

/**
 * A feed prompt's Ethereum wallet rows as main showed them, each held to the
 * case's model (`viewWanted`) before `walletLabels` takes the core's main
 * wallet back to the reference's: either form passes that, so the raw row
 * must be the core's own (Codex's third look at the 0.49.0 pin). `problems`
 * gets a row the model lists otherwise, or not at all.
 */
function walletRowsHeld(prompt, { kase, step, k, problems, mainWallet }) {
  if (prompt?.kind !== 'swarm.feed' || !Array.isArray(prompt.view?.identities)) return;
  const wanted = viewWanted(kase, step, mainWallet);
  if (!wanted) return;
  for (const row of prompt.view.identities) {
    if (row?.mode !== 'ethereum-wallet') continue;
    const want = wanted.identities.find((identity) => identity.id === row.id) ?? null;
    if (!isDeepStrictEqual(row, want)) problems.push(`step ${k}: the feed prompt listed ${show(row)} against ${show(want)}`);
  }
}

/**
 * A prompt's view, its Ethereum wallet identities as the reference showed
 * them: the core's vault always holds the main wallet
 * (index 0, `Main Wallet`, which can't be removed), where the generator's
 * vault listed no account, so the reference showed no owner and the label
 * `Ethereum wallet`. Only those two, only for the main wallet's identity
 * (`mainWallet`: its address in the core's vault), and only when the
 * core's label is `Main Wallet` (Codex round 4 on #1390).
 */
function walletLabels(prompt, want, mainWallet) {
  const ids = prompt?.view?.identities;
  const wanted = want?.view?.identities;
  if (!Array.isArray(ids) || !Array.isArray(wanted)) return prompt;
  const identities = ids.map((identity, i) =>
    identity?.id === 'ethereum-wallet:0' &&
    identity.label === 'Main Wallet' &&
    wanted[i]?.id === 'ethereum-wallet:0' &&
    wanted[i].label === 'Ethereum wallet' &&
    wanted[i].owner === null &&
    identity.owner === mainWallet
      ? { ...identity, label: wanted[i].label, owner: null }
      : identity
  );
  return { ...prompt, view: { ...prompt.view, identities } };
}

/**
 * `(got, want) => got` with each time the core's clock wrote within the
 * run taken as the case's (`clockFixer`).
 */
function timeFixer(kase, record) {
  const clocks = [kase.clock, ...kase.steps.map((step) => step.clock).filter((t) => t !== undefined)];
  return clockFixer(clocks, record.window);
}

/** History rows in insertion order: the reference's fixed clock gave them all one time, so its newest-first order is by id. */
const byId = (rows) => [...rows].sort((a, b) => a.id - b.id);

// What the page gets when the core cancels its request at the page's timer
// (`deadlines`): the core's `cancelled` (service-client.js `cancelled()`),
// which page-swarm-core.js's `failure` hands on as -32603 with its text.
const CANCELLED = Object.freeze({ code: -32603, message: 'Cancelled' });
// The text a cancelled request's history row ends with (design 0015,
// "Main cancels": "A history row ends `failed` with the text
// `cancelled`").
const CANCELLED_ROW = 'cancelled';

/**
 * The stores a deviation leaves, from the recorded ones and the core's
 * answer (`answer`: the case's `core`, or for `cancelled` and `transport`,
 * what the step answered, whose code and data are already held to the
 * reference's): the case's own `core.after` where it names one; else the
 * feed store as recorded, and each history row as recorded, but ended as
 * the core's answer ends it. A failed answer fails the row: status
 * `failed`, the answer's text as its error (`cancelled` for a cancel), and
 * no reference, URL, tag or batch, as every failed row the reference
 * writes has none. A refusal before any node call (`core_before`) comes
 * before the row too, as the reference's own size refusals write none
 * (`publish-data-too-large`). The core's times are held to the run's
 * window by the caller. Every such deviation is one step, so its rows are
 * that step's.
 */
function deviationAfter(kase, how, answer, beforeAnyNode = false) {
  if (how === 'exact' && kase.core.after) return kase.core.after;
  if (kase.core_before === 'any node call' || beforeAnyNode) return { feeds: kase.after.feeds, history: [] };
  if (!('error' in answer)) return kase.after;
  const text = how === 'cancelled' ? CANCELLED_ROW : answer.error.message;
  const failed = (row) => ({
    ...row,
    status: 'failed',
    reference: null,
    bzzUrl: null,
    tagUid: null,
    batchIdUsed: null,
    errorMessage: text,
  });
  return { feeds: kase.after.feeds, history: kase.after.history.map(failed) };
}

/**
 * The steps main now refuses before any prompt or hand-off: freedom-core
 * #766's params check (cored 0.51.0, design 0015's deviation
 * `params-before-prompt`), which main asks before any sheet, prompt, touch,
 * grant write, rule or unlock (page-swarm.js `paramsCheckFirst`). The
 * reference prompted first (or handed the request over) and refused after;
 * such a step shows main nothing and sends the core nothing: no prompt, no
 * `swarm.request`, no node request, no history row. Read from the step by
 * fc-swarm-provider's `tests/check_vectors.rs`'s own classification, not
 * from main, so a check main stops asking fails these cases:
 * - a step main handed over (its `service` event) of one of the 16 methods
 *   the check checks (`PARAMS_CHECKED`), answered (the case's `core` where
 *   a deviation changes its last step) -32602 on its params: not a state's
 *   refusal (`STATE_REASONS`, and the six named in `STATE_REFUSED`);
 * - the nine SOCs whose owner is one of Freedom's keys (`OWNER_FIRST`),
 *   which their request refuses `freedom_identity` and the check, which
 *   reads neither the vault nor the node, on their signature
 *   (`SIGNATURE_REFUSED`): main's answer now.
 * The compare test pins the classification's counts: 173 prompted steps,
 * 21 upload statuses and subscriptions, the nine SOCs.
 */
const PARAMS_CHECKED = Object.freeze(
  new Set([
    'swarm_publishData',
    'swarm_publishFiles',
    'swarm_publishChunk',
    'swarm_getUploadStatus',
    'swarm_createFeed',
    'swarm_updateFeed',
    'swarm_writeFeedEntry',
    'swarm_writeSingleOwnerChunk',
    'swarm_publishSingleOwnerChunk',
    'swarm_deriveSharedSecrets',
    'swarm_sendPss',
    'swarm_sendGsoc',
    'swarm_subscribe',
    'swarm_openAct',
    'swarm_addBatch',
    'swarm_signIn',
  ])
);
// The -32602 refusals that come from the state, not the params.
const STATE_REASONS = Object.freeze(
  new Set([
    'feed_not_found',
    'feed_owner_changed',
    'index_already_exists',
    'rate_limited',
    'batch_in_use',
    'batch_not_found',
    'not_batch_owner',
    'batch_expired',
    'limit_exceeded',
    'act_not_found',
    'content_not_found',
    'chunk_not_found',
    'feed_empty',
    'entry_not_found',
    'chunk_type_mismatch',
    'too_many_subscriptions',
    'data_too_large',
  ])
);
// Refusals with a reason a params check also gives, which the state gave.
const STATE_REFUSED = Object.freeze(
  new Set([
    'subscribe-no-page/0',
    'subscribe-pss-history-starting-node/0',
    'subscribe-pss-history-starting-node-no-grant/0',
    'open-act-node-400/0',
    'add-batch-connect-400-relay/0',
    'add-batch-connect-400-relay-chain-capability/0',
  ])
);
const OWNER_FIRST = Object.freeze(
  new Set([
    'publish-soc-owner-bee-wallet/0',
    'publish-soc-owner-bee-wallet-locked/0',
    'publish-soc-owner-bee-wallet-not-in-meta/0',
    'publish-soc-owner-bee-wallet-no-meta/0',
    'publish-soc-owner-user-wallet/0',
    'publish-soc-owner-user-wallet-locked/0',
    'publish-soc-owner-second-account/0',
    'publish-soc-owner-device-account/0',
    'publish-soc-owner-before-readiness/0',
  ])
);
const SIGNATURE_REFUSED = Object.freeze({
  code: -32602,
  message: 'The signature does not recover to owner for this identifier and chunk',
  data: Object.freeze({ reason: 'invalid_signature' }),
});

/**
 * Main's answer for step `k` of `kase` where the params check refuses it
 * first (above): `{ answer }`, or null where the step goes as the
 * reference's did.
 */
function refusedByCheck(kase, k) {
  const step = kase.steps[k];
  if (step.page === false || !(step.events || []).some((event) => event.service)) return null;
  const sid = `${kase.id}/${k}`;
  if (OWNER_FIRST.has(sid)) return { answer: { error: { ...SIGNATURE_REFUSED, data: { ...SIGNATURE_REFUSED.data } } } };
  if (!PARAMS_CHECKED.has(step.method)) return null;
  const core = kase.deviation && kase.core && typeof kase.core === 'object' ? kase.core : null;
  const want = core && k === kase.steps.length - 1 ? core : step;
  const error = want.error;
  if (!error || error.code !== -32602) return null;
  if (STATE_REASONS.has(error.data?.reason) || STATE_REFUSED.has(sid)) return null;
  return { answer: { error } };
}

/**
 * The fixed feed writes main now refuses before their prompt (freedom-core
 * #783, design 0015's deviation `feed-write-before-prompt`): an update or
 * entry the reference prompted for (`swarm.feed`), whose params pass, and
 * which the core then refused on the feed's state. No feed of that name in
 * the case's store, or a publisher that can't sign (an Ethereum wallet
 * identity). The core's description of the write, which main asks once
 * the site is connected and the vault unlocked, gives that refusal: main
 * shows no feed prompt (the manifest sheet and the unlock before it are
 * shown as before), writes nothing (no feed grant) and sends the core no
 * request. Read from the case alone. `{ answer }`, the step's recorded
 * refusal, or null where the step goes as the reference's did.
 */
function refusedByDescription(kase, k, mainWallet = null) {
  const step = kase.steps[k];
  if (!FIXED_PUBLISHER.has(step.method) || step.page === false) return null;
  if (!promptsOf(step).some((prompt) => prompt.kind === 'swarm.feed')) return null;
  if (!stepLooksUp(step)) return null;
  const missing = !storedFeed(kase, step);
  if (!missing && publisherWanted(kase, step, mainWallet)?.unavailable !== true) return null;
  const answer = expectedAnswer(step);
  return 'error' in answer ? { answer: { error: answer.error } } : null;
}

function compareCase(kase, record) {
  const problems = [];
  const deviation = deviationOf(kase);
  const fix = timeFixer(kase, record);
  const how = deviation ? deviationWant(kase) : 'reference';
  const last = kase.steps.length - 1;
  // The core's answer in the deviation's place, for its stores.
  let deviated = null;
  // The steps the core's params check refuses first (`refusedByCheck`).
  let refusedSteps = 0;
  // A refusal of the core's own before any node call, which writes no row.
  let beforeAnyNode = false;
  const asks = closesPrompts(kase) ? MAIN_ASKS[kase.id] : null;
  if (asks && kase.steps.length !== 1) problems.push(`main's prompt in place of the rule (${kase.id}) of ${kase.steps.length} steps`);
  kase.steps.forEach((step, k) => {
    const ran = record.steps[k];
    if (ran.skipped) return;
    const got = 'error' in ran ? { error: ran.error } : { result: ran.result };
    problems.push(...requestProblems(k, ran.requests));
    const gotRequests = ran.requests.map((r) => wire(r));
    let wantRequests = coreWants(step.requests || []);
    let want = expectedAnswer(step);
    if (asks) {
      want = { error: asks.answer };
      if (asks.requests === 'none') wantRequests = [];
    }
    if (how === 'exact' && k === last) {
      want = 'error' in kase.core ? { error: kase.core.error } : { result: kase.core.result };
      deviated = want;
      if (kase.core.requests) {
        // The vector names the core's requests.
        wantRequests = kase.core.requests.map((r) => wire(r));
      } else if (kase.core_before === 'any node call' || deviation === 'subscribe-proxy') {
        // Refused before any node call: F-4's bound before the upload; the
        // route test before the subscribe's probe (subscription-registry.js
        // `checkRoute`).
        wantRequests = [];
      } else if ('error' in kase.core && wantRequests.length === 0) {
        // Refused before any node call: every request the reference made is
        // one the core doesn't (`signed-soc-low-s`, `sign-in-expiry`).
        beforeAnyNode = true;
      } else if ('error' in kase.core) {
        // A refusal of the core's own, mid-way: the reference's requests
        // through the one the core refuses, exactly.
        const at = failingAt(kase, wantRequests);
        if (at === -1) problems.push(`step ${k}: no request the case scripts for the core's refusal ${show(kase.core.error)}`);
        else wantRequests = wantRequests.slice(0, at + 1);
      }
    }
    // The core's params check refuses it before any prompt or hand-off:
    // no node request either, and main's answer is the check's.
    const checked = !asks && (how === 'reference' || how === 'exact') ? refusedByCheck(kase, k) : null;
    // The core's description refuses it before its prompt: no prompt of
    // its own, nothing written or sent.
    const described = !asks && !checked && how === 'reference' ? refusedByDescription(kase, k, record.mainWallet) : null;
    const refusedFirst = checked !== null || described !== null;
    if (checked) {
      wantRequests = [];
      want = checked.answer;
      if (how === 'exact' && k === last) deviated = want;
      refusedSteps += 1;
    } else if (described) {
      wantRequests = [];
      want = described.answer;
      refusedSteps += 1;
    }
    let cancelledHere = false;
    if (how === 'cancelled' && k === last) {
      cancelledHere = true;
      // The page gave up as a request reached the node: the core answers
      // cancelled, and asks nothing more. That request's own reply, which
      // comes after, is nobody's.
      const rules = (kase.node.rules || []).filter((rule) => rule.reply?.abortPage);
      const hit = (r) => rules.some(({ match }) => ruleTakes(match, r));
      const upTo = wantRequests
        .slice(0, wantRequests.findIndex(hit) + 1)
        .map((r, i, all) => (i === all.length - 1 ? { ...r, status: null } : r));
      const seen = gotRequests.map((r, i) => (i === gotRequests.length - 1 ? { ...r, status: null } : r));
      if (!upTo.length || !sameRequests(seen, upTo, { window: record.window, walks: ran.walks })) {
        problems.push(`step ${k}: requests until the page gave up: ${show(gotRequests)} against ${show(upTo)}`);
      }
      if (!isDeepStrictEqual(got, { error: CANCELLED })) {
        problems.push(`step ${k}: cancelled at the page's timer, yet answered ${show(got)} against ${show({ error: CANCELLED })}`);
      }
      deviated = got;
      // Its requests and answer are held above; its prompts and the
      // requests main sent the core are held as any step's, below.
    } else if (how === 'transport' && k === last) {
      // One text per failure class (the vector's `core` names it, e.g.
      // "(error)"): the reference's code and data, the core's exact text
      // for that class (fc-swarm-provider machine/node.rs); and the
      // reference's requests, which end at the failure.
      const text = TRANSPORT_TEXTS[/\(([a-z]+)\)\s*$/.exec(String(kase.core ?? ''))?.[1]];
      const same =
        'error' in got && got.error.code === want.error?.code && text !== undefined && got.error.message === text;
      if (!same || !isDeepStrictEqual(got.error.data, want.error?.data)) {
        problems.push(`step ${k}: a transport failure answered ${show(got)} against code ${want.error?.code} and ${show(text)}`);
      }
      deviated = got;
    } else if (!sameAnswer(fix(signInFixed(got, want, record.window), want), want)) {
      problems.push(`step ${k} answer: ${show(got)} against ${show(want)}`);
    }
    const same = cancelledHere || sameRequests(gotRequests, wantRequests, { window: record.window, walks: ran.walks });
    if (!same) problems.push(`step ${k} requests: ${show(gotRequests)} against ${show(wantRequests)}`);
    if (deviation === 'stamps-one-read') {
      const reads = gotRequests.filter((r) => r.method === 'GET' && r.path === '/stamps').length;
      if (reads > 1) problems.push(`step ${k}: ${reads} GET /stamps, against one`);
    }
    // Every swarm.request main sent for the step, each its method and
    // approval, in order: nothing early-refused sent besides.
    const sent = (ran.sent || []).map(({ method, approval }) => ({ method, approval: approval ?? null }));
    const wantSent = refusedFirst ? [] : sentWanted(step, asks);
    if (!isDeepStrictEqual(sent, wantSent)) problems.push(`step ${k} sent: ${show(sent)} against ${show(wantSent)}`);
    if (!model() && ran.prompts.some((p) => p.kind === 'swarm.feed')) {
      problems.push(`step ${k}: keys.json wasn't found, so the feed prompt's identities can't be modelled`);
    }
    if (asks) {
      // Main's prompts, each closed: their kinds, a fixed feed's publisher
      // checked, and each whole view held to the one the case alone models
      // (`viewWanted`), which the reference never recorded.
      const kinds = ran.prompts.map((p) => {
        const shown = gotPrompt(p, { kase, step, k, problems, mainWallet: record.mainWallet });
        if (shown.kind === 'swarm.feed') {
          const wanted = viewWanted(kase, step, record.mainWallet);
          if (!isDeepStrictEqual(shown.view, wanted)) problems.push(`step ${k}: the ${shown.kind} prompt showed ${show(shown.view)} against ${show(wanted)}`);
        }
        return p.answer?.closed === CLOSED_BY_THE_USER ? p.kind : { unclosed: p.kind };
      });
      if (!isDeepStrictEqual(kinds, asks.prompts)) problems.push(`step ${k} prompts: ${show(kinds)} against ${show(asks.prompts)}`);
      return;
    }
    // A write the description refuses keeps the prompts before it: the
    // manifest's sheet, the vault's unlock.
    const shownFirst = described ? promptsOf(step).filter((p) => p.kind !== 'swarm.feed') : [];
    const wantPrompts = checked ? [] : (described ? shownFirst : promptsOf(step)).map((p) => wantedPrompt(p, step));
    const gotPrompts = ran.prompts.map((p, i) => {
      walletRowsHeld(p, { kase, step, k, problems, mainWallet: record.mainWallet });
      return walletLabels(gotPrompt(p, { kase, step, k, problems, mainWallet: record.mainWallet }), wantPrompts[i], record.mainWallet);
    });
    if (!isDeepStrictEqual(gotPrompts, wantPrompts)) {
      problems.push(`step ${k} prompts: ${show(ran.prompts)} against ${show(wantPrompts)}`);
    }
  });
  const wantSockets = how === 'exact' && kase.core.websockets ? kase.core.websockets : kase.websockets || [];
  if (!isDeepStrictEqual(record.websockets, wantSockets)) {
    problems.push(`websockets: ${show(record.websockets)} against ${show(wantSockets)}`);
  }
  // The stores: the reference's, or what the deviation leaves.
  if (how !== 'reference') {
    if (kase.steps.length !== 1) problems.push(`a deviation (${how}) of ${kase.steps.length} steps: its rows can't be told apart`);
    if (!deviated) problems.push(`no answer in the deviation's place (${how})`);
  }
  let wantAfter = afterWanted(kase, deviated, beforeAnyNode);
  if (refusedSteps > 0) {
    // Nothing ran: the stores as the case began, no identity touched and no
    // history row. Every such case is one step.
    if (kase.steps.length !== 1) problems.push(`a step refused before its prompt in a case of ${kase.steps.length} steps: its rows can't be told apart`);
    wantAfter = { feeds: kase.feeds ?? null, history: [] };
  }
  if (fixedText(record.after.feeds, wantAfter.feeds, fix) !== wantAfter.feeds) {
    problems.push(`feeds after: ${show(record.after.feeds)} against ${show(wantAfter.feeds)}`);
  }
  const rows = byId(record.after.history);
  const wantRows = byId(wantAfter.history);
  if (!isDeepStrictEqual(fix(rows.map(sqliteName), wantRows), wantRows)) {
    problems.push(`history after: ${show(record.after.history)} against ${show(wantAfter.history)}`);
  }
  if (record.exits?.length) problems.push(`the core exited: ${show(record.exits)}`);
  const deviations = deviation ? [deviation, ...(kase.also || [])] : [];
  return { problems, deviations };
}

/**
 * The vectors' cases the core's backend can't be played on as they were
 * recorded, each with why. The suite counts them left out.
 */
const LEFT_OUT_ON_CORE = Object.freeze({
  'read-chunk-request-budget-window':
    "a step at a later clock (the read budget's next window): the core keeps its own clock, which nothing here moves",
  'send-pss-targets-megabyte':
    "1 MiB of targets: past every request's 1 MiB bound (shared/page-request-bounds.js), which page-requests answers before the backend",
  'capabilities-grants-unavailable':
    "main's grant mirror not loaded: the reference read the grants through it; the core's backend reads its own",
  'sign-in-expiry':
    'an expiry the case\'s clock (2026-01-01) has ahead and the core\'s own clock has past: the core refuses it as past',
  'sign-in-expiry-offset-fraction':
    'an expiry the case\'s clock (2026-01-01) has ahead and the core\'s own clock has past: the core refuses it as past',
  'publish-soc-accounts-unreadable':
    "accounts that can't be read: the core reads them from its vault-meta.json, which it also needs to unlock, so an unreadable one fails the case's own set-up (freedom-core's swarm_writes leaves it out too)",
});

/**
 * Whether a case reads Gnosis (#1416's add: the batch, its balance and the
 * price, the reference's `chain` events): the core's chain thread reads its
 * configured sources, and whether a read is verified is theirs, neither of
 * which this suite scripts. fc-swarm-provider's `storage_vectors` plays
 * these cases against the reference's reads, at the machine.
 */
const readsChain = (kase) => kase.steps.some((step) => (step.events || []).some((event) => event.chain));

/** The run's counts, printed after the suite. */
function summary(seen, outside) {
  const lines = [`[swarm contract] core: ${seen.played} cases played`];
  lines.push(`  left out (executeSwarmMethod with no page, not window.swarm through the dispatcher): ${outside.length}`);
  for (const [id, why] of Object.entries(LEFT_OUT_ON_CORE)) lines.push(`  left out on core: ${id} (${why})`);
  if (seen.chain) lines.push(`  left out on core, reading Gnosis through the core's chain thread: ${seen.chain}`);
  for (const id of Object.keys(KNOWN_CORE_VECTOR_DIFFERENCES)) {
    lines.push(`  known core-vectors difference, held to the reference: ${id}`);
  }
  for (const [id, { why }] of Object.entries(MAIN_ASKS)) lines.push(`  main asks in place of the rule: ${id} (${why})`);
  for (const [id, count] of [...seen.deviations].sort()) lines.push(`  deviation ${id}: ${count}`);
  return lines.join('\n');
}

module.exports = {
  CLOSED_BY_THE_USER,
  MAIN_HEADERS,
  afterWanted,
  publisherWanted,
  viewWanted,
  FIXED_PUBLISHER,
  KNOWN_CORE_VECTOR_DIFFERENCES,
  LEFT_OUT_ON_CORE,
  MAIN_ASKS,
  OWNER_FIRST,
  PARAMS_CHECKED,
  SIGNATURE_REFUSED,
  refusedByCheck,
  refusedByDescription,
  closesPrompts,
  compareCase,
  coreWants,
  deviationOf,
  expectedAnswer,
  interleaves,
  readsChain,
  requestProblems,
  sameAnswer,
  sameRequests,
  signInFixed,
  summary,
  timeFixer,
  wire,
};
