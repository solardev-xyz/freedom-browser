'use strict';

/**
 * Main's relay to the identity core's Ethereum dispatcher (freedom-core
 * design 0012, "fc-eip1193 and approval.request"; steps APB-4a to APB-4c).
 *
 * `page-ethereum.js` hands a page's request here for the methods the core
 * answers (cored 0.20.0 and later): the reads (`eth_chainId`, `net_version`,
 * `eth_accounts` and the 23 read-only methods), the connect
 * (`eth_requestAccounts`), `wallet_switchEthereumChain`, and the
 * signatures (`personal_sign`, `eth_signTypedData_v4`, APB-4b), and the
 * sends (`eth_sendTransaction`, APB-4c).
 *
 *   - **The request** goes to `eip1193.request { method, params?, world }`
 *     under `page`, with the document's PageContext: its key as `origin`,
 *     or the empty origin `""` for a document with no key, which the core
 *     answers as such (`4100` for a connect, a switch or a signature, `[]`
 *     for `eth_accounts`). `world` is main's wallet state read as main sends
 *     it: the Identity & Wallet switch, an onchain app's own chain and the
 *     window's, the wallets as main lists them, the registry's networks
 *     (each one's name, whether it has a source, and its native symbol),
 *     the active account, and, for a send only (APB-4c), D12's pause. A
 *     read or a send, which the core answers from its own chain data,
 *     waits until the running core's chain data is configured, and goes to
 *     that process alone (core/chain.js `chainServingGeneration`).
 *   - **A DNS name over IPNS** (APB-4e, cored 0.21.0's APR-5f): the
 *     PageContext carries the document's `transport_key` (`ipns://` and
 *     the IPNS key), and the core resolves the name itself at each of the
 *     reference's checks, answering as a keyless document's once it moved.
 *     Main sends no `transport_key` for any other document. A core whose
 *     hello is older than 0.21.0 would drop it and check nothing, so a
 *     bound document's `eth_accounts`, connect, switch, signature or send
 *     goes to the core only from 0.21.0, and otherwise answers as a keyless
 *     document's (`[]`, or `4100`). The version is read from the hello of
 *     the process the request is written to, as it is written
 *     (service-client's `requires`): never from one that exited, whose
 *     hello the client holds until a replacement is ready. The core echoes
 *     `transport_key` in `page`, and main compares it with what it sent.
 *   - **Its answer** is the page's: `{ result }` or `{ error }`, with the
 *     EIP-1193 code main gave before. `{ device }` (APB-4b) is main's to act
 *     on, and never reaches a page: a signature's goes to main's device
 *     step (`page-devices.js`), and a send's to main's send step
 *     (`page-core-sends.js`), once it is checked against the request (its
 *     kind for the method, its payload, and the handle main approved the
 *     core's prompt on), and anything else is an internal error, its token
 *     discarded. `{ send }` (APB-4c) is main's too: the core's prepared
 *     transaction, checked against the page's request (`to`, `value` and
 *     `data`, the page's chain, and the fee the user approved), with its
 *     token for that approve's handle, or `standing: true` for a send the
 *     site's rule answered and no prompt approved, which carries the sender
 *     the vault confirmed as `expect: { address, kind: 'vault' }` once
 *     `vault_meta` is moved (cored 0.48.0, freedom-core #702), checked
 *     against the account main listed and passed on unchanged as
 *     `sign.transaction`'s `expect`; it goes to main's send step, which
 *     adds the nonce and nothing else. A 0001 error (the core down, a crossed
 *     answer's `not_authorized`) is `-32603`. Where main itself refused the
 *     core a step (the name moved, the window's prompt budget, an unlock
 *     the user cancelled), the page gets main's own answer, as from main's
 *     route.
 *   - **The request is cancelled** when main answers the page's record (its
 *     deadline, its document gone), and its hang watchdog is held while
 *     main answers one of its prompts (0012's `Steps` class).
 *
 * The core asks main three things about a request it runs, each naming the
 * request by its 0001 id on the process main sent it to, and its
 * PageContext, which must be the one main sent:
 *
 *   - **`approval.request { request, prompt, page, kind, view, choices }`:**
 *     main opens its own prompt from the core's view and choices, on the
 *     request's record, whose handle record keeps the core's prompt id, and
 *     answers with the decision on that handle, echoing the prompt id and
 *     the handle: `{ prompt, handle, approve: true, choices, world }` once
 *     the user approves (the document still holding its key, name and
 *     all), `{ prompt, handle, approve: false, choices: {} }` on a
 *     rejection, `{ prompt, closed }` when the handle closes otherwise, and
 *     `{ prompt, busy: true }` when the document already has a wallet
 *     prompt. A core's cancel closes the prompt.
 *       - `eth.connect`: the connect prompt, the pick one of the accounts
 *         offered.
 *       - `eth.sign` (APB-4b): the signature prompt, with "Always allow"
 *         only where the core offers it (a vault account's, never a
 *         device's: main's view says which). With the approvals document
 *         on, a vault account's prompt asks for the vault unlocked first,
 *         as main's own route did.
 *       - `vault.unlock` (APB-4b, a rule's signature while the vault is
 *         locked): the unlock prompt. Its approve goes to the core as it
 *         is, and a vault still locked then refuses the signature.
 *       - `eth.send` (APB-4c): the send prompt, from the core's view (the
 *         account, the chain, the transaction, the core's quote and fee
 *         check), with "Always allow" and the fee's confirmation where the
 *         core offers them. A vault account's prompt asks for the vault
 *         unlocked first, as main's own route did. A fee asked again at the approve is the core's new
 *         prompt (`feeAskAgain`). A Safe's view (the hello's `safe3`,
 *         freedom-core design 0016, C1; SAFE-3's PR 7) also carries the
 *         SafeTx the core built before the prompt and its hash, checked
 *         here (its hash recomputed for the Safe shown) and shown by its
 *         nonce; its approve's `{ device }` must be design 0016's
 *         `safe-send` for exactly that SafeTx. It opens only while the
 *         Safe and the owners main's record lists are each one account the
 *         core reads (safe-accounts.js; Codex's ninth look at #1566):
 *         otherwise the page gets main's refusal and the core a closed
 *         prompt.
 *       - `vault.unlock` with reason "send" (APB-4c): a rule's send while
 *         the vault is locked, as for a signature.
 *     In a tab the Agent holds (APB-5, design 0012 "The Agent's answer"),
 *     an `eth.connect`, `eth.sign` or `eth.send` whose echoed `page.agent`
 *     is true, for a tab still in custody when the prompt arrives (A7-9),
 *     goes to the Agent's sheet instead, through the agent service
 *     (`agentPrompt`), on a handle main opens for its decision on the
 *     request's record (`context.agentPrompt`): in the document's wallet
 *     slot, under the record's deadline, with the watchdog held. The sheet
 *     shows the core's view (A7-10); its approve is relayed after main's
 *     checks with the account it picked, one of those offered,
 *     `alwaysAllow: false` and, for a send, `feeAcknowledged: false`; its
 *     decline is `approve: false`, a sheet withdrawn `closed`, and the
 *     agent service's own refusal (A7-3) a closed prompt with the page
 *     getting its error. A send whose fee the check stops is never the
 *     sheet's to approve (A7-5): the page gets the fee check's error, the
 *     core a closed prompt, `feeAskAgain`'s included. Custody is read again
 *     as a signature's or a send's approve is answered, and in main's steps
 *     after a `{ send }` or a `{ device }` (A7-6); the agent service hears
 *     the page's answer after it. One it doesn't take is the user's prompt,
 *     for the same prompt id; a `vault.unlock` never goes to it.
 *   - **`approval.recheck { request, page }`:** `{ live, agent }`, read
 *     now, with nothing awaited: whether the request is still open and its
 *     document still holds its key, and whether the Agent holds its tab. A
 *     DNS name over IPNS is the core's to resolve: it checks the name after
 *     main's recheck, then asks main once more (cored 0.21.0, APR-5f). One
 *     handler and one registry of running requests serve it for
 *     window.swarm's `swarm.request` too (page-core-requests.js; design
 *     0015's 2026-11-28 amendment), while the two asks below find only
 *     this relay's requests.
 *   - **`eip1193.select_chain { request, page, chain_id }`:** a switch's
 *     selection, for the chain the page asked for and nothing else: main
 *     selects it for the request's window and sends `chainChanged` as its
 *     own switch did, then answers `{}`.
 *
 * Anything else, or a request main doesn't know, is `invalid_argument`,
 * which the core takes as a crossed answer: the page's request fails, with
 * nothing written or signed.
 */

const { ShellError, REQUIREMENT_UNMET } = require('../core/service-client');
const { isStateUnknown, requiresStore } = require('../core/core-client');
const { bindingOf, pageContextOf, createCoreRequests, getCoreRequests } = require('./page-core-requests');
const { txOf, selectorOf } = require('./page-core-sends');
const { feeCheckError, FEE_CHECK_ASK_AGAIN } = require('../wallet/fee-check');
const { ETHEREUM_RPC_READS } = require('./page-methods');

