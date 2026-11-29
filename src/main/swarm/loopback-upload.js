'use strict';

/**
 * A streamed upload to a loopback node (the core's `swarm.body`, piped by
 * swarm-shell.js through `antBackend().request`; freedom-core design 0015,
 * The transport), on Node's own `http` client, as the deleted
 * page-upload.js sent a page's uploads.
 *
 * Not on Node's `fetch`: undici (7.x, Electron's own Node's) clones a
 * request whose redirect mode isn't `error`, and the clone tees its body,
 * whose other branch, never read, keeps every chunk until the dial ends: a
 * whole second copy of the upload in main, past the page request's charge
 * (page-budgets.js). Under `redirect: 'error'` it doesn't clone, but a 3xx
 * then fails the dial, where 0015 wants the node's answer: its status
 * reaches the core, which gives the reference's text for it
 * (`session-transport`: "the node's transport, which follows no redirect").
 *
 * `uploadOnLoopback(url, init)` resolves the node's answer as a `Response`
 * once its head is in, whatever its status, a 3xx among them, followed
 * never. As undici's half duplex:
 * - The body goes chunked (no `content-length`), each chunk of the stream
 *   written as it comes, uncopied, and the next pulled only once the socket
 *   has taken it (`drain`): main holds the one chunk being written.
 * - The request carries `init.headers`, in their order, and the
 *   transport's own (`host`, `connection`, `transfer-encoding`); a value's
 *   characters go one byte each, as undici sends them.
 * - A body sent with a `content-encoding` is decoded as undici decodes it
 *   (gzip, deflate, br), so its decoded bytes are what the caller bounds.
 * - `init.signal` ends the dial while its head is awaited: the request is
 *   destroyed, the body cancelled, and the promise rejects with the
 *   signal's reason. Once the head is in, the signal isn't watched: the
 *   answer's body is what ends the dial.
 * - The upload ends with the dial: at its abort, its failure, or its
 *   answer's end, cancel or failure. A body not yet sent whole is then
 *   cancelled, never drained, and the request destroyed.
 * - A dial that fails before its head rejects as undici's does, `fetch
 *   failed` with the failure as its `cause` (a node that hangs up with no
 *   answer: undici's `UND_ERR_SOCKET`, "other side closed").
 */

const http = require('http');
const https = require('https');
const { Transform } = require('stream');
const zlib = require('zlib');

// Statuses whose response has no body (Fetch's null body status).
const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

function abortError() {
  return new DOMException('This operation was aborted', 'AbortError');
}

function fetchFailed(cause) {
  return new TypeError('fetch failed', { cause });
}

/** undici's error for a node that hung up before its answer. */
function otherSideClosed() {
  const err = new Error('other side closed');
  err.name = 'SocketError';
  err.code = 'UND_ERR_SOCKET';
  return err;
}

/**
 * Node's own reports of a node that closed the connection, no syscall
 * failing ("socket hang up" before an answer, "aborted" in one), as undici
 * names it; anything else (a refused connection, a reset) as it came.
 */
function closedAs(err) {
  if (
    err?.code === 'ECONNRESET' &&
    !err.syscall &&
    (err.message === 'socket hang up' || err.message === 'aborted')
  ) {
    return otherSideClosed();
  }
  return err;
}

/** An answer's body that failed in the transport, as undici's fetch fails one. */
function terminated(cause) {
  return new TypeError('terminated', { cause });
}

/** undici's inflate: zlib's wrapper when the first byte says so, raw otherwise. */
function inflater() {
  const options = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
  let inner = null;
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (!inner) {
        if (chunk.length === 0) {
          callback();
          return;
        }
        inner =
          (chunk[0] & 0x0f) === 0x08 ? zlib.createInflate(options) : zlib.createInflateRaw(options);
        inner.on('data', (data) => this.push(data));
        inner.on('error', (err) => this.destroy(err));
      }
      inner.write(chunk, callback);
    },
    flush(callback) {
      if (!inner) {
        callback();
        return;
      }
      inner.once('end', () => callback());
      inner.end();
    },
  });
}

/**
 * The decoders for `content-encoding`, last coding first, as undici's
 * fetch picks them; none when a coding is one it doesn't decode.
 */
function decoders(contentEncoding) {
  if (!contentEncoding) return [];
  const out = [];
  const codings = contentEncoding
    .toLowerCase()
    .split(',')
    .map((coding) => coding.trim());
  for (let i = codings.length - 1; i >= 0; i -= 1) {
    const coding = codings[i];
    if (coding === 'gzip' || coding === 'x-gzip') {
      out.push(
        zlib.createGunzip({
          flush: zlib.constants.Z_SYNC_FLUSH,
          finishFlush: zlib.constants.Z_SYNC_FLUSH,
        })
      );
    } else if (coding === 'deflate') {
      out.push(inflater());
    } else if (coding === 'br') {
      out.push(
        zlib.createBrotliDecompress({
          flush: zlib.constants.BROTLI_OPERATION_FLUSH,
          finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
        })
      );
    } else {
      return [];
    }
  }
  return out;
}

/**
 * The request's headers for Node's client, in their order: `[name, value]`
 * pairs as given (swarm-shell.js's, the row's order, as undici sends a
 * Headers' own), a Headers or a record as they iterate. Each value is
 * checked and normalized as a Headers does it (a character past U+00FF
 * fails); a name given twice goes once, its values joined as a Headers
 * joins them.
 */
