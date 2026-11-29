/**
 * A loopback relay in front of `bee dev` (test/helpers/bee-dev-node.js) for
 * the agent's publication e2e (the SWM-6 to SWM-9 plan's row 8.5): it
 * passes every request through to bee dev untouched, except the few that
 * Bee v2.8.0's dev mode refuses or has no route for, which it stands in
 * for. Each stand-in is named in `requests[].standIn`:
 *
 * - `batches`: `GET /batches/<id>`. Bee 2.8.0 has no such route (only the
 *   list, `GET /batches`), so it is answered with bee dev's own entry for
 *   the batch from that list, the fields swarm-node-reads.js's
 *   `getGlobalBatch` reads; 404 when bee dev doesn't list it.
 * - `chainstate`: `GET /chainstate`. Dev mode's mock chain stays at block
 *   0, so bee dev's own reply is answered with `block` and `chainTip` moved
 *   forward `stride` blocks on every read, from 1 past bee dev's block.
 * - `tags`: `GET /tags/<uid>`. Dev mode never syncs, so a tag's `seen` and
 *   `synced` stay 0; once bee dev has taken the upload (it names the
 *   tag's `address`), its reply is answered with `synced` brought up to
 *   `split`.
 * - `deferred`: `Swarm-Deferred-Upload: false`. Dev mode refuses a direct
 *   upload (400), so the header is forwarded as `true`.
 * - `soc` and `soc-read`: dev mode refuses every `POST /soc` (501), and
 *   takes a single-owner chunk sent to `POST /chunks` only as a content-
 *   addressed one (its SOC address, its feed and its feed manifest don't
 *   resolve). The relay keeps each SOC itself, checked as Bee checks it
 *   (core-sdk's `unmarshalSingleOwnerChunk`: the signer is the owner, the
 *   address is the identifier's under it; else 400), and answers for it
 *   the feed lookups the core makes: `GET /chunks/<soc address>` (the
 *   chunk) and `GET /feeds/<owner>/<topic>` (the latest kept update's
 *   payload and index, as Bee answers it). Anything it doesn't keep goes
 *   to bee dev.
 *
 * `requests` holds every request in order: `{ method, path, headers,
 * status, standIn }`. `socs` maps each kept SOC's address to its bytes.
 */

const http = require('http');
const coreSdk = require('@ethersphere/core-sdk');
const { updateAddress } = require('./swarm-agent-node');

const hex16 = (index) => index.toString(16).padStart(16, '0');

async function startBeeDevRelay(bee, { stride = 5 } = {}) {
  const requests = [];
  const socs = new Map();
  let reads = 0;

  const beeJson = async (path) => (await fetch(`${bee.origin}${path}`)).json();
  const send = (res, record, status, body, headers = {}) => {
    record.status = status;
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json',
      'content-length': bytes.length,
      ...headers,
    });
    res.end(bytes);
  };

  /** Answers `req` if a stand-in serves it (setting `record.status`). */
  async function standIn(req, url, record, res) {
    const [, first, second, third] = url.pathname.split('/');
    if (req.method === 'GET' && first === 'batches' && second) {
      record.standIn = 'batches';
      const { batches = [] } = await beeJson('/batches');
      const batch = batches.find((b) => b.batchID === second.toLowerCase());
      return batch ? send(res, record, 200, batch) : send(res, record, 404, { code: 404, message: 'Not Found' });
    }
    if (req.method === 'GET' && url.pathname === '/chainstate') {
      record.standIn = 'chainstate';
      const chain = await beeJson('/chainstate');
      const block = chain.block + 1 + stride * reads++;
      return send(res, record, 200, { ...chain, block, chainTip: block });
    }
    if (req.method === 'GET' && first === 'tags' && second) {
      const upstream = await fetch(`${bee.origin}${url.pathname}`);
      const tag = await upstream.json();
      if (!upstream.ok || !tag.address) return send(res, record, upstream.status, tag);
      record.standIn = 'tags';
      return send(res, record, 200, { ...tag, synced: tag.split });
    }
    if (req.method === 'POST' && first === 'soc') {
      record.standIn = 'soc';
      const body = await new Promise((resolve) => {
        const parts = [];
        req.on('data', (part) => parts.push(part));
        req.on('end', () => resolve(Buffer.concat(parts)));
      });
      const chunk = Buffer.concat([Buffer.from(third, 'hex'), Buffer.from(url.searchParams.get('sig') || '', 'hex'), body]);
      const address = coreSdk.makeSOCAddress(new coreSdk.Identifier(third), new coreSdk.EthAddress(second)).toHex();
      try {
        const soc = coreSdk.unmarshalSingleOwnerChunk(chunk, address);
        if (soc.owner.toHex() !== second.toLowerCase()) throw new Error('owner');
      } catch {
        return send(res, record, 400, { code: 400, message: 'invalid chunk' });
      }
      socs.set(address, chunk);
      return send(res, record, 201, { reference: address });
    }
    if (req.method === 'GET' && first === 'chunks' && socs.has(second)) {
      record.standIn = 'soc-read';
      return send(res, record, 200, socs.get(second));
    }
    if (req.method === 'GET' && first === 'feeds' && second && third) {
      const owner = second.toLowerCase();
      let index = -1;
      while (socs.has(updateAddress(owner, third, index + 1))) index += 1;
      if (index < 0) return null;
      record.standIn = 'soc-read';
      // After the identifier (32), the signature (65) and the span (8).
      return send(res, record, 200, socs.get(updateAddress(owner, third, index)).subarray(32 + 65 + 8), {
        'swarm-feed-index': hex16(index),
        'swarm-feed-index-next': hex16(index + 1),
      });
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://relay');
    const record = { method: req.method, path: url.pathname, headers: { ...req.headers }, status: null, standIn: null };
    requests.push(record);
    try {
      await standIn(req, url, record, res);
      if (record.status !== null) return;
    } catch (err) {
      return send(res, record, 502, { code: 502, message: `relay: ${err.message}` });
    }
    const headers = { ...req.headers };
    if (String(headers['swarm-deferred-upload']).toLowerCase() === 'false') {
      record.standIn = 'deferred';
      headers['swarm-deferred-upload'] = 'true';
    }
    const upstream = http.request(
      { host: '127.0.0.1', port: bee.port, method: req.method, path: req.url, headers },
      (answer) => {
        record.status = answer.statusCode;
        res.writeHead(answer.statusCode, answer.rawHeaders);
        answer.pipe(res);
      }
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const relay = { requests, socs, port: server.address().port };
  relay.url = `http://127.0.0.1:${relay.port}`;
  relay.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return relay;
}

module.exports = { startBeeDevRelay };
