'use strict';

/**
 * The Agent's typed way to buy, extend or top up Swarm storage
 * (`swarm_storage`).
 *
 * The generic `node_request` never sends an Ant write that spends from the
 * node's wallet (node-request-controller.js). A purchase the Agent wants runs
 * through Freedom's own storage setup instead (publish-setup-service.js): the
 * same quote, the same approval in the approvals panel of the window whose
 * chrome owns the conversation, showing main's record of what will be spent,
 * and the same per-component budget the chain bridge holds the node to
 * (node-spend-policy.js). The Agent's sheet decides nothing here; the user
 * does, in the panel.
 */

const { AutomationError, ERROR_CODES } = require('../automation/contract/errors');
const { requestWindowId } = require('../windows/request-window');
const { NOTHING_SENT, MAY_HAVE_GONE_OUT } = require('../swarm/spend-wording');

const DEFAULT_WAIT_MS = 300_000;
const DEFAULT_POLL_MS = 500;
const BUSY_PHASES = new Set(['quoting', 'approving', 'awaiting-funds', 'executing', 'confirming']);

function defaultSetupService() {
  return require('../swarm/publish-setup-service').getPublishSetupService();
}

function defaultChromeOf(windowId) {
  if (!Number.isInteger(windowId)) return null;
  try {
    const { BrowserWindow } = require('electron');
    const win = BrowserWindow.fromId(windowId);
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return null;
    return win.webContents;
  } catch {
    return null;
  }
}

/** The setup service's request for a `swarm_storage` input. */
function setupRequestFor(input) {
  if (input.action === 'buy') {
    return input.planId !== undefined
      ? { kind: 'buy', planId: input.planId }
      : { kind: 'buy', depth: input.depth, days: input.days };
  }
  if (input.action === 'extend') {
    return {
      kind: 'extend',
      batchId: input.batchId,
      days: input.days ?? 0,
      depth: input.depth ?? null,
    };
  }
  return { kind: 'deposit', amountPlur: input.amountPlur };
}

/**
 * What the Agent may know of an operation: no window, no panel internals.
 * `node` is the setup state's node: where to send xDAI is said only while
 * Freedom's own node runs (#1571), as Setup's pay step says it: not while
 * it stops, is stopped or starts, and never for another node.
 */
function ownNodeUp(node) {
  return node?.registryMode === 'bundled' && (node.status === 'running' || node.status === 'error');
}

// A cancellation, as main recorded it: its outcome, and a `message` (a
// cancellation is no error). Missing evidence is never "nothing sent".
function cancelled(op) {
  const outcome = op.outcome === 'nothing-sent' ? 'nothing-sent' : 'may-have-gone-out';
  return {
    operationId: op.id,
    kind: op.kind,
    phase: 'cancelled',
    state: 'cancelled',
    outcome,
    message: `The purchase was rejected or cancelled. ${outcome === 'nothing-sent' ? NOTHING_SENT : MAY_HAVE_GONE_OUT}`,
    transactions: transactionsOf(op),
  };
}

// The operation's own transactions as main composed them (each with its
// hash, account and verified state), never a list read for the account now
// (Codex round 27). Taken as they are.
function transactionsOf(op) {
  return Array.isArray(op?.transactions) ? op.transactions : [];
}