// What the chrome's getCurrentChainId falls back to (`page-ethereum.js`).
const FALLBACK_CHAIN_ID = 100;
const INTERNAL_ERROR_CODE = -32603;
const PROMPT_PENDING_CODE = -32002;
const NO_ADDRESS = Object.freeze({ code: 4100, message: 'This page has no address to connect from yet' });
// The core's prompt id: 16 random bytes, as 32 lowercase hex digits.
const PROMPT_ID = /^[0-9a-f]{32}$/;
// 0011's reasons a handle closes with no decision.
const CLOSED_REASONS = new Set(['navigated', 'closed', 'cancelled', 'expired']);
const SEND_METHOD = 'eth_sendTransaction';
// The signatures (APB-4b), and the token kind each one's `{ device }` names
// for a Ledger or a phone; a Safe's is `safe-message`.
const SIGN_KINDS = Object.freeze({ personal_sign: 'sign-message', eth_signTypedData_v4: 'sign-typed-data' });
// A rule's request asks for the vault's unlock with its reason.
const UNLOCK_REASONS = Object.freeze({ personal_sign: 'sign', eth_signTypedData_v4: 'sign', [SEND_METHOD]: 'send' });
const DEVICE_TYPES = new Set(['ledger', 'remote', 'safe']);
const DEVICE_KEYS = new Set(['type', 'kind', 'account', 'payload', 'expected_hash', 'handle', 'token']);
const HASH = /^0x[0-9a-f]{64}$/i;
const SIGN_VIEW_KEYS = new Set(['method', 'account', 'chain', 'message', 'typedData', 'chains']);
const UNLOCK_CANCELLED = Object.freeze({ code: 4001, message: 'User cancelled unlock' });
const DEVICE_MISMATCH = Object.freeze({
  code: INTERNAL_ERROR_CODE,
  message: "The identity core's device answer doesn't match the request",
});
const SEND_MISMATCH = Object.freeze({
  code: INTERNAL_ERROR_CODE,
  message: "The identity core's send doesn't match the request",
});
const SEND_KEYS = new Set(['kind', 'account', 'tx', 'handle', 'token', 'standing', 'expect']);
// A rule's `{ send }` once `vault_meta` is moved (freedom-core #702, design
// 0013, "The expected signer"): the sender the vault confirmed, in
// `sign.transaction`'s own `expect` shape, which main passes on unchanged.
const SEND_EXPECT_KEYS = new Set(['address', 'kind']);
// Whether a process's hello took `vault_meta` (every build's names it, and
// takes no hello without its echo): then a rule's `{ send }` carries
// `expect` always (cored 0.48.0).
const vaultMetaMoved = requiresStore('vault_meta');
const SEND_VIEW_KEYS = new Set(['account', 'chain', 'tx', 'fee', 'feeCheck', 'feeAskAgain', 'alwaysAllow']);
// A Safe's send under the hello's `safe3` (freedom-core design 0016, C1):
// the core's view adds the SafeTx it built before the prompt and its hash.
const SAFE_SEND_VIEW_KEYS = new Set([...SEND_VIEW_KEYS, 'safeTx', 'safeTxHash']);
// The SafeTx's ten fields, as safe-pending.json keeps them (fc-safe's
// `SafeTx::fields`), and D6's `safe-send` payload that binds one.
const SAFE_TX_KEYS = Object.freeze([
  'to',
  'value',
  'data',
  'operation',
  'baseGas',
  'gasPrice',
  'gasToken',
  'refundReceiver',
  'nonce',
  'safeTxGas',
]);
const BUILT_SAFE_PAYLOAD_KEYS = new Set(['safe', 'chain_id', 'safe_tx', 'safe_tx_hash']);
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
// The only chain a Safe signs on (design 0016).
const SAFE_CHAIN_ID = 100;
const SEND_CHOICES = Object.freeze(['alwaysAllow', 'feeAcknowledged']);
// `sign.transaction`'s form without a nonce, by type (design 0012).
const TX_FIELDS = Object.freeze({
  2: ['type', 'chain_id', 'to', 'value', 'data', 'gas_limit', 'max_fee_per_gas', 'max_priority_fee_per_gas'],
  0: ['type', 'chain_id', 'to', 'value', 'data', 'gas_limit', 'gas_price'],
});
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
// The methods the core checks a bound document's name for (design 0012,
// APR-5f and APR-5f-2): never the reads, `eth_chainId` or `net_version`.
const NAME_CHECKED = new Set([
  'eth_accounts',
  'eth_requestAccounts',
  'personal_sign',
  'eth_signTypedData_v4',
  'wallet_switchEthereumChain',
  'eth_sendTransaction',
]);
// The answers that reveal what a key holds: an account, a signature.
const REVEALS = new Set(['eth_accounts', 'eth_requestAccounts', 'personal_sign', 'eth_signTypedData_v4']);
// The first core that checks a bound document's name itself (APR-5f): an
// older one drops `transport_key` and checks nothing.
const NAMES_CORE = Object.freeze([0, 21, 0]);
// The core's prompts the Agent's sheet answers in a tab it holds (design
// 0012, "The Agent's answer", APB-5): a connect, a signature and a send.
// Anything else, a `vault.unlock` included, is the user's prompt.
const SHEET_KINDS = new Set(['eth.connect', 'eth.sign', 'eth.send']);
// Custody ended between the sheet's approve and main's answer (A7-6), in
// the agent route's words.
const CUSTODY_LOST = Object.freeze({
  code: INTERNAL_ERROR_CODE,
  message: 'Signing was not confirmed: the Agent no longer holds this tab',
});
// A page's request in a tab the Agent holds with nothing of the Agent's to
// take it, AI switched off among them (#1115).
const AGENT_HELD = Object.freeze({
  code: 4001,
  message: 'Agent still controls this tab. Take control of the tab before using its wallet.',
});
const ACCOUNT_UNAVAILABLE = Object.freeze({ code: INTERNAL_ERROR_CODE, message: 'The selected wallet is unavailable' });
const SELECT_KEYS = new Set(['request', 'page', 'chain_id']);
const PROMPT_KEYS = new Set(['request', 'prompt', 'page', 'kind', 'view', 'choices']);
// D12's pause is read only for a send's rule (APB-4c): the core reads it
// nowhere else, and a missing one counts as paused.
const PAUSE_METHODS = new Set(['eth_sendTransaction']);
// The methods whose chain is the one the document was told (main's #938).
const TOLD_METHODS = new Set([SEND_METHOD, ...Object.keys(SIGN_KINDS)]);
// The methods the core answers from its own chain data (design 0012):
// the 23 read-only methods, each one read through its chain machine
// (APR-5b), and a send, which it prepares there (APR-5e-1: its estimate,
// its fee quote and its fee evidence; a Safe's, under the hello's `safe3`,
// the Safe's reads too). No other method reads the chain in the core.
const READS_CHAIN = new Set([...ETHEREUM_RPC_READS, SEND_METHOD]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(value, keys) {
  return Object.keys(value).every((key) => keys.has(key));
}

/**
 * Whether a core of `version` (its hello's `core_version`) checks a bound
 * document's name itself: 0.21.0 or later, as `major.minor.patch` with
 * build metadata allowed. A pre-release of 0.21.0, or anything else, counts
 * as older.
 */
function checksNames(version) {
  const parts = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    typeof version === 'string' ? version : ''
  );
  if (!parts) return false;
  const base = parts.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (base[i] !== NAMES_CORE[i]) return base[i] > NAMES_CORE[i];
  }
  return parts[4] === undefined;
}

// What a bound document's request requires of the process it is written
// to (service-client's `requires`): a hello from a core that checks names.
const checksNamesFor = (hello) => checksNames(hello?.core_version);

const positive = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
const hex = (chainId) => `0x${chainId.toString(16)}`;
const invalid = () => new ShellError('invalid_argument');

// How main reaches the agent service for a core's prompt in a tab it holds
// (index.js sets it once the agent runtime exists): `(guestId, prompt,
// { signal, attested, answered }) => ({ handled, decision, error })`,
// `{ handled: false }` when the agent service doesn't take it.
let agentPromptRoute = null;

/** index.js: the agent service's answer to the core's prompts, for the tabs it holds. */
function setAgentPromptRoute(route) {
  agentPromptRoute = typeof route === 'function' ? route : null;
}

function defaultDependencies() {
  return {
    coreClient: () => require('../core/core-process').getCoreClient(),
    watchdogMs: () => require('../core/core-deadlines').watchdogMs('eip1193.request'),
    identityWalletEnabled: () => require('../settings-store').loadSettings()?.enableIdentityWallet === true,
    selectedChainOf: (windowId) => require('../wallet/selected-chain').selectedChainOf(windowId),
    getDerivedWallets: () => require('../identity-manager').getDerivedWallets(),
    networks: () => require('../networks/network-registry').getAllNetworks() || {},
    isChainAvailable: (chainId) => require('../networks/network-registry').isChainAvailable(chainId),
    getActiveWalletIndex: () => require('../identity-manager').getActiveWalletIndex(),
    rulePaused: (key) => require('../wallet/auto-approve-pause').transactionAutoApprovePaused(key),
    isVaultUnlocked: () => require('../identity-manager').isVaultUnlocked(),
    // Whether the Agent may be opening the tab (agent-tab-custody.js).
    custodyUndecided: (guestId) => require('../wallet/agent-tab-custody').isUndecidedPageId(guestId),
    discardToken: (token) => require('../wallet/signing-confirmation').discardConfirmation(token),
    selectChainForPage: (windowId, chainId) =>
      require('../wallet/selected-chain').selectChainForPage(windowId, chainId),
    agentPrompt: async (guestId, prompt, options) =>
      (agentPromptRoute ? agentPromptRoute(guestId, prompt, options) : { handled: false }),
    chainServingGeneration: () => require('../core/chain').chainServingGeneration(),
    // A Safe and the owners main's record lists, each one account the core
    // reads (safe-accounts.js), or ACCOUNT_UNKNOWN.
    checkSafeAccounts: (safeIndex) => require('../wallet/safe/safe-accounts').checkRecord(safeIndex),
    // Why nothing is sent on `chainId`, or null when it may be
    // (network-registry.js `chainSendable`, freedom-browser #1665).
    unsendableChain: (chainId) => {
      const registry = require('../networks/network-registry');
      return registry.chainSendable(chainId) ? null : registry.CHAIN_NOT_SENDABLE;
    },
  };
}

