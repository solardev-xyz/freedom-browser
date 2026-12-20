// A fake Ledger behind main's relay, for the specs that drive a Ledger
// (freedom-core design 0016, LDG-3: the core drives every Ledger). The
// identity core is the real freedom-cored: it builds every APDU
// and sends each to main as `shell.ledger_apdu`; main's relay
// (src/main/core/ledger-relay.js) admits it by its grammar and carries it to
// the device it opens per operation. Here that device is this fake, put in
// the relay's place for node-hid's (`openDevice`) inside the running app.
//
// It holds `key`: the address check (E0 02) is answered with its public key
// and address, the app check (B0 01) with the Ethereum app, and every piece
// with 9000, but the one the user confirms (the APDU whose `deadline_ms` is
// 5 minutes): that one waits for a user who never answers, until main lets
// go of the device (`detach()`, or the exchange's signal), when it fails as
// hid-device.js's does. With `{ signs: true }` a transaction's last piece
// (E0 04) is answered instead as the Ethereum app answers it once the user
// approves: `v ‖ r ‖ s` over the keccak of the transaction its pieces carried
// (after the path in the first), signed with `key`, `v` the parity for a
// typed transaction and the chain's byte (`chainId·2 + 35 + parity`, mod
// 256) for a legacy one; or `6985` (rejected on the device) while
// `globalThis.__ledgerHid.refuse` is set. `ledgerHidEvents()` reads what it
// saw: each open, each exchange (its first four bytes and deadline), the
// held APDU, each signature or refusal, and each detach, whether an
// exchange was in flight. No APDU's bytes beyond the header are kept.

const path = require('path');

const repoRoot = path.resolve(__dirname, '..');