function summary(op, node = null) {
  if (!op) return { state: 'none' };
  const base = { operationId: op.id, kind: op.kind, phase: op.phase };
  // How it ended, one of three outcomes, and its words, as main composed
  // them from the operation's facts as it was read: taken as they are,
  // never written here (spend-wording.js).
  if (op.phase === 'done') return { ...base, state: 'done', outcome: 'done', result: op.result ?? null, transactions: transactionsOf(op) };
  if (op.phase === 'failed') {
    // Missing evidence is never "nothing sent".
    const outcome = op.outcome === 'nothing-sent' ? 'nothing-sent' : 'may-have-gone-out';
    // Stopped by open payments: those, each with its account (main's
    // `open`), as Setup lists them (Codex round 28).
    const blockedBy = op.blocked === true && Array.isArray(op.open) ? { blockedBy: op.open } : {};
    return { ...base, state: 'failed', outcome, error: op.error ?? (outcome === 'nothing-sent' ? NOTHING_SENT : MAY_HAVE_GONE_OUT), transactions: transactionsOf(op), ...blockedBy };
  }
  if (op.phase === 'cancelled') return cancelled(op);
  // Held: Freedom isn't asking for a payment (the node's wallet isn't the
  // profile's own yet, or the wallet must be unlocked): why, and nothing of
  // where or how much to send (#1571).
  const payable = op.phase === 'awaiting-funds' && op.payable === true && ownNodeUp(node);
  if (op.withheld || (op.phase === 'awaiting-funds' && !payable)) {
    return { ...base, state: 'held', withheld: op.withheld ?? null, notice: op.notice ?? 'Freedom is checking this price before it asks for any payment.' };
  }
  if (op.phase === 'awaiting-funds') {
    // The approved quote's own payer and shortfall, not the sidebar's
    // separate balance read, which may be missing or another node's.
    const quote = op.quote;
    const short = quote && quote.sufficientFunds === false && /^[1-9]\d*$/.test(String(quote.xdaiToSendWei ?? ''));
    return {
      ...base,
      state: 'awaiting_funds',
      walletAddress: quote?.walletAddress ?? null,
      sendXdai: short ? (quote.send?.display ?? null) : null,
      sendWei: short ? (quote.send?.wei ?? null) : null,
      // What the node lacks, rounded up to the cent for sending (round 35).
      ...(short ? { sendRounded: 'up to the cent' } : {}),
      notice: op.notice ?? null,
    };
  }
  if (op.phase === 'approving') return { ...base, state: 'awaiting_approval' };
  // Asked again on new figures (Codex round 35): any amount told before no
  // longer stands, and the notice says so.
  return { ...base, state: 'in_progress', ...(op.notice ? { notice: op.notice } : {}) };
}

class SwarmStorageController {
  constructor({
    getSetupService = defaultSetupService,
    chromeOf = defaultChromeOf,
    windowIdOf = requestWindowId,
    waitMs = DEFAULT_WAIT_MS,
    pollMs = DEFAULT_POLL_MS,
    // A batch this conversation bought, for publishing to use it while it
    // propagates (swarm-postage-readiness.js `recentPurchase`).
    recordPurchase = () => {},
  } = {}) {
    this.recordPurchase = recordPurchase;
    // The operations a conversation armed, by id: a buy that completes is
    // recorded for that conversation when it ends, whoever is polling then
    // (a status read records nothing).
    this.owners = new Map();
    this.listening = null;
    this.getSetupService = getSetupService;
    this.chromeOf = chromeOf;
    this.windowIdOf = windowIdOf;
    this.waitMs = waitMs;
    this.pollMs = pollMs;
  }