// A send whose chain couldn't be checked (freedom-browser #1665): refused.
const CHAIN_UNCHECKED = "Freedom couldn't check this chain, so nothing was sent.";

/**
 * The connect prompt's view, rebuilt to main's form from the core's, and
 * the indexes the core offers: the accounts shown, each once and in order.
 * Throws on anything else.
 */
function connectShown(view, choices) {
  if (!isPlainObject(view) || !isPlainObject(choices)) throw invalid();
  if (!hasOnlyKeys(choices, new Set(['walletIndex'])) || !Array.isArray(choices.walletIndex)) throw invalid();
  if (!hasOnlyKeys(view, new Set(['accounts', 'defaultIndex', 'chain'])) || !Array.isArray(view.accounts)) {
    throw invalid();
  }
  const offered = choices.walletIndex;
  if (offered.length !== view.accounts.length) throw invalid();
  const accounts = view.accounts.map((account, i) => {
    if (!isPlainObject(account) || !Number.isInteger(account.index) || account.index !== offered[i]) throw invalid();
    return {
      index: account.index,
      name: typeof account.name === 'string' ? account.name : '',
      address: typeof account.address === 'string' ? account.address : null,
      type: typeof account.type === 'string' ? account.type : 'mnemonic',
    };
  });
  if (new Set(offered).size !== offered.length) throw invalid();
  const { defaultIndex, chain } = view;
  if (defaultIndex !== null && !offered.includes(defaultIndex)) throw invalid();
  if (!isPlainObject(chain) || !positive(chain.id)) throw invalid();
  if (chain.name !== null && typeof chain.name !== 'string') throw invalid();
  return {
    view: { accounts, defaultIndex, chain: { id: chain.id, name: chain.name } },
    offered: new Set(offered),
  };
}

// An account in a core's view, in main's form. Throws on anything else.
function accountShown(account) {
  if (!isPlainObject(account) || !Number.isSafeInteger(account.index) || account.index < 0) throw invalid();
  return {
    index: account.index,
    name: typeof account.name === 'string' ? account.name : '',
    address: typeof account.address === 'string' ? account.address : null,
    type: typeof account.type === 'string' ? account.type : 'mnemonic',
  };
}

/**
 * The signature prompt's view for the request's `method`, rebuilt to main's
 * form from the core's (the reference's, `page-signing.js`), and the
 * "Always allow" values the core offers: `[false, true]` for a vault
 * account, `[false]` for a device's. Main adds `alwaysAllow`, whether the
 * box is offered at all. Throws on anything else.
 */
function signShown(view, choices, method) {
  if (!isPlainObject(view) || !isPlainObject(choices)) throw invalid();
  if (!hasOnlyKeys(choices, new Set(['alwaysAllow'])) || !Array.isArray(choices.alwaysAllow)) throw invalid();
  const offered = choices.alwaysAllow;
  if (!offered.every((value) => typeof value === 'boolean') || new Set(offered).size !== offered.length) throw invalid();
  if (!offered.includes(false)) throw invalid();
  if (!hasOnlyKeys(view, SIGN_VIEW_KEYS) || view.method !== method) throw invalid();
  const { chain } = view;
  if (!isPlainObject(chain) || !positive(chain.id)) throw invalid();
  if (chain.name !== null && typeof chain.name !== 'string') throw invalid();
  const shown = { method, account: accountShown(view.account), chain: { id: chain.id, name: chain.name } };
  if (method === 'personal_sign') {
    const { message } = view;
    if (view.typedData !== undefined || view.chains !== undefined || !isPlainObject(message)) throw invalid();
    if (typeof message.hex !== 'string' || typeof message.rawHash !== 'boolean') throw invalid();
    shown.message = { hex: message.hex, rawHash: message.rawHash };
  } else {
    const typed = view.typedData;
    if (view.message !== undefined || !isPlainObject(typed) || !isPlainObject(typed.view)) throw invalid();
    if (typeof typed.hash !== 'string' || !Array.isArray(typed.warnings)) throw invalid();
    if (view.chains !== undefined && !isPlainObject(view.chains)) throw invalid();
    shown.typedData = { hash: typed.hash, view: typed.view, warnings: typed.warnings.slice() };
    shown.chains = view.chains || {};
  }
  shown.alwaysAllow = offered.includes(true);
  return { view: shown, offered: new Set(offered) };
}

/** A rule's unlock prompt's view (`{ account, reason }`), its choices `{}`. */
function unlockShown(view, choices, method) {
  if (!isPlainObject(view) || !isPlainObject(choices) || Object.keys(choices).length !== 0) throw invalid();
  if (!hasOnlyKeys(view, new Set(['account', 'reason'])) || view.reason !== UNLOCK_REASONS[method]) throw invalid();
  return { view: { account: accountShown(view.account), reason: view.reason } };
}

// A flat object of the given value type, copied; throws on anything else.
function flatCopy(value, isValue) {
  if (!isPlainObject(value) || !Object.values(value).every(isValue)) throw invalid();
  return { ...value };
}

/**
 * The SafeTx the core built before a Safe's send prompt (design 0016, C1),
 * checked: its ten fields in Freedom's shape (one CALL, no refund, gas
 * fields "0", a nonce JavaScript reads exactly) whose call is the view's
 * `tx`, and ethers' EIP-712 hash of them, for the Safe the view shows on
 * Gnosis, the core's `safeTxHash` (approval-records.js `verify`): a SafeTx
 * that doesn't hash to it is never shown. Returns `{ safeTx, safeTxHash }`
 * (a copy, the hash lowercase); throws `invalid()` otherwise.
 */
function builtSafeTx(view, account) {
  const { safeTx, safeTxHash } = view;
  if (account.type !== 'safe' || typeof account.address !== 'string' || view.chain?.id !== SAFE_CHAIN_ID) {
    throw invalid();
  }
  if (!isPlainObject(safeTx) || Object.keys(safeTx).length !== SAFE_TX_KEYS.length) throw invalid();
  if (!SAFE_TX_KEYS.every((key) => Object.hasOwn(safeTx, key))) throw invalid();
  const { to, value, data, nonce } = safeTx;
  if (typeof to !== 'string' || !ADDRESS.test(to) || typeof data !== 'string' || !HEX.test(data)) throw invalid();
  if (typeof value !== 'string' || !DECIMAL.test(value)) throw invalid();
  if (!Number.isSafeInteger(nonce) || nonce < 0 || safeTx.operation !== 0) throw invalid();
  if (!['safeTxGas', 'baseGas', 'gasPrice'].every((key) => safeTx[key] === '0')) throw invalid();
  if (safeTx.gasToken !== ZERO_ADDRESS || safeTx.refundReceiver !== ZERO_ADDRESS) throw invalid();
  const { tx } = view;
  let sameValue;
  try {
    sameValue = BigInt(tx.value) === BigInt(value);
  } catch {
    sameValue = false;
  }
  if (to.toLowerCase() !== tx.to.toLowerCase() || !sameValue || data.toLowerCase() !== tx.data.toLowerCase()) {
    throw invalid();
  }
  if (typeof safeTxHash !== 'string' || !HASH.test(safeTxHash)) throw invalid();
  try {
    require('../wallet/safe/approval-records').verify({
      address: account.address,
      chainId: SAFE_CHAIN_ID,
      safeTx,
      safeTxHash,
    });
  } catch {
    throw invalid();
  }
  return { safeTx: Object.freeze({ ...safeTx }), safeTxHash: safeTxHash.toLowerCase() };
}

/**
 * The send prompt's view (APB-4c), rebuilt to main's form from the core's
 * (the reference's, `page-sends.js`'s `sendView`): the account, the chain
 * with its native symbol, the transaction (`to` checksummed), the core's
 * quoted fee (or none, or a Safe's executor), the fee check's verdict,
 * whether the fee is asked again, and whether "Always allow" is shown; and
 * the values the core offers for "Always allow" and the fee's
 * confirmation. A Safe's view (the hello's `safe3`; design 0016, C1)
 * carries the SafeTx the core built before the prompt (`safeTx`,
 * `safeTxHash`), checked (`builtSafeTx`) and required: the prompt shows its
 * nonce, "Safe transaction #N" (`view.safeTx`, the SAFE-3 plan's [U] #15),
 * and `safe` keeps the SafeTx and its hash for the `{ device }` its approve
 * leads to. Anywhere else a view with a SafeTx is refused. Throws on
 * anything else.
 */