function requestHeaders(headers) {
  const checked = new Headers(headers);
  const pairs = Array.isArray(headers) ? headers : [...checked];
  const out = {};
  const seen = new Set();
  for (const [name] of pairs) {
    const key = String(name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out[name] = checked.get(key);
  }
  return out;
}

/** The answer's headers, each line as the node sent it. */
function headersOf(rawHeaders) {
  const headers = new Headers();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2)
    headers.append(rawHeaders[i], rawHeaders[i + 1]);
  return headers;
}

/**
 * @param {string} url - the node's URL for the call
 * @param {object} init
 * @param {string} init.method
 * @param {HeadersInit} [init.headers] - `[name, value]` pairs go in their
 *   order
 * @param {ReadableStream<Uint8Array>} init.body
 * @param {AbortSignal} init.signal
 * @returns {Promise<Response>}
 */
function uploadOnLoopback(url, { method, headers, body, signal }) {
  const reader = body.getReader();
  // The body is over: sent whole, failed, or cancelled.
  let over = false;
  const cancelBody = (reason) => {
    if (over) return;
    over = true;
    reader.cancel(reason ?? abortError()).catch(() => {});
  };
  return new Promise((resolve, reject) => {
    let headed = false;
    let settled = false;
    // The answer's body, once there is one: failed with the dial.
    let answer = null;
    let incoming = null;
    let request = null;
    // Ends the dial with `err`: the request goes, the body is cancelled,
    // and whoever waits (the promise, or the answer's reader) gets `err`.
    const fail = (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      cancelBody(err);
      request?.destroy();
      if (!headed) reject(err);
      else answer?.fail(err);
    };
    // The answer is over (its end, cancel or failure): a body not sent
    // whole is cancelled, and its unfinished request goes.
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      if (!over) {
        cancelBody(reason);
        request.destroy();
      }
    };
    const onAbort = () => fail(signal.reason ?? abortError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    try {
      request = client.request(target, { method, headers: requestHeaders(headers) });
    } catch (err) {
      fail(fetchFailed(err));
      return;
    }
    // Before the answer, a failure fails the dial; after it, one that
    // leaves the answer whole (a node that took no more of the body and
    // closed) only ends the upload.
    request.on('error', (err) => {
      if (!headed) fail(fetchFailed(closedAs(err)));
      else if (incoming?.complete) cancelBody(err);
      else fail(terminated(closedAs(err)));
    });
    request.on('response', (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      headed = true;
      incoming = res;
      signal.removeEventListener('abort', onAbort);
      const status = res.statusCode;
      const nullBody = NULL_BODY_STATUS.has(status);
      let response;
      try {
        const init = {
          status,
          statusText: res.statusMessage || '',
          headers: headersOf(res.rawHeaders),
        };
        if (nullBody) {
          response = new Response(null, init);
        } else {
          answer = answerBody(res, { onOver: finish, onFail: fail });
          response = new Response(answer.stream, init);
        }
      } catch (err) {
        headed = false;
        fail(fetchFailed(err));
        return;
      }
      if (nullBody) {
        res.on('error', () => {});
        res.on('end', () => finish());
        res.on('close', () => finish());
        res.resume();
      }
      resolve(response);
    });

    // The body, one chunk at a time as the socket takes it.
    (async () => {
      for (;;) {
        let next;
        try {
          next = await reader.read();
        } catch (err) {
          over = true;
          fail(headed ? err : fetchFailed(err));
          return;
        }
        if (settled || request.destroyed) {
          cancelBody();
          return;
        }
        if (next.done) {
          over = true;
          request.end();
          return;
        }
        const chunk = next.value;
        if (!(chunk instanceof Uint8Array)) {
          const err = new TypeError('Received non-Uint8Array chunk');
          fail(headed ? err : fetchFailed(err));
          return;
        }
        // An empty write would end the chunked body early.
        if (chunk.byteLength === 0) continue;
        if (!request.write(chunk)) {
          await new Promise((drained) => {
            const done = () => {
              request.off('drain', done);
              request.off('close', done);
              drained();
            };
            request.on('drain', done);
            request.on('close', done);
          });
        }
      }
    })();
  });
}

/**
 * The answer's body as a web stream, pulled from `res` only when read and
 * decoded as its `content-encoding` says. `onOver(reason)` runs once it is
 * over: its end, its consumer's cancel, or its failure, at once whether
 * read or not (then `onFail(err)` too). `fail(err)` errors it.
 */
function answerBody(res, { onOver, onFail }) {
  const coders = decoders(res.headers['content-encoding']);
  let source = res;
  for (const coder of coders) {
    source.on('error', (err) => coder.destroy(err));
    source = source.pipe(coder);
  }
  let controller = null;
  let done = false;
  const fail = (err) => {
    if (done) return;
    done = true;
    try {
      controller.error(err);
    } catch {
      // Already closed or failed.
    }
    res.destroy();
    for (const coder of coders) coder.destroy();
  };
  const failed = (err) => {
    if (done) return;
    fail(err);
    onFail(err);
  };
  source.on('error', (err) => failed(terminated(closedAs(err))));
  res.on('close', () => {
    if (!res.complete) failed(terminated(otherSideClosed()));
  });
  source.on('end', () => {
    if (done) return;
    done = true;
    controller.close();
    onOver();
  });
  source.on('data', (chunk) => {
    if (done) return;
    controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if (controller.desiredSize <= 0) source.pause();
  });
  source.pause();
  const stream = new ReadableStream(
    {
      start(c) {
        controller = c;
      },
      pull() {
        source.resume();
      },
      cancel(reason) {
        if (done) return;
        done = true;
        res.destroy();
        for (const coder of coders) coder.destroy();
        onOver(reason);
      },
    },
    { highWaterMark: 0 }
  );
  return { stream, fail };
}

module.exports = { uploadOnLoopback };
