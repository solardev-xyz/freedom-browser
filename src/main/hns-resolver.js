/**
 * Handshake names that point to IPFS (#1478), behind the Beta switch in
 * Settings → Advanced: `hns://name`, typed in the address bar, is looked up at
 * the one DNS-over-HTTPS resolver the user entered.
 *
 * There is no default resolver and no fallback. The usual DNS doesn't know
 * these names, and asking it would tell someone else which one was typed.
 *
 * The caller gets the resolver's host and the content ID to show before
 * anything opens (`hns-attested.html`); this module opens nothing. It is kept
 * apart from ens-resolver.js, because a Handshake name must never be tried as
 * an Ethereum name, or the other way round.
 */

const { ipcMain } = require('electron');
const IPC = require('../shared/ipc-channels');
const {
  HnsLookupError,
  MAX_REPLY_BYTES,
  REASON,
  encodeQuery,
  isHnsName,
  linkOwners,
  parseReply,
  selectCid,
} = require('./hns-dnslink');
const {
  isLoopbackHostname,
  isOnionHostname,
  netGatewayFetch,
} = require('./ipfs/gateway-transport');
const { isInternalHostname } = require('./networks/network-registry');
const { classifyWebContents } = require('./private/private-windows');

const LOOKUP_TIMEOUT_MS = 10_000;
const MAX_ADDRESS_LENGTH = 512;

/**
 * The resolver address as it is stored and used, or null. The rule is the one
 * for RPC endpoints (`validateRpcUrl`): https:// to a public host, or a
 * resolver on this computer. It also needs a path, and has no query of its own.
 */
function normalizeHnsResolver(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_ADDRESS_LENGTH || /[^\x21-\x7e]|[\\{}?#@]/.test(text)) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null;
  if (!loopback && isInternalHostname(url.hostname)) return null;
  if (isOnionHostname(url.hostname) || url.pathname === '/') return null;
  return url.href;
}

async function readReply(response) {
  if ([401, 403, 429].includes(response.status)) throw new HnsLookupError(REASON.REFUSED);
  if (response.status !== 200) throw new HnsLookupError(REASON.UNAVAILABLE);
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const age = response.headers.get('age') || '0';
  if (type !== 'application/dns-message' || !/^\d{1,9}$/.test(age) || !response.body) {
    throw new HnsLookupError(REASON.INVALID);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_REPLY_BYTES) throw new HnsLookupError(REASON.INVALID);
    chunks.push(Buffer.from(chunk));
  }
  return { wire: Buffer.concat(chunks), ageSeconds: Number(age) };
}

/**
 * @param {string} name - one lowercase Handshake name, without `hns://`
 * @param {string} resolver - an address `normalizeHnsResolver` returned
 * @returns {Promise<{ cid: string, lifetimeSeconds: number }>}
 */
async function lookUpHnsContent(name, resolver, { fetchImpl = netGatewayFetch } = {}) {
  // One deadline for both questions, and the first failure ends the other.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  const ask = async (owner) => {
    const url = new URL(resolver);
    url.searchParams.set('dns', encodeQuery(owner).toString('base64url'));
    const response = await fetchImpl(url.href, {
      headers: { Accept: 'application/dns-message' },
      redirect: 'error',
      signal: controller.signal,
    });
    const { wire, ageSeconds } = await readReply(response);
    return parseReply(owner, wire, ageSeconds);
  };
  try {
    const replies = await Promise.all(linkOwners(name).map(ask));
    return {
      cid: selectCid(replies.flatMap((reply) => reply.links)),
      lifetimeSeconds: Math.min(...replies.map((reply) => reply.lifetimeSeconds)),
    };
  } catch (err) {
    // A refused redirect, a dropped connection or the deadline.
    throw err instanceof HnsLookupError ? err : new HnsLookupError(REASON.UNAVAILABLE);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/**
 * The settings reader is passed in rather than required, so settings-store can
 * use `normalizeHnsResolver` without a cycle (secure-dns.js does the same).
 */
function registerHnsIpc({ loadSettings, lookUp = lookUpHnsContent }) {
  ipcMain.handle(IPC.HNS_RESOLVE, async (event, payload) => {
    const name = payload?.name;
    const refuse = (reason) => ({ type: 'error', reason });
    // The renderer checks these too. A lookup leaves the computer, so main
    // decides for itself, and a window it can't place counts as private.
    if (classifyWebContents(event?.sender) !== 'public') return refuse('private');
    const settings = loadSettings();
    if (settings.enableHandshake !== true) return refuse('off');
    if (!isHnsName(name)) return refuse(REASON.INVALID);
    const resolver = normalizeHnsResolver(settings.handshakeResolver);
    if (!resolver) return refuse('no-resolver');
    try {
      const { cid, lifetimeSeconds } = await lookUp(name, resolver);
      return { type: 'ok', cid, resolver: new URL(resolver).host, lifetimeSeconds };
    } catch (err) {
      // Not logged: the name is private, and the reason goes to the user.
      return refuse(err instanceof HnsLookupError ? err.reason : REASON.UNAVAILABLE);
    }
  });
}

module.exports = {
  lookUpHnsContent,
  normalizeHnsResolver,
  registerHnsIpc,
};