function sendShown(view, choices) {
  if (!isPlainObject(view) || !isPlainObject(choices)) throw invalid();
  if (!hasOnlyKeys(choices, new Set(SEND_CHOICES))) throw invalid();
  const offered = {};
  for (const name of SEND_CHOICES) {
    const values = choices[name];
    if (!Array.isArray(values) || !values.every((value) => typeof value === 'boolean')) throw invalid();
    if (new Set(values).size !== values.length || !values.includes(false)) throw invalid();
    offered[name] = new Set(values);
  }
  const built = view.safeTx !== undefined || view.safeTxHash !== undefined;
  if (!hasOnlyKeys(view, built ? SAFE_SEND_VIEW_KEYS : SEND_VIEW_KEYS)) throw invalid();
  const { chain, tx, fee, feeCheck } = view;
  if (!isPlainObject(chain) || !hasOnlyKeys(chain, new Set(['id', 'name', 'symbol'])) || !positive(chain.id)) {
    throw invalid();
  }
  if ((chain.name !== null && typeof chain.name !== 'string') || typeof chain.symbol !== 'string') throw invalid();
  if (!isPlainObject(tx) || !hasOnlyKeys(tx, new Set(['to', 'value', 'data']))) throw invalid();
  if (![tx.to, tx.value, tx.data].every((field) => typeof field === 'string')) throw invalid();
  if (typeof view.feeAskAgain !== 'boolean' || typeof view.alwaysAllow !== 'boolean') throw invalid();
  const scalar = (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value);
  const account = accountShown(view.account);
  // A Safe's send shows the SafeTx the core built; nowhere else does one come.
  if (built !== (account.type === 'safe')) throw invalid();
  const safe = built ? builtSafeTx(view, account) : null;
  return {
    view: {
      account,
      chain: { id: chain.id, name: chain.name, symbol: chain.symbol },
      tx: { to: tx.to, value: tx.value, data: tx.data },
      ...(safe ? { safeTx: { nonce: safe.safeTx.nonce } } : {}),
      fee: fee === null ? null : flatCopy(fee, (value) => typeof value === 'string'),
      feeCheck: feeCheck === null ? null : flatCopy(feeCheck, scalar),
      feeAskAgain: view.feeAskAgain,
      alwaysAllow: view.alwaysAllow,
    },
    offered,
    safe,
  };
}

/**
 * The error a send's view gives when its fee check stops it (design 0012,
 * A7-5): a fee above the threshold, or asked again at the approve
 * (`feeAskAgain`). Today's text: "The network fee is N× today's network
 * fee. Confirm it again to send." Null when the check lets it through.
 */
function feeStopped(view) {
  if (view.feeCheck?.above !== true && view.feeAskAgain !== true) return null;
  const { message } = feeCheckError(FEE_CHECK_ASK_AGAIN, { ratio: view.feeCheck?.ratio ?? '?' });
  return { code: INTERNAL_ERROR_CODE, message };
}

/**
 * @param {object} [deps] injected for tests; each defaults to main's own.
 *   `coreRequests` is the registry the relay's requests run in and its
 *   `approval.recheck` reads (page-core-requests.js): main's one relay
 *   takes the shared one (`getEip1193Relay`); by default a relay has its
 *   own.
 */