  #listen(svc) {
    if (this.listening === svc || typeof svc.onOperationEnd !== 'function') return;
    this.listening = svc;
    svc.onOperationEnd((ended) => {
      const owner = this.owners.get(ended.id);
      if (owner === undefined) return;
      this.owners.delete(ended.id);
      const batchId = ended.phase === 'done' && ended.kind === 'buy' ? ended.result?.batchId : null;
      if (typeof batchId !== 'string' || !/^[0-9a-f]{64}$/i.test(batchId)) return;
      try {
        this.recordPurchase(owner, batchId.toLowerCase());
      } catch {
        // Publishing falls back to its own choice of batch.
      }
    });
  }

  async request(input, context = {}) {
    const answer = await this.#request(input, context);
    // Each answer names its action, so a status read isn't counted as a purchase.
    return { action: input.action, ...answer };
  }

  async #request(input, { signal, conversationId } = {}) {
    const svc = this.getSetupService();
    if (input.action === 'status') {
      // The wallet a kept warning is filed under, read if nothing has yet
      // (right after a restart, Codex round 31).
      if (typeof svc.ensureWallet === 'function') {
        try {
          await svc.ensureWallet();
        } catch {
          // The status answers with what is known.
        }
      }
      const state = svc.getState();
      // A buy of this wallet that may have paid while Freedom can't confirm
      // a batch: main's warning, said with the status, so the Agent relays
      // it before asking for another (Codex round 30).
      const warning = typeof state.readiness?.unresolvedPurchase === 'string' ? { unresolvedPurchase: state.readiness.unresolvedPurchase } : {};
      return { ...summary(state.operation, state.node), ...warning };
    }
    // The same freshness step as the state Freedom's screens read (Codex
    // round 34): the node read again when its last read is old.
    if (typeof svc.ensureFresh === 'function') {
      try {
        await svc.ensureFresh();
      } catch {
        // Arming reads what it needs itself.
      }
    }
    const before = svc.getState();
    if (before.operation && BUSY_PHASES.has(before.operation.phase)) {
      throw new AutomationError(
        ERROR_CODES.POLICY_DENIED,
        'Freedom is already working on a storage purchase. Check it with swarm_storage action status instead of starting another.'
      );
    }
    // The panel that asks is the one beside the conversation's own chrome.
    const sender = this.chromeOf(this.windowIdOf());
    if (!sender) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'No Freedom window is open to ask the user in.'
      );
    }
    this.#listen(svc);
    const armed = svc.arm(setupRequestFor(input), { sender });
    if (!armed?.ok) {
      // A node Freedom doesn't run: nothing is bought through it (#1571).
      if (armed?.managedOutside) throw new AutomationError(ERROR_CODES.CAPABILITY_UNAVAILABLE, armed.error);
      // Stopped by open payments: each, with its account, in the details
      // (Codex round 29).
      const details = armed?.blocked === true && Array.isArray(armed.open) ? { details: { blockedBy: armed.open } } : {};
      throw new AutomationError(ERROR_CODES.INVALID_ARGUMENT, armed?.error || 'Freedom could not start this purchase.', details);
    }
    const opId = armed.state.operation?.id;
    if (opId != null) {
      this.owners.set(opId, typeof conversationId === 'string' && conversationId ? conversationId : 'local');
      while (this.owners.size > 16) this.owners.delete(this.owners.keys().next().value);
    }
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      const state = svc.getState();
      const op = state.operation;
      // Stopping the Agent stops waiting (the user still decides in the
      // panel): it answers for this purchase, as below, never another.
      if (signal?.aborted && op?.id === opId) return summary(op, state.node);
      if (!op || op.id !== opId) {
        // Gone from the screen: how it ended, as the setup service recorded it.
        const ended = svc.outcomeOf?.(opId) ?? null;
        // A rejection or cancellation with nothing sent is the user's
        // cancel, with main's outcome on it; one after a payment may have
        // gone out is answered with that outcome.
        if (ended?.phase === 'cancelled' && ended.outcome === 'nothing-sent') {
          throw new AutomationError(ERROR_CODES.USER_CANCELLED, cancelled(ended).message, {
            details: { operationId: opId, outcome: 'nothing-sent' },
          });
        }
        if (ended) return summary(ended);
        // Its record is gone (more purchases since): nothing is known of how
        // it ended, and current reads can't tell what it paid.
        return {
          operationId: opId,
          state: 'unknown',
          outcome: 'unknown',
          message:
            "Freedom no longer has this purchase's result, so it can't say what it paid. Check Deposit in Freedom lists top-ups and swaps, and Storage shows storage the node has (GET /stamps, GET /batches/{id}, GET /v0/settlement/deposit read the same now); neither says which purchase paid for what. Ask the user before buying again.",
        };
      }
      // A hold says why at once, not after the wait; so does a cancellation
      // main keeps on screen (a payment of it may have gone out).
      if (op.phase === 'cancelled' && op.outcome === 'nothing-sent') {
        throw new AutomationError(ERROR_CODES.USER_CANCELLED, cancelled(op).message, { details: { operationId: opId, outcome: 'nothing-sent' } });
      }
      if (op.phase === 'done' || op.phase === 'failed' || op.phase === 'cancelled' || op.phase === 'awaiting-funds' || op.withheld) {
        return summary(op, state.node);
      }
      if (Date.now() >= deadline) return summary(op, state.node);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, this.pollMs);
        timer.unref?.();
      });
    }
  }
}

module.exports = { SwarmStorageController, setupRequestFor, summary };