/** Puts the fake in the relay's place; `key` is the account's test key. */
function fakeLedgerHid(electronApp, key, { signs = false } = {}) {
  return electronApp.evaluate(
    (_electron, args) => {
      const req = process.mainModule
        .require('module')
        .createRequire(`${args.root}/src/main/core/core-process.js`);
      const { Wallet, Transaction, keccak256 } = req('ethers');
      const relay = req('./core-process').getLedgerRelay();
      if (!relay) throw new Error('No Ledger relay: the identity core is not running');
      const wallet = new Wallet(args.key);
      const publicKey = Buffer.from(wallet.signingKey.publicKey.slice(2), 'hex');
      const text = Buffer.from(wallet.address.slice(2), 'ascii');
      const OK = Buffer.from('9000', 'hex');
      const ADDRESS = Buffer.concat([Buffer.from([publicKey.length]), publicKey, Buffer.from([text.length]), text, OK]);
      // The Ethereum app 1.13.0.
      const APP = Buffer.from('0108457468657265756d06312e31332e309000', 'hex');
      const seen = { events: [], refuse: false };
      globalThis.__ledgerHid = seen;
      // A transaction's signature over the bytes its pieces carried, as the
      // Ethereum app answers it (the module's comment).
      const signed = (txBytes) => {
        const hex = '0x' + txBytes.toString('hex');
        const { yParity, r, s } = wallet.signingKey.sign(keccak256(hex));
        const typed = txBytes[0] < 0x80;
        const v = typed ? yParity : Number((Transaction.from(hex).chainId * 2n + 35n + BigInt(yParity)) % 256n);
        return Buffer.concat([Buffer.from([v]), Buffer.from(r.slice(2), 'hex'), Buffer.from(s.slice(2), 'hex'), OK]);
      };
      let opened = 0;
      relay.openDevice = () => {
        const number = ++opened;
        let pending = null;
        let detached = false;
        // The transaction this operation's E0 04 pieces carry so far.
        const pieces = [];
        seen.events.push({ type: 'open', device: number });
        const device = {
          exchange(apdu, ms, signal) {
            return new Promise((resolve, reject) => {
              const head = Buffer.from(apdu).subarray(0, 4).toString('hex');
              seen.events.push({ type: 'exchange', device: number, head, ms });
              const fail = () => {
                const err = new Error('Ledger HID: disconnected (closed by main)');
                err.name = 'HidDeviceError';
                err.failure = 'disconnected';
                err.detached = true;
                reject(err);
              };
              if (detached) {
                fail();
                return;
              }
              const mine = { fail };
              pending = mine;
              signal?.addEventListener('abort', () => device.detach(), { once: true });
              const answer = (bytes) =>
                setImmediate(() => {
                  if (pending !== mine) return;
                  pending = null;
                  resolve(bytes);
                });
              const bytes = Buffer.from(apdu);
              if (head.startsWith('e004')) {
                // The first piece carries the path first: its length, then 4 bytes a step.
                const data = bytes.subarray(5);
                pieces.push(bytes[2] === 0x00 ? data.subarray(1 + 4 * data[0]) : data);
              }
              if (head.startsWith('e002')) answer(ADDRESS);
              else if (head.startsWith('b001')) answer(APP);
              else if (ms === 300_000 && args.signs && head.startsWith('e004')) {
                if (seen.refuse) {
                  seen.events.push({ type: 'refused', device: number });
                  answer(Buffer.from('6985', 'hex'));
                } else {
                  seen.events.push({ type: 'signed', device: number });
                  answer(signed(Buffer.concat(pieces)));
                }
              } else if (ms === 300_000) {
                seen.events.push({ type: 'held', device: number });
                // The user approving on the device, when a test says so
                // (`ledgerHidApprove`).
                seen.approve = () => {
                  seen.approve = null;
                  seen.reject = null;
                  seen.events.push({ type: 'signed', device: number });
                  answer(signed(Buffer.concat(pieces)));
                };
                // The user rejecting it on the device (`ledgerHidReject`).
                seen.reject = () => {
                  seen.approve = null;
                  seen.reject = null;
                  seen.events.push({ type: 'refused', device: number });
                  answer(Buffer.from('6985', 'hex'));
                };
              } else answer(OK);
            });
          },
          detach() {
            if (detached) return;
            detached = true;
            seen.events.push({ type: 'detach', device: number, inFlight: pending !== null });
            const held = pending;
            pending = null;
            held?.fail();
          },
        };
        return device;
      };
    },
    { root: repoRoot, key, signs }
  );
}

/** What the fake saw, in order. */
const ledgerHidEvents = (electronApp) => electronApp.evaluate(() => globalThis.__ledgerHid?.events.slice() ?? []);

/** How many times the device has waited for the user. */
const ledgerHidHeld = async (electronApp) => (await ledgerHidEvents(electronApp)).filter((e) => e.type === 'held').length;

/** How many transactions the device has signed (`{ signs: true }`). */
const ledgerHidSigned = async (electronApp) =>
  (await ledgerHidEvents(electronApp)).filter((e) => e.type === 'signed').length;

/** While on, the device rejects the transaction it would sign (`6985`). */
const ledgerHidRefuses = (electronApp, refuse) =>
  electronApp.evaluate((_electron, on) => {
    globalThis.__ledgerHid.refuse = on;
  }, refuse);

/** The user approves the transaction the device holds now. */
const ledgerHidApprove = (electronApp) =>
  electronApp.evaluate(() => {
    if (typeof globalThis.__ledgerHid?.approve !== 'function') throw new Error('The Ledger holds nothing to approve');
    globalThis.__ledgerHid.approve();
  });

/** The user rejects the transaction the device holds now. */
const ledgerHidReject = (electronApp) =>
  electronApp.evaluate(() => {
    if (typeof globalThis.__ledgerHid?.reject !== 'function') throw new Error('The Ledger holds nothing to reject');
    globalThis.__ledgerHid.reject();
  });

module.exports = { fakeLedgerHid, ledgerHidEvents, ledgerHidHeld, ledgerHidSigned, ledgerHidRefuses, ledgerHidApprove, ledgerHidReject };