function createEip1193Relay(deps = {}) {
  const {
    coreClient,
    watchdogMs,
    identityWalletEnabled,
    selectedChainOf,
    getDerivedWallets,
    networks,
    isChainAvailable,
    getActiveWalletIndex,
    rulePaused,
    selectChainForPage,
    isVaultUnlocked,
    discardToken,
    agentPrompt,
    custodyUndecided,
    chainServingGeneration,
    coreRequests,
    checkSafeAccounts,
    unsendableChain,
  } = { ...defaultDependencies(), ...deps };

  // The requests main sent the core, while they run: shared with window.swarm
  // on the core's backend for main's one relay (`getEip1193Relay`), so one
  // `approval.recheck` serves both (page-core-requests.js); a relay of its
  // own for a test.
  const running = coreRequests || createCoreRequests();

  const read = (fn, fallback) => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };

  async function walletList() {
    try {
      const listed = await getDerivedWallets();
      return Array.isArray(listed) ? listed : [];
    } catch {
      return [];
    }
  }

  // The registry as the core reads it: each network's name, whether it has
  // a source, and its native symbol for a send's view.
  function networkTable() {
    const table = {};
    const all = read(networks, {});
    if (!all || typeof all !== 'object') return table;
    for (const [id, network] of Object.entries(all)) {
      if (!network || typeof network !== 'object') continue;
      const entry = { available: read(() => Boolean(isChainAvailable(Number(id))), false) };
      if (typeof network.name === 'string') entry.name = network.name;
      if (typeof network.nativeSymbol === 'string' && network.nativeSymbol) entry.symbol = network.nativeSymbol;
      table[id] = entry;
    }
    return table;
  }

  /** The chain selected in the requesting window, now. */
  const selectionOf = (context) => positive(read(() => selectedChainOf(context.requester.window), null));

  /**
   * The window's chain a request of the page goes on (main's #938): for a
   * send, a signature and the Agent's handoff of them, the chain the
   * document had been told when it asked (`context.told`, read as the
   * request arrived), so a selection the page hasn't heard of yet, or one
   * made while the request waits, never moves what the page built; a
   * document told nothing gets the selection. Anything else reads the
   * selection now (`eth_chainId` answers it, and tells the page). An
   * onchain app's own chain wins over either (`world.chain`).
   */
  const askedChainOf = (context, method = context.method) => {
    if (TOLD_METHODS.has(method)) {
      const told = typeof context.told === 'string' ? Number.parseInt(context.told, 16) : null;
      if (positive(told)) return told;
    }
    return selectionOf(context);
  };

  /**
   * Main's wallet state for a request of `method`, read now; the window's
   * chain as `windowChain` gives it, when the request read it earlier.
   */
  async function worldFor(context, method, windowChain = askedChainOf(context, method)) {
    const { requester } = context;
    const world = {
      enabled: read(() => identityWalletEnabled() === true, false),
      chain: positive(requester.chain),
      window_chain: windowChain,
      wallets: await walletList(),
      networks: networkTable(),
    };
    const active = read(getActiveWalletIndex, undefined);
    if (active !== undefined) world.active = active;
    if (PAUSE_METHODS.has(method)) {
      let paused;
      try {
        paused = requester.key ? (await rulePaused(requester.key)) === true : true;
      } catch {
        paused = true;
      }
      world.paused = paused;
    }
    return world;
  }

  /**
   * The document's PageContext, with the empty origin for one with no key,
   * and for a DNS name over IPNS its transport key (APR-5f), under which
   * the core checks the name itself. Omitted for any other document.
   */
  const pageOf = pageContextOf;

  // What a keyless document gets for a method whose name the core checks.
  const keylessAnswer = (method) => (method === 'eth_accounts' ? { result: [] } : { error: { ...NO_ADDRESS } });

  async function vaultOpen() {
    try {
      return (await isVaultUnlocked()) === true;
    } catch {
      return false;
    }
  }

  // A token the core gave main that main won't present: burnt now.
  function discard(token) {
    if (typeof token !== 'string' || !token) return;
    try {
      Promise.resolve(discardToken(token)).catch(() => {});
    } catch {
      // Burnt by the core at its life's end all the same.
    }
  }

  // The document still answers its key: a DNS name over IPNS resolved
  // again, and the key held in the same run.
  async function documentHolds(context) {
    return (await context.nameHolds({ keyless: { error: { ...NO_ADDRESS } } })) && context.holdsKey();
  }

  // The same for a send, with no keyless answer set on the record: once a
  // send that passed main's gate has gone out, its hash is the page's.
  async function sendHolds(context) {
    return (await context.nameHolds()) && context.holdsKey();
  }

  /**
   * A `{ device }` answer checked against the request it answers: a
   * signature's (`SIGN_KINDS`, or a Safe's `safe-message`) from a device's
   * account, with the token the core minted for the handle main approved
   * the core's prompt on for this request, and the payload the token binds.
   * Null for anything else.
   */
  function deviceOf(entry, device) {
    if (!isPlainObject(device) || !hasOnlyKeys(device, DEVICE_KEYS)) return null;
    const { type, kind, account, payload, handle, token } = device;
    const expectedHash = device.expected_hash;
    if (typeof token !== 'string' || !token) return null;
    // Only the decision main relayed for this request, on its own handle.
    if (entry.approved === null || handle !== entry.approved) return null;
    if (!DEVICE_TYPES.has(type) || !Number.isSafeInteger(account) || account < 0 || !isPlainObject(payload)) return null;
    if (entry.method === SEND_METHOD) return sendDeviceOf(entry, device);
    if (!SIGN_KINDS[entry.method] || kind !== (type === 'safe' ? 'safe-message' : SIGN_KINDS[entry.method])) return null;
    if (kind === 'sign-message') {
      if (!hasOnlyKeys(payload, new Set(['message'])) || typeof payload.message !== 'string') return null;
      if (expectedHash !== undefined) return null;
    } else if (kind === 'sign-typed-data') {
      if (!isPlainObject(payload.typed_data) || typeof expectedHash !== 'string' || !HASH.test(expectedHash)) return null;
    } else if (payload.method !== entry.method || !Array.isArray(payload.params) || expectedHash !== undefined) {
      return null;
    }
    return Object.freeze({ type, kind, account, payload, expectedHash, handle, token });
  }

  // The chain a send of this request is for: the one the page reads, as
  // main sent it in `world` (an onchain app's own, or the window's).
  const sendChainOf = (entry) => entry.world?.chain || entry.world?.window_chain || FALLBACK_CHAIN_ID;

  // The page's own transaction, as main's route checked its form, or null.
  function askedTx(entry) {
    try {
      return txOf(entry.params);
    } catch {
      return null;
    }
  }

  /**
   * A prepared transaction in `sign.transaction`'s form, with no nonce
   * (design 0012), checked against the request: the page's `to`, `value`
   * and `data`, the page's chain, and, for a send the user approved, the
   * gas limit and fees the approved prompt showed. Null for anything else.
   */
  function preparedTx(entry, tx) {
    if (!isPlainObject(tx)) return null;
    const fields = TX_FIELDS[tx.type];
    if (!fields || Object.keys(tx).length !== fields.length || !hasOnlyKeys(tx, new Set(fields))) return null;
    const quantities = fields.filter((field) => !['type', 'to', 'data'].includes(field));
    if (!quantities.every((field) => typeof tx[field] === 'string' && DECIMAL.test(tx[field]))) return null;
    if (typeof tx.to !== 'string' || !ADDRESS.test(tx.to) || typeof tx.data !== 'string' || !HEX.test(tx.data)) {
      return null;
    }
    const asked = askedTx(entry);
    if (!asked || tx.to.toLowerCase() !== asked.to.toLowerCase() || tx.value !== asked.value) return null;
    if (tx.data.toLowerCase() !== asked.data.toLowerCase() || Number(tx.chain_id) !== sendChainOf(entry)) return null;
    if (entry.approved !== null) {
      const fee = entry.approvedFee;
      if (!isPlainObject(fee) || fee.gasLimit !== tx.gas_limit) return null;
      const same =
        tx.type === 2
          ? fee.maxFeePerGas === tx.max_fee_per_gas && fee.maxPriorityFeePerGas === tx.max_priority_fee_per_gas
          : fee.gasPrice === tx.gas_price;
      if (!same) return null;
    }
    return Object.freeze({ ...tx });
  }

  // "Always allow" the user ticked, for a contract call (the core carries
  // it in the token only for one).
  const remembers = (entry, tx) => entry.remember === true && Boolean(selectorOf(tx.data));

  /**
   * A Safe's `safe-send` (design 0016, C1, the hello's `safe3`), checked:
   * D6's `payload`, `{ safe, chain_id, safe_tx, safe_tx_hash }`, for the
   * Safe main listed, on the page's chain, binding
   * exactly the SafeTx the approved prompt showed (`entry.approvedSafe`:
   * every field, and its hash), whose call is the page's own. Null for
   * anything else, the legacy form included.
   */
  function builtSafeDeviceOf(entry, device) {
    const { type, kind, account, payload, handle, token } = device;
    const shown = entry.approvedSafe;
    if (!shown || !hasOnlyKeys(payload, BUILT_SAFE_PAYLOAD_KEYS)) return null;
    if (Object.keys(payload).length !== BUILT_SAFE_PAYLOAD_KEYS.size) return null;
    const { safe_tx: safeTx, safe_tx_hash: safeTxHash } = payload;
    if (typeof safeTxHash !== 'string' || safeTxHash.toLowerCase() !== shown.safeTxHash) return null;
    if (!isPlainObject(safeTx) || Object.keys(safeTx).length !== SAFE_TX_KEYS.length) return null;
    if (!SAFE_TX_KEYS.every((key) => Object.hasOwn(safeTx, key) && safeTx[key] === shown.safeTx[key])) return null;
    if (String(payload.chain_id) !== String(sendChainOf(entry)) || Number(payload.chain_id) !== SAFE_CHAIN_ID) return null;
    const asked = askedTx(entry);
    if (!asked || safeTx.to.toLowerCase() !== asked.to.toLowerCase() || safeTx.value !== asked.value) return null;
    if (safeTx.data.toLowerCase() !== asked.data.toLowerCase()) return null;
    const safe = (entry.world?.wallets || []).find((wallet) => wallet?.index === account);
    if (typeof payload.safe !== 'string' || typeof safe?.address !== 'string') return null;
    if (payload.safe.toLowerCase() !== safe.address.toLowerCase()) return null;
    return Object.freeze({ type, kind, account, payload, handle, token, remember: false });
  }

  /**
   * A send's `{ device }` checked against its request: a Ledger's or a
   * phone's `dapp-send` with `payload: { tx }`, or a Safe's `safe-send` in
   * design 0016's form only (`builtSafeDeviceOf`), each with the token for
   * the handle main approved the core's prompt on. Null for anything else.
   */
  function sendDeviceOf(entry, device) {
    const { type, kind, payload, account, handle, token } = device;
    if (device.expected_hash !== undefined) return null;
    if (type === 'safe') {
      return kind === 'safe-send' ? builtSafeDeviceOf(entry, device) : null;
    }
    if (kind !== 'dapp-send' || !hasOnlyKeys(payload, new Set(['tx']))) return null;
    const tx = preparedTx(entry, payload.tx);
    if (!tx) return null;
    return Object.freeze({ type, kind, account, payload: { tx }, handle, token, remember: remembers(entry, tx) });
  }

  /**
   * A `{ send }` checked against the request it answers: a vault account's
   * prepared transaction with the token the core minted for the handle main
   * approved the core's prompt on for this request, or a rule's
   * (`standing: true`) with no token, for a request no prompt of main's
   * approved. A rule's carries `expect` (`standingExpect`) once the
   * process main sent it to took `vault_meta`, and may before; no other
   * does. Null for anything else.
   */
  function sendOf(entry, send) {
    if (entry.method !== SEND_METHOD || !isPlainObject(send) || !hasOnlyKeys(send, SEND_KEYS)) return null;
    const { kind, account, handle, token } = send;
    if (kind !== 'dapp-send' || !Number.isSafeInteger(account) || account < 0) return null;
    // A vault account main listed for the request (a device's send comes
    // as `{ device }`).
    const wallet = (entry.world?.wallets || []).find((candidate) => candidate?.index === account);
    if (!wallet || !['mnemonic', undefined, null].includes(wallet.type)) return null;
    if (send.standing !== undefined) {
      if (send.standing !== true || handle !== undefined || token !== undefined || entry.approved !== null) return null;
    } else if (typeof token !== 'string' || !token || entry.approved === null || handle !== entry.approved) {
      return null;
    }
    const expect = send.expect === undefined ? null : standingExpect(send, wallet);
    if (send.expect !== undefined && !expect) return null;
    // With `vault_meta` moved, the core names the sender of every rule's
    // send: one with none is no answer of that core's.
    if (send.standing === true && send.expect === undefined && read(() => vaultMetaMoved(entry.client?.hello), false)) {
      return null;
    }
    const tx = preparedTx(entry, send.tx);
    if (!tx) return null;
    if (send.standing === true) return Object.freeze({ kind, account, tx, standing: true, ...(expect ? { expect } : {}) });
    return Object.freeze({ kind, account, tx, handle, token, remember: remembers(entry, tx) });
  }

  /**
   * A rule's `send.expect` (freedom-core #702, design 0013, "The expected
   * signer"), checked: on a rule's send alone (`standing: true`), exactly
   * `{ address, kind: 'vault' }`, the address 0x and 40 hex digits, and the
   * address of the vault account main listed for the request when its list
   * gave one (a vault account with none stored, listed while the vault was
   * locked, has none to compare: page-core-sends.js checks it against the
   * account as main lists it then). Returns it as the core gave it, for
   * main to pass on unchanged as `sign.transaction`'s `expect`; null for
   * anything else.
   */
  function standingExpect(send, wallet) {
    const { expect } = send;
    if (send.standing !== true || !isPlainObject(expect) || !hasOnlyKeys(expect, SEND_EXPECT_KEYS)) return null;
    if (expect.kind !== 'vault' || typeof expect.address !== 'string' || !ADDRESS.test(expect.address)) return null;
    if (typeof wallet.address === 'string' && wallet.address.toLowerCase() !== expect.address.toLowerCase()) return null;
    return Object.freeze({ address: expect.address, kind: expect.kind });
  }

  // Main's send step for a checked `{ send }`, or the page's error.
  async function sendAnswer(entry, send, step) {
    const checked = !entry.override && step ? sendOf(entry, send) : null;
    if (!checked) {
      discard(send?.token);
      return { error: { ...SEND_MISMATCH } };
    }
    if (checked.token) entry.context.traceCoreToken?.('minted', checked.kind);
    let answer;
    try {
      // Custody is checked again in the send's steps for an approve the
      // Agent's sheet gave (A7-6).
      answer = await step(checked, entry.page, { agent: entry.sheet === true });
    } catch (err) {
      return failure(err);
    }
    // The payment's record, which the agent service hears with the page's
    // answer for its receipt; the page gets the hash alone.
    if (isPlainObject(answer) && 'paymentId' in answer) {
      const { paymentId, ...page } = answer;
      if (entry.sheet === true) entry.paymentId = paymentId;
      return page;
    }
    return answer;
  }

  // Main's device step for a checked `{ device }`, or the page's error.
  async function deviceAnswer(entry, device, step) {
    const checked = !entry.override && step ? deviceOf(entry, device) : null;
    if (!checked) {
      discard(device?.token);
      return { error: { ...DEVICE_MISMATCH } };
    }
    entry.context.traceCoreToken?.('minted', checked.kind);
    try {
      // Custody is checked again in the device's step for an approve the
      // Agent's sheet gave (A7-6).
      return await step(checked, entry.page, { agent: entry.sheet === true });
    } catch (err) {
      return failure(err);
    }
  }

  const isDevice = (reply) => isPlainObject(reply) && Object.keys(reply).length === 1 && reply.device !== undefined;
  const isSend = (reply) => isPlainObject(reply) && Object.keys(reply).length === 1 && reply.send !== undefined;

  // The core's answer as the page gets it.
  function pageAnswer(reply) {
    if (isPlainObject(reply)) {
      const keys = Object.keys(reply);
      if (keys.length === 1 && keys[0] === 'result') return { result: reply.result };
      if (keys.length === 1 && keys[0] === 'error' && isPlainObject(reply.error)) {
        const { code, message, data } = reply.error;
        return { error: data === undefined ? { code, message } : { code, message, data } };
      }
    }
    // Anything else, `{ send }` for a method that gets none among it.
    return { error: { code: INTERNAL_ERROR_CODE, message: 'The identity core gave no answer for the page' } };
  }

  function failure(err) {
    const message = typeof err?.message === 'string' && err.message ? err.message : 'Internal error';
    // A change whose answer was too large for one frame (freedom-core
    // #697): it may have taken effect, so never 4001, and the site is told
    // the outcome is unknown, as for a phone payment's lost answer.
    if (isStateUnknown(err)) {
      return { error: { code: INTERNAL_ERROR_CODE, message, data: { outcome: 'unknown' } } };
    }
    return { error: { code: INTERNAL_ERROR_CODE, message } };
  }

  /**
   * Run the page's request in the core. `params` are sent only where the
   * core reads them; `announce(context, account, chainId, written)` tells a
   * new grant's events, queued at the approve (`page-ethereum.js`);
   * `device(device, page)` answers the page from a device, for a
   * signature's or a send's `{ device }` (`page-devices.js`,
   * `page-core-sends.js`); `send(send, page)` answers it for a `{ send }`
   * (`page-core-sends.js`).
   */
  async function request(context, { params, announce = null, device = null, send = null } = {}) {
    const method = context.method;
    const client = read(coreClient, null);
    if (!client) return { error: { code: INTERNAL_ERROR_CODE, message: 'The identity core is not running' } };
    const page = pageOf(context);
    // A request the core answers from its own chain data (`READS_CHAIN`: a
    // read, a send) waits for that chain data. Sent before the running
    // core's chain data is configured (as the app starts, main's first
    // `chain.configure` waits up to STARTUP_CHECKS_MS for its endpoints'
    // checks, chain-config.js), or to a replacement process whose chain
    // data isn't configured yet, the core finds the page's chain
    // unsupported: a read fails, and so do a send's estimate and fee quote,
    // so its prompt shows no fee and a site's rule answers it with the
    // failure; a Safe's send is refused unverified, with no prompt. It
    // waits for the process whose chain data is configured and goes to it
    // alone (core/chain.js `chainServingGeneration`, at once once
    // configured; `to`), as main's own Safe requests do (vault-backend.js
    // `safeProcess`); that process gone meanwhile, the page gets -32603,
    // nothing sent. The world is read after the wait, but for the window's
    // chain: the one the page asked on, read as it asked, so a switch while
    // the request waits doesn't move its send or its signature to a chain
    // the page wasn't told (#938).
    const askedOn = askedChainOf(context, method);
    // Nothing is sent on a chain whose currency doesn't have 18 decimals
    // (freedom-browser #1665): a custom chain saved before with others.
    // Refused here, before the core prepares, prompts or signs anything,
    // so a site's "Always allow" rule sends nothing either. The chain is
    // the one the core sends on: the page's own (an onchain app's), else
    // the one it asked on, else Gnosis, which is built in.
    if (method === SEND_METHOD) {
      const sendChain = positive(context.requester?.chain) ?? askedOn;
      if (sendChain !== null) {
        let refusal;
        try {
          refusal = unsendableChain(sendChain);
        } catch {
          refusal = CHAIN_UNCHECKED;
        }
        if (refusal) return { error: { code: INTERNAL_ERROR_CODE, message: refusal } };
      }
    }
    let to = null;
    if (READS_CHAIN.has(method)) {
      try {
        to = await chainServingGeneration();
      } catch (err) {
        return failure(err);
      }
    }
    const world = await worldFor(context, method, askedOn);
    // A bound document's name is the core's to check (APR-5f): only a core
    // that checks it gets the request, by the hello of the process it is
    // written to (`requires`, checked as the frame is written). Otherwise,
    // or for a binding no check can pass, it answers as a keyless
    // document's would, failing closed.
    const binding = bindingOf(context.requester);
    let requires = null;
    if (binding !== null && world.enabled === true && NAME_CHECKED.has(method)) {
      if (!binding) return keylessAnswer(method);
      requires = checksNamesFor;
      // An account or a signature reaches the page only while main still
      // holds the key when it answers: main's own checks of the name, for
      // the steps it holds, may end the binding meanwhile (`nameHolds`).
      if (REVEALS.has(method)) context.keylessOnceUnheld?.(keylessAnswer(method));
    }
    const body = { method, world };
    if (params !== undefined) body.params = params;
    const entry = { family: 'eip1193', context, method, page, params, world, client, announce, id: null, generation: null };
    entry.override = null;
    entry.granted = null;
    // The handle main approved the core's prompt on, for this request, and
    // for a send the fee that prompt showed and "Always allow" as ticked.
    entry.approved = null;
    entry.approvedFee = null;
    // A Safe's send: the SafeTx its approved
    // prompt showed, and its hash (`sendShown`'s `safe`).
    entry.approvedSafe = null;
    entry.remember = false;
    // Whether the Agent's sheet gave the approve (APB-5a), and the page's
    // answer, which the agent service hears after it.
    entry.sheet = false;
    entry.heard = null;
    entry.paymentId = undefined;
    let remove = null;
    let answer;
    let reply = null;
    try {
      const options = {
        watchdogMs: read(watchdogMs, null),
        signal: context.signal,
        requires,
        onSent: (id, generation) => {
          entry.id = id;
          entry.generation = generation;
          remove = running.add(generation, id, entry);
        },
      };
      const pageContext = { caller: 'page', page };
      reply = await (to
        ? client.requestTo(to, 'eip1193.request', body, pageContext, options)
        : client.request('eip1193.request', body, pageContext, options));
    } catch (err) {
      // Refused in main, unsent: the process it would go to checks no name.
      answer = requires && err?.code === REQUIREMENT_UNMET ? keylessAnswer(method) : failure(err);
    } finally {
      remove?.();
    }
    if (!answer && isDevice(reply)) answer = await deviceAnswer(entry, reply.device, device);
    if (!answer && isSend(reply)) answer = await sendAnswer(entry, reply.send, send);
    if (!answer) {
      answer = pageAnswer(reply);
      // The core made the signature on the approve main relayed: it minted
      // the request's token for that handle and spent it (design 0012).
      if (entry.approved !== null && SIGN_KINDS[method] && answer.result !== undefined) {
        context.traceCoreToken?.('minted', SIGN_KINDS[method]);
        context.traceCoreToken?.('spent', SIGN_KINDS[method]);
      }
    }
    if (entry.granted) {
      const account = Array.isArray(answer.result) && typeof answer.result[0] === 'string' ? answer.result[0] : null;
      if (account && !entry.override) entry.granted.resolve(account);
      else entry.granted.reject(new Error('no grant written'));
    }
    const final = entry.override ? { error: { ...entry.override } } : answer;
    entry.heard?.(
      entry.paymentId !== undefined && final.result !== undefined ? { ...final, paymentId: entry.paymentId } : final
    );
    return final;
  }

  // The EIP-1193 request a core's request names, with the PageContext main
  // sent: a Swarm request named here is crossed.
  const runningFor = (params, generation, keys) => running.entryFor(params, generation, keys, 'eip1193');

  function grantWritten(entry, chainId) {
    let settle;
    const written = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    written.catch(() => {});
    entry.granted = settle;
    try {
      entry.announce?.(entry.context, null, chainId, written);
    } catch {
      // The grant's events never change the answer.
    }
  }

  // Main's answer to the core for a decision that approves nothing: busy,
  // closed or rejected. Null for an approve.
  function unapproved(entry, prompt, decision) {
    if (decision.error) {
      // The document's one wallet prompt is taken (`-32002`), or the
      // window's prompt budget is spent (`-32005`, which the page gets
      // instead of the core's `-32002`). Nothing opened.
      if (decision.error.code !== PROMPT_PENDING_CODE) entry.override = { ...decision.error };
      return { prompt, busy: true };
    }
    // The handle's record keeps the core's id from here on.
    const id = typeof decision.prompt === 'string' ? decision.prompt : prompt;
    if (decision.closed !== undefined) {
      return { prompt: id, closed: CLOSED_REASONS.has(decision.closed) ? decision.closed : 'cancelled' };
    }
    if (decision.approve !== true) return { prompt: id, handle: decision.handle, approve: false, choices: {} };
    return null;
  }

  // Main's answer to the core for its connect prompt's decision, the user's
  // or the Agent's sheet's.
  async function connectAnswer(entry, prompt, decision) {
    const { context } = entry;
    const done = unapproved(entry, prompt, decision);
    if (done) return done;
    const id = typeof decision.prompt === 'string' ? decision.prompt : prompt;
    // Name-revalidated: once the user has approved, the document must still
    // hold its key, a DNS name over IPNS resolved again, or the core writes
    // nothing and the page hears what a keyless document would.
    const keyless = { keyless: { error: { ...NO_ADDRESS } } };
    if (!(await context.nameHolds(keyless)) || !context.holdsKey()) {
      entry.override = { ...NO_ADDRESS };
      return { prompt: id, closed: 'cancelled' };
    }
    const world = await worldFor(context, entry.method);
    grantWritten(entry, world.chain || world.window_chain || FALLBACK_CHAIN_ID);
    return {
      prompt: id,
      handle: decision.handle,
      approve: true,
      choices: { walletIndex: decision.choices.walletIndex },
      world,
    };
  }

  // The connect's prompt, and main's answer for its decision.
  async function connectAsk(entry, prompt, shown) {
    const decision = await entry.context.prompt({
      kind: 'eth.connect',
      view: shown.view,
      corePrompt: prompt,
      // The one thing the user picks: which offered account.
      choices: (raw) =>
        Object.keys(raw).every((name) => name === 'walletIndex') &&
        Number.isInteger(raw.walletIndex) &&
        shown.offered.has(raw.walletIndex)
          ? { walletIndex: raw.walletIndex }
          : null,
    });
    return connectAnswer(entry, prompt, decision);
  }

  // The vault's unlock on the request's record: the approvals document's
  // takes the password and unlocks (`page-requests.js`), the chrome's
  // unlocks itself before it approves.
  const unlockPrompt = (entry, prompt, view) =>
    entry.context.prompt({
      kind: 'vault.unlock',
      view,
      corePrompt: prompt,
      choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
    });

  /**
   * The signature's prompt (APB-4b), and main's answer for its decision.
   * A vault account's prompt asks for the vault unlocked first, as main's
   * own route did (APS-2): the document's
   * signature screen has no unlock of its own. "Always allow" is picked
   * only where the core offers it: a device's account's never is, and its
   * ticked box is refused at the decision, with the prompt still open.
   */
  async function signAsk(entry, prompt, shown) {
    const { context } = entry;
    const { account } = shown.view;
    if (account.type === 'mnemonic' && !(await vaultOpen())) {
      const unlock = await unlockPrompt(entry, prompt, { account, reason: 'sign' });
      const done = unapproved(entry, prompt, unlock);
      if (done?.busy) return done;
      if (done) {
        entry.override = { ...UNLOCK_CANCELLED };
        return { prompt, closed: 'cancelled' };
      }
    }
    const decision = await context.prompt({
      kind: 'eth.sign',
      view: shown.view,
      corePrompt: prompt,
      choices: (raw) =>
        Object.keys(raw).every((name) => name === 'alwaysAllow') &&
        (raw.alwaysAllow === undefined || typeof raw.alwaysAllow === 'boolean') &&
        shown.offered.has(raw.alwaysAllow === true)
          ? { alwaysAllow: raw.alwaysAllow === true }
          : null,
    });
    const done = unapproved(entry, prompt, decision);
    if (done) return done;
    const id = typeof decision.prompt === 'string' ? decision.prompt : prompt;
    // Only the approvals document's decision approves, as main's own issuer
    // minted a page's token only on it.
    if (decision.from !== 'approvals') return { prompt: id, closed: 'cancelled' };
    // Name-revalidated: once the user has approved, the document must still
    // hold its key, or the core signs nothing and the page hears what a
    // keyless document would.
    if (!(await documentHolds(context))) {
      entry.override = { ...NO_ADDRESS };
      return { prompt: id, closed: 'cancelled' };
    }
    entry.approved = decision.handle;
    return {
      prompt: id,
      handle: decision.handle,
      approve: true,
      choices: { alwaysAllow: decision.choices.alwaysAllow === true },
      world: await worldFor(context, entry.method),
    };
  }

  /**
   * Whether the Agent's sheet answers the core's prompt of `kind` (design
   * 0012, "Which prompts"; A7-9): a connect or a signature whose echoed
   * PageContext says the Agent held the tab when main sent the request
   * (`runningFor` has checked the echo against what main sent), and the tab
   * still in custody now, as the prompt arrives. Anything else, a
   * `vault.unlock` included, is the user's prompt; so is a tab the Agent
   * may be opening, whose custody isn't decided yet (no run holds it).
   */
  function sheetAnswers(entry, kind) {
    if (!SHEET_KINDS.has(kind) || entry.page.agent !== true) return false;
    const { requester } = entry.context;
    if (read(() => custodyUndecided(requester.guest) === true, true)) return false;
    return read(() => entry.context.pageContext().agent === true, false);
  }

  // What the agent service hears of the page's answer, once main gave it:
  // a result the page didn't get (its name moved, its document gone) is
  // heard as the page's keyless answer.
  function heardBy(entry) {
    const final = new Promise((resolve) => {
      entry.heard = resolve;
    });
    return final.then(async (answer) => {
      if (answer.result === undefined) return answer;
      let outcome;
      try {
        outcome = await entry.context.whenAnswered();
      } catch {
        outcome = null;
      }
      return outcome?.ok === true ? answer : { error: { ...NO_ADDRESS } };
    });
  }

  /**
   * The Agent's sheet answering the core's connect, signature or send
   * prompt (design 0012, "The Agent's answer", APB-5), on a handle main
   * opens for its decision on the request's record (`agentPrompt`): the
   * sheet shows the core's view (A7-10), the agent service's own refusals
   * answer without the sheet (A7-3, and A7-5's fee check), and its approve
   * goes to the core after main's checks, as the user's would: the sheet's
   * account for a connect, one of those offered; "Always allow" and a
   * fee's confirmation never. The agent service not taking it refuses the
   * page while the Agent still holds the tab (#1115), and leaves the prompt
   * to the user's, `user`, for the same prompt id, once it doesn't.
   */
  async function sheetAsk(entry, prompt, kind, shown, user) {
    const { context } = entry;
    const { requester } = context;
    const answered = heardBy(entry);
    const decision = await context.agentPrompt({
      corePrompt: prompt,
      run: async ({ signal }) => {
        const outcome = await agentPrompt(
          requester.guest,
          {
            kind,
            method: entry.method,
            params: context.params,
            chainId: shown.view.chain.id,
            view: shown.view,
          },
          { signal, attested: { key: requester.key, transportKey: requester.transportKey }, answered }
        );
        if (!isPlainObject(outcome) || outcome.handled !== true) return { handled: false };
        if (isPlainObject(outcome.error)) {
          const { code, message } = outcome.error;
          return { refused: { code, message } };
        }
        const picked = outcome.decision;
        if (picked?.approve === true) {
          return { approve: true, choices: kind === 'eth.connect' ? { walletIndex: picked.walletIndex } : {} };
        }
        return picked?.approve === false ? { approve: false } : { closed: true };
      },
    });
    if (decision.handled === false) {
      entry.heard = null;
      // Nothing of the Agent's takes it, and it still holds the tab: the
      // user's prompt would be one for a page they aren't driving (#1115).
      if (sheetAnswers(entry, kind)) {
        entry.override = { ...AGENT_HELD };
        return { prompt, closed: 'cancelled' };
      }
      return user();
    }
    if (decision.refused) {
      // The agent's own refusal (A7-3): the page gets its error, the core a
      // closed prompt, and nothing is written or signed.
      entry.override = { ...decision.refused };
      return { prompt: decision.prompt, closed: 'cancelled' };
    }
    const done = unapproved(entry, prompt, decision);
    if (done) return done;
    const id = decision.prompt;
    if (kind === 'eth.connect') {
      if (!shown.offered.has(decision.choices.walletIndex)) {
        entry.override = { ...ACCOUNT_UNAVAILABLE };
        return { prompt: id, closed: 'cancelled' };
      }
      return connectAnswer(entry, prompt, decision);
    }
    const send = kind === 'eth.send';
    // A send whose fee the check stops is never the sheet's to approve
    // (A7-5): the agent service refuses it without asking, and an approve
    // that came all the same is the same refusal, never relayed with a
    // fee unconfirmed for the core to ask again.
    const stopped = send ? feeStopped(shown.view) : null;
    if (stopped) {
      entry.override = stopped;
      return { prompt: id, closed: 'cancelled' };
    }
    const world = await worldFor(context, entry.method);
    // Name-revalidated, as the user's approve: the document still holding
    // its key, its name resolved again. A send sets no keyless answer
    // (`sendAsk`): once it has gone, its hash is the page's.
    if (!(await (send ? sendHolds(context) : documentHolds(context)))) {
      entry.override = { ...NO_ADDRESS };
      return { prompt: id, closed: 'cancelled' };
    }
    // Custody as main answers the approve (A7-6), read in the same run as
    // the answer: the core signs or mints at once on it.
    if (!read(() => context.pageContext().agent === true, false)) {
      entry.override = { ...CUSTODY_LOST };
      return { prompt: id, closed: 'cancelled' };
    }
    entry.approved = decision.handle;
    entry.sheet = true;
    if (!send) return { prompt: id, handle: decision.handle, approve: true, choices: { alwaysAllow: false }, world };
    // The fee the sheet showed, for the `{ send }` or `{ device }` it leads
    // to; "Always allow" never ticked.
    entry.approvedFee = shown.view.fee;
    entry.approvedSafe = shown.safe ?? null;
    entry.remember = false;
    return {
      prompt: id,
      handle: decision.handle,
      approve: true,
      choices: { alwaysAllow: false, feeAcknowledged: false },
      world,
    };
  }

  // A rule's unlock (APB-4b): the user's approve goes to the core as it is,
  // as main's own route went on to the signature. The core rechecks the
  // document, and a vault still locked refuses the signature (-32603 "Vault
  // is locked", as the reference's signer did).
  async function unlockAsk(entry, prompt, shown) {
    const decision = await unlockPrompt(entry, prompt, shown.view);
    const done = unapproved(entry, prompt, decision);
    if (done) return done;
    const id = typeof decision.prompt === 'string' ? decision.prompt : prompt;
    return { prompt: id, handle: decision.handle, approve: true, choices: {}, world: await worldFor(entry.context, entry.method) };
  }

  /**
   * The send's prompt (APB-4c), and main's answer for its decision. A
   * vault account's prompt asks for the vault unlocked first, as main's own
   * route did. "Always allow" and the fee's
   * confirmation are picked only where the core offers them. The fee the
   * prompt showed, and the tick, are kept for the `{ send }` the approve
   * leads to.
   */
  async function sendAsk(entry, prompt, shown) {
    const { context } = entry;
    const { account } = shown.view;
    if (account.type === 'mnemonic' && !(await vaultOpen())) {
      const unlock = await unlockPrompt(entry, prompt, { account, reason: 'send' });
      const done = unapproved(entry, prompt, unlock);
      if (done?.busy) return done;
      if (done) {
        entry.override = { ...UNLOCK_CANCELLED };
        return { prompt, closed: 'cancelled' };
      }
    }
    const { offered } = shown;
    const decision = await context.prompt({
      kind: 'eth.send',
      view: shown.view,
      corePrompt: prompt,
      choices: (raw) =>
        Object.keys(raw).every((name) => SEND_CHOICES.includes(name)) &&
        SEND_CHOICES.every((name) => raw[name] === undefined || typeof raw[name] === 'boolean') &&
        SEND_CHOICES.every((name) => offered[name].has(raw[name] === true))
          ? { alwaysAllow: raw.alwaysAllow === true, feeAcknowledged: raw.feeAcknowledged === true }
          : null,
    });
    const done = unapproved(entry, prompt, decision);
    if (done) return done;
    const id = typeof decision.prompt === 'string' ? decision.prompt : prompt;
    if (decision.from !== 'approvals') return { prompt: id, closed: 'cancelled' };
    // Name-revalidated: once the user has approved, the document must still
    // hold its key, or the core mints nothing. No keyless answer is set on
    // the record (`nameHolds`' option), as on main's own route: a refusal
    // answers 4100 itself, and once a send that passed main's gate has gone
    // out, its hash is the page's even if the name moves after it.
    if (!(await sendHolds(context))) {
      entry.override = { ...NO_ADDRESS };
      return { prompt: id, closed: 'cancelled' };
    }
    entry.approved = decision.handle;
    entry.approvedFee = shown.view.fee;
    entry.approvedSafe = shown.safe ?? null;
    entry.remember = decision.choices.alwaysAllow === true;
    return {
      prompt: id,
      handle: decision.handle,
      approve: true,
      choices: {
        alwaysAllow: decision.choices.alwaysAllow === true,
        feeAcknowledged: decision.choices.feeAcknowledged === true,
      },
      world: await worldFor(context, entry.method),
    };
  }

  // The prompt main opens for a core's request of `kind`, its view checked:
  // the view as main shows it, and the user's prompt for it.
  function askFor(entry, prompt, { kind, view, choices }) {
    const { method } = entry;
    if (kind === 'eth.connect' && method === 'eth_requestAccounts') {
      const shown = connectShown(view, choices);
      return { shown, user: () => connectAsk(entry, prompt, shown) };
    }
    if (kind === 'eth.sign' && SIGN_KINDS[method]) {
      const shown = signShown(view, choices, method);
      return { shown, user: () => signAsk(entry, prompt, shown) };
    }
    if (kind === 'eth.send' && method === SEND_METHOD) {
      const shown = sendShown(view, choices);
      return { shown, user: () => sendAsk(entry, prompt, shown) };
    }
    if (kind === 'vault.unlock' && UNLOCK_REASONS[method]) {
      const shown = unlockShown(view, choices, method);
      return { shown, user: () => unlockAsk(entry, prompt, shown) };
    }
    throw invalid();
  }

  /**
   * A Safe's send prompt opens only while the Safe and the owners main's
   * record lists are each one account the core reads (safe-accounts.js):
   * the core proposes and signs by the first record at each index, and
   * main's own check before `safe.propose` (core-sends.js) comes only after
   * the user approved (Codex's ninth look at #1566). Otherwise the page
   * gets the refusal, the core a closed prompt, and nothing is shown,
   * minted or proposed. Null for a Safe whose accounts hold.
   */
  async function safeRefusal(entry, prompt, safeIndex) {
    try {
      await checkSafeAccounts(safeIndex);
      return null;
    } catch (err) {
      entry.override = failure(err).error;
      return { prompt, closed: 'cancelled' };
    }
  }

  async function approvalRequest(params, { signal, generation } = {}) {
    const entry = runningFor(params, generation, PROMPT_KEYS);
    const { prompt } = params;
    if (typeof prompt !== 'string' || !PROMPT_ID.test(prompt)) throw invalid();
    const { shown, user } = askFor(entry, prompt, params);
    if (signal?.aborted) return { prompt, closed: 'cancelled' };
    const { context } = entry;
    // Custody read again as the prompt arrives (A7-9): the Agent's sheet
    // answers only a request the Agent held both then and when main sent it.
    const ask = sheetAnswers(entry, params.kind) ? () => sheetAsk(entry, prompt, params.kind, shown, user) : user;
    // No overall deadline while main answers its prompt.
    const release = entry.client.holdWatchdog?.(entry.generation, entry.id) || (() => {});
    const onAbort = () => context.cancelPrompt(prompt);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // A Safe's send: its accounts checked before either prompt, the
      // user's or the Agent's sheet.
      if (params.kind === 'eth.send' && shown.safe) {
        const refused = await safeRefusal(entry, prompt, shown.view.account.index);
        if (refused) return refused;
        if (signal?.aborted) return { prompt, closed: 'cancelled' };
      }
      return await ask();
    } finally {
      signal?.removeEventListener('abort', onAbort);
      release();
    }
  }

  // Main's recheck, answered from what main holds now, with nothing
  // awaited: the request still open, its document current and holding its
  // key. A bound document's name is the core's to check, before and after
  // its first recheck, and its last recheck follows that lookup (APR-5f).
  // The registry's one handler: a Swarm request's too, on the shared one.
  async function approvalRecheck(params, { generation } = {}) {
    return running.recheck(params, { generation });
  }

  // The chain the page asked for, as main's own switch read it.
  function askedChain(params) {
    const first = Array.isArray(params) || isPlainObject(params) ? params[0] : undefined;
    const raw = isPlainObject(first) ? first.chainId : undefined;
    return typeof raw === 'string' || typeof raw === 'number' ? parseInt(raw, 16) : NaN;
  }

  function windowChainOf(windowId) {
    return positive(read(() => selectedChainOf(windowId), null)) || FALLBACK_CHAIN_ID;
  }

  async function selectChain(params, { generation } = {}) {
    const entry = runningFor(params, generation, SELECT_KEYS);
    if (entry.method !== 'wallet_switchEthereumChain') throw invalid();
    const chainId = params.chain_id;
    // The chain the page asked for, which main's registry knows and has a
    // source for, and an onchain app's own: nothing else is selected.
    if (!positive(chainId) || chainId !== askedChain(entry.params)) throw invalid();
    if (!read(() => networks()?.[chainId], null) || !read(() => isChainAvailable(chainId), false)) throw invalid();
    const { context } = entry;
    const { requester } = context;
    const pinned = positive(requester.chain);
    if (pinned && chainId !== pinned) throw invalid();
    if (context.signal.aborted || !context.isCurrent()) throw invalid();
    // The core checked a bound name after main's recheck (APR-5f); the key
    // held at the effect itself.
    if (!context.holdsKey()) {
      entry.override = { ...NO_ADDRESS };
      throw invalid();
    }
    const previous = windowChainOf(requester.window);
    selectChainForPage(requester.window, chainId);
    // The chain changed for every other page of the window too, but the
    // onchain apps.
    const others =
      previous === chainId
        ? []
        : context
          .liveDocuments()
          .filter(
            (doc) =>
              doc.window === requester.window &&
              !doc.chain &&
              !(doc.guest === requester.guest && doc.navigation === requester.navigation)
          );
    // In the window's order with the chain switcher's events (PRQ-6), and
    // before the page's answer, as main's own switch sent them.
    await context.inChainOrder(requester.window, async () => {
      if (!pinned) await context.sendEvent(requester, 'chainChanged', hex(chainId));
      for (const doc of others) await context.sendEvent(doc, 'chainChanged', hex(chainId));
    });
    return {};
  }

  /**
   * Serve the core's requests about the page requests main relays, and the
   * core's recheck for every request on the relay's registry (window.swarm's
   * on the core's backend too, page-swarm-core.js).
   */
  function attach(client) {
    client.handle('approval.request', approvalRequest);
    client.handle('approval.recheck', approvalRecheck);
    client.handle('eip1193.select_chain', selectChain);
  }

  return {
    request,
    attach,
    worldFor,
    approvalRequest,
    approvalRecheck,
    selectChain,
    running: () => running.size('eip1193'),
  };
}

let shared = null;

/**
 * Main's relay, shared by the page dispatchers and the core's client, on
 * main's one registry of the core's page requests (page-core-requests.js),
 * whose `approval.recheck` it serves for window.swarm's too.
 */
function getEip1193Relay() {
  if (!shared) shared = createEip1193Relay({ coreRequests: getCoreRequests() });
  return shared;
}

/** core-process.js: serve the core's requests before anything is sent. */
function attachEip1193(client) {
  getEip1193Relay().attach(client);
}

module.exports = {
  createEip1193Relay,
  getEip1193Relay,
  attachEip1193,
  setAgentPromptRoute,
  connectShown,
  signShown,
  unlockShown,
  sendShown,
};
