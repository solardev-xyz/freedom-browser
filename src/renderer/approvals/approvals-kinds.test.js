/**
 * The approvals document's kinds (freedom-core design 0011, "What a prompt
 * shows" and "Rendering a page's data"; APS-2): every view main builds for
 * a dApp prompt fits its kind's closed schema, a view off it does not, and
 * each template renders hostile data in every field a page chooses as
 * literal text, with no element the template doesn't make for the same
 * shape of view. The choices each template sends are the ones main's
 * checkers take. The real document runs these in real Electron
 * (test-e2e/approvals-dapp.spec.js).
 */

const core = require('./approvals-core.js');
const kinds = require('./approvals-kinds.js');

const { checkMessage, KINDS } = kinds;

// --- A small DOM: what the builders use, and nothing that parses markup ----

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = '';
    this.children = [];
    this.text = '';
    this.listeners = {};
    this.checked = false;
    this.disabled = false;
    this.value = '';
  }

  set textContent(value) {
    this.text = String(value);
    this.children = [];
  }

  get textContent() {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  /** Every node under this one, this one first. */
  all() {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}

const doc = { createElement: (tag) => new Node(tag) };

function render(kind, view) {
  const body = new Node('div');
  const form = KINDS[kind].render(view, core.createBuilders(doc), body);
  return { body, form, heading: KINDS[kind].heading(view), approve: KINDS[kind].approve(view) };
}

const shape = (node) => node.all().map((n) => `${n.tagName}.${n.className}`);
const inputs = (body, type) => body.all().filter((n) => n.tagName === 'INPUT' && n.type === type);

// --- Views as main builds them ------------------------------------------------

const ADDRESS = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const SAFE = '0x3333333333333333333333333333333333333333';
const ACCOUNT = { index: 0, name: 'Main Wallet', address: ADDRESS, type: 'mnemonic' };
const CHAIN = { id: 100, name: 'Gnosis Chain' };
const message = (kind, view) => ({
  handle: 'a'.repeat(64),
  revision: 1,
  guest: kind.startsWith('wallet.') ? null : 4,
  kind,
  site: { key: 'bzz://x', label: 'bzz://x' },
  view,
});

const TYPED_VIEW = {
  types: {
    EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }],
    Mail: [{ name: 'from', type: 'string' }, { name: 'contents', type: 'string' }, { name: 'tags', type: 'string[]' }],
  },
  domain: { name: 'Ether Mail', chainId: '0x64' },
  primary_type: 'Mail',
  message: { from: 'Alice', contents: 'Hello', tags: ['a', 'b'] },
  ignored: [],
  named_type: 'match',
  chain: 'match',
};

const IDENTITY = { id: 'bee-wallet', mode: 'bee-wallet', label: 'Ant wallet', owner: OTHER, shared: true, stored: true, unavailable: false };
const NEW_IDENTITY = { id: 'app-scoped:3', mode: 'app-scoped', label: 'App identity 3', owner: SAFE, shared: false, stored: false, unavailable: false };

const VIEWS = {
  'eth.connect': {
    accounts: [ACCOUNT, { index: 1000, name: 'Team Safe', address: SAFE, type: 'safe' }],
    defaultIndex: 0,
    chain: CHAIN,
  },
  'eth.sign:personal': { method: 'personal_sign', account: ACCOUNT, chain: CHAIN, message: { hex: '0x48656c6c6f', rawHash: false } },
  'eth.sign:typed': {
    method: 'eth_signTypedData_v4',
    account: ACCOUNT,
    chain: CHAIN,
    typedData: { hash: `0x${'b'.repeat(64)}`, view: TYPED_VIEW, warnings: [] },
    chains: {},
  },
  'eth.send': {
    account: ACCOUNT,
    chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
    tx: { to: OTHER, value: '1500000000000000000', data: '0x' },
    fee: { gasLimit: '21000', maxFeePerGas: '1000000000', maxPriorityFeePerGas: '1000000', estimate: '21000000000000' },
    feeCheck: { maxCost: '21000000000000', comparable: true, ratio: '1.0', above: false, oneEndpoint: false, basis: 'header', autoApprove: true },
    feeAskAgain: false,
    alwaysAllow: false,
  },
  'vault.unlock': { account: ACCOUNT, reason: 'sign' },
  'swarm.connect': {},
  'swarm.publish:files': { method: 'swarm_publishFiles', kind: 'files', count: 5, size: 2048, paths: ['index.html', 'a.css', 'b.js'] },
  'swarm.publish:data': { method: 'swarm_publishData', kind: 'data', size: 12, contentType: 'text/plain', name: 'note.txt' },
  'swarm.publish:chunk': { method: 'swarm_publishChunk', kind: 'chunk', size: 4096 },
  'swarm.publish:soc': {
    method: 'swarm_publishSingleOwnerChunk',
    kind: 'soc',
    size: 5,
    owner: OTHER,
  },
  'swarm.messaging': { method: 'swarm_sendPss', grantMode: false, topic: 'chat', size: 64 },
  // #1187: main's own check of an ACT request (describeActRequest).
  'swarm.act': {
    method: 'swarm_openAct',
    publisher: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
    address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
    granted: false,
    reference: 'a1'.repeat(32),
    historyAddress: 'b2'.repeat(32),
    timestamp: 1767225600,
    path: 'docs/readme.txt',
  },
  // #1416's three modes; an add's batch is the core's description (freedom-core #681).
  'swarm.storage:grant': { method: 'swarm_getStorageOwner', grantMode: true },
  'swarm.storage:sign-in': { method: 'swarm_signIn', grantMode: false },
  'swarm.storage:add': {
    method: 'swarm_addBatch',
    grantMode: false,
    batch: {
      batchId: 'a7'.repeat(32),
      owner: OTHER,
      depth: 20,
      bucketDepth: 16,
      immutable: true,
      capacityBytes: 44700000,
      expiresAt: '2027-03-01T12:00:00.000Z',
      relay: 'wss://relay.example/chunks/stream',
      relayHost: 'relay.example',
      verified: true,
      addedBefore: false,
    },
  },
  'swarm.feed': {
    method: 'swarm_writeSingleOwnerChunk',
    mode: 'signing',
    identifier: 'c'.repeat(64),
    identities: [IDENTITY],
    newIdentity: NEW_IDENTITY,
    activeIdentityId: 'app-scoped:3',
  },
  'swarm.manifest': {
    model: {
      origin: 'bzz://x',
      name: 'Notes',
      description: 'Keeps notes',
      changed: [{ key: 'publish', label: 'Publish', detail: 'Publish through your node', why: 'To save notes' }],
      removed: [{ key: 'messaging', label: 'Messaging' }],
      createsIdentity: true,
      preservedIdentity: false,
      isUpdate: true,
    },
  },
  'radicle.connect': {},
  'radicle.node': { method: 'radicle_seed', rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5' },
  'radicle.sign:grant': { mode: 'grant', method: 'radicle_getIdentity' },
  'radicle.sign:write': {
    mode: 'write',
    method: 'radicle_createIssue',
    rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5',
    title: 'Bug',
    description: 'Steps',
    labels: ['ui'],
    agentHeld: false,
    alwaysAllow: false,
  },
};

// The Safe signing boards (APS-3b), as `main/approvals/safe-boards.js` builds them.
const BOARD = {
  safe: { index: 1000, name: 'Team Safe', address: SAFE },
  threshold: 2,
  collected: 1,
  owners: [
    { index: 0, name: 'Main Wallet', address: ADDRESS, type: 'mnemonic', signed: true },
    { index: 5, name: 'Ledger 1', address: OTHER, type: 'ledger', signed: false },
    { index: 6, name: '', address: null, type: 'remote', signed: false },
  ],
  notes: [{ owner: 5, note: 'declined', message: null }],
  step: 'collect',
  error: null,
};
const SEND_BOARD = {
  ...BOARD,
  chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
  tx: { to: OTHER, value: '400000000000000000', data: '0x' },
  transfer: null,
  executor: { index: 0, name: 'Main Wallet', address: ADDRESS },
};
Object.assign(VIEWS, {
  'eth.safe_message': { ...BOARD, method: 'personal_sign' },
  'eth.safe_send': SEND_BOARD,
  'wallet.safe_board': SEND_BOARD,
  'wallet.vault_unlock': { reason: 'send' },
});
const kindOf = (name) => name.split(':')[0];

// --- Hostile data: what a page may put in every field it chooses -----------------

const cp = (code) => String.fromCodePoint(code);
const HOSTILE = [
  '<script>window.__xss=1</script>',
  '<img src=x onerror="window.__xss=1">',
  '<svg onload="window.__xss=1">',
  'javascript:alert(1)',
  'data:text/html,<b>x</b>',
  '</style><style>*{display:none}</style>',
  `rev${cp(0x202e)}erse ${cp(0x2066)}iso${cp(0x2069)} zero${cp(0x200b)}width`,
].join(' ');

const hostileViews = {
  'eth.sign:personal': {
    ...VIEWS['eth.sign:personal'],
    message: { hex: `0x${Buffer.from(HOSTILE, 'utf8').toString('hex')}`, rawHash: false },
  },
  'eth.sign:typed': {
    ...VIEWS['eth.sign:typed'],
    typedData: {
      ...VIEWS['eth.sign:typed'].typedData,
      view: {
        ...TYPED_VIEW,
        domain: { name: HOSTILE, chainId: '0x64' },
        primary_type: 'Mail',
        message: { from: HOSTILE, contents: HOSTILE.repeat(3), tags: [HOSTILE, HOSTILE] },
        ignored: [HOSTILE],
      },
    },
  },
  'eth.send': { ...VIEWS['eth.send'], tx: { ...VIEWS['eth.send'].tx, data: `0x${Buffer.from(HOSTILE, 'utf8').toString('hex')}` } },
  'swarm.publish:files': { ...VIEWS['swarm.publish:files'], paths: [HOSTILE.slice(0, 100), HOSTILE.slice(100, 200), 'x'] },
  'swarm.publish:data': { ...VIEWS['swarm.publish:data'], contentType: HOSTILE.slice(0, 256), name: HOSTILE.slice(0, 256) },
  'swarm.messaging': { ...VIEWS['swarm.messaging'], topic: HOSTILE.slice(0, 256) },
  'swarm.act': { ...VIEWS['swarm.act'], path: HOSTILE.slice(0, 300) },
  // The relay the page named: its host is shown, its whole text never.
  'swarm.storage:add': {
    ...VIEWS['swarm.storage:add'],
    batch: { ...VIEWS['swarm.storage:add'].batch, relay: HOSTILE, relayHost: HOSTILE.slice(0, 300) },
  },
  'swarm.feed': {
    ...VIEWS['swarm.feed'],
    method: 'swarm_updateFeed',
    mode: 'feeds',
    name: HOSTILE.slice(0, 64),
    identifier: undefined,
  },
  'swarm.manifest': {
    model: {
      ...VIEWS['swarm.manifest'].model,
      name: HOSTILE.slice(0, 32),
      description: HOSTILE.slice(0, 160),
      changed: [{ ...VIEWS['swarm.manifest'].model.changed[0], why: HOSTILE.slice(0, 140) }],
    },
  },
  'radicle.sign:write': {
    ...VIEWS['radicle.sign:write'],
    title: HOSTILE.slice(0, 200),
    description: HOSTILE.repeat(20),
    labels: [HOSTILE.slice(0, 100)],
  },
};
// A board: the page's transaction data, and every text field a name or a
// message can fill.
const hostileBoard = (view) => ({
  ...view,
  safe: { ...view.safe, name: HOSTILE.slice(0, 256) },
  owners: view.owners.map((owner) => ({ ...owner, name: HOSTILE.slice(0, 256) })),
  notes: [{ owner: 5, note: 'failed', message: HOSTILE.slice(0, 300) }],
});
Object.assign(hostileViews, {
  'eth.safe_message': hostileBoard(VIEWS['eth.safe_message']),
  'eth.safe_send': {
    ...hostileBoard(SEND_BOARD),
    tx: { ...SEND_BOARD.tx, data: `0x${Buffer.from(HOSTILE, 'utf8').toString('hex')}` },
    step: 'retry',
    error: { code: 'failed', message: HOSTILE.slice(0, 300) },
  },
});
// `undefined` marks a field the hostile view leaves out.
for (const view of Object.values(hostileViews)) {
  for (const key of Object.keys(view)) if (view[key] === undefined) delete view[key];
}

// The same view with plain words where the page's hostile data was: the
// shape the template must keep.
function plainOf(value) {
  if (typeof value === 'string') {
    if (value.startsWith('0x') && Buffer.from(value.slice(2), 'hex').toString('utf8').includes('<script')) {
      return `0x${Buffer.from('plain words', 'utf8').toString('hex')}`;
    }
    return value.includes('<script') || value.includes('onerror') || value.includes(cp(0x202e)) ? 'plain words' : value;
  }
  if (Array.isArray(value)) return value.map(plainOf);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainOf(v)]));
  return value;
}

describe('every view main builds fits its kind\'s schema', () => {
  test.each(Object.keys(VIEWS))('%s', (name) => {
    expect(checkMessage(message(kindOf(name), VIEWS[name])).valid).toBe(true);
  });

  test.each(Object.keys(hostileViews))('%s, with a page\'s hostile data', (name) => {
    expect(checkMessage(message(kindOf(name), hostileViews[name])).valid).toBe(true);
  });

  test('the dApp kinds, the wallet\'s own, and the Safe boards (APS-3b)', () => {
    expect(Object.keys(KINDS).sort()).toEqual(
      [
        'eth.connect',
        'eth.safe_message',
        'eth.safe_send',
        'eth.send',
        'eth.sign',
        'radicle.connect',
        'radicle.node',
        'radicle.sign',
        'swarm.act',
        'swarm.connect',
        'swarm.feed',
        'swarm.manifest',
        'swarm.messaging',
        'swarm.publish',
        'swarm.storage',
        'test.prompt',
        'vault.unlock',
        'wallet.executor_send',
        'wallet.safe_activate',
        'wallet.account_remove',
        'wallet.intent_close',
        'wallet.intent_replace',
        'wallet.intent_resend',
        'wallet.safe_board',
        'wallet.safe_send',
        'wallet.send',
        'wallet.vault_unlock',
        'wallet.x402_payment',
        'wallet.sign_in',
        'wallet.swarm_storage',
        'wallet.swarm_credit',
      ].sort()
    );
  });
});

describe('a view off its schema shows the error, and can only be rejected', () => {
  const off = {
    'eth.connect': { ...VIEWS['eth.connect'], extra: 1 },
    'eth.sign': { ...VIEWS['eth.sign:personal'], message: { hex: '0x123', rawHash: false } },
    'eth.send': { ...VIEWS['eth.send'], tx: { ...VIEWS['eth.send'].tx, to: 'javascript:alert(1)' } },
    'vault.unlock': { reason: 'export' },
    'swarm.connect': { href: 'https://example.com' },
    'swarm.publish': { ...VIEWS['swarm.publish:files'], paths: ['a', 'b', 'c', 'd'] },
    'swarm.messaging': { ...VIEWS['swarm.messaging'], topic: 'x'.repeat(257) },
    'swarm.act': { ...VIEWS['swarm.act'], publisher: `04${'ab'.repeat(64)}` },
    'swarm.storage': { ...VIEWS['swarm.storage:add'], batch: { ...VIEWS['swarm.storage:add'].batch, extra: 1 } },
    'swarm.feed': { ...VIEWS['swarm.feed'], identities: [{ ...IDENTITY, style: 'color:red' }] },
    'swarm.manifest': { model: { ...VIEWS['swarm.manifest'].model, name: 'x'.repeat(33) } },
    'radicle.connect': { url: 'x' },
    'radicle.node': { method: 'radicle_seed', rid: 'rad:<img>' },
    'radicle.sign': { ...VIEWS['radicle.sign:write'], method: 'radicle_deleteRepo' },
  };
  test.each(Object.keys(off))('%s', (kind) => {
    expect(checkMessage(message(kind, off[kind]))).toEqual({ handle: 'a'.repeat(64), revision: 1, kind: null, site: null, view: null, valid: false });
  });
});

describe('hostile data shows as literal text and adds no element', () => {
  test.each(Object.keys(hostileViews))('%s', (name) => {
    const kind = kindOf(name);
    const benign = render(kind, plainOf(hostileViews[name]));
    expect(checkMessage(message(kind, plainOf(hostileViews[name]))).valid).toBe(true);
    const hostile = render(kind, hostileViews[name]);
    const text = hostile.body.textContent;
    // Nothing a value names becomes an element; every element is the
    // template's own.
    const tags = new Set(hostile.body.all().map((n) => n.tagName));
    for (const tag of ['SCRIPT', 'IMG', 'SVG', 'STYLE', 'A', 'IFRAME', 'FORM', 'OBJECT']) expect(tags.has(tag)).toBe(false);
    for (const node of hostile.body.all()) expect(node.className).toMatch(/^[a-z -]*$/);
    // The markup is there as text; the bidi controls as escapes.
    if (!name.startsWith('eth.send')) {
      expect(text).toContain('<img src=x onerror=');
      expect(text).not.toContain(cp(0x202e));
      expect(text).not.toContain(cp(0x200b));
    }
    if (name === 'eth.sign:personal' || name === 'eth.sign:typed' || name === 'radicle.sign:write') {
      expect(text).toContain(`${String.fromCharCode(92)}u{202E}`);
    }
    // Same shape of view, same elements, but for a long value's full-text box.
    const strip = (list) => list.filter((entry) => entry !== 'DIV.field-full');
    expect(strip(shape(hostile.body))).toEqual(strip(shape(benign.body)));
  });

  test('a transaction\'s data is shown as hex, cut with its whole text below', () => {
    const { body } = render('eth.send', hostileViews['eth.send']);
    const full = body.all().find((n) => n.className === 'field-full');
    expect(full.textContent).toBe(hostileViews['eth.send'].tx.data);
  });
});

describe('what each template shows and sends', () => {
  test('eth.connect: the account picked, as main checks it', () => {
    const { body, form, heading, approve } = render('eth.connect', VIEWS['eth.connect']);
    expect([heading, approve]).toEqual(['Connect', 'Connect']);
    const radios = inputs(body, 'radio');
    expect(radios.map((r) => r.checked)).toEqual([true, false]);
    expect(form.choices()).toEqual({ walletIndex: 0 });
    radios[0].checked = false;
    radios[1].checked = true;
    expect(form.choices()).toEqual({ walletIndex: 1000 });
    expect(body.textContent).toContain('Multi-owner account');
    // No account: nothing to approve.
    expect(render('eth.connect', { ...VIEWS['eth.connect'], accounts: [], defaultIndex: null }).form.choices()).toBeNull();
  });

  test('eth.sign: a message as text when it is UTF-8, else as hex; a raw hash warned; "always allow"', () => {
    const plain = render('eth.sign', VIEWS['eth.sign:personal']);
    expect(plain.body.textContent).toContain('Hello');
    expect(plain.form.choices()).toEqual({ alwaysAllow: false });
    inputs(plain.body, 'checkbox')[0].checked = true;
    expect(plain.form.choices()).toEqual({ alwaysAllow: true });
    const raw = render('eth.sign', { ...VIEWS['eth.sign:personal'], message: { hex: `0x${'ab'.repeat(32)}`, rawHash: true } });
    expect(raw.body.textContent).toContain(`0x${'ab'.repeat(32)}`);
    expect(raw.body.textContent).toContain("You're signing a raw 32-byte value");
    const bytes = render('eth.sign', { ...VIEWS['eth.sign:personal'], message: { hex: '0xff00', rawHash: false } });
    expect(bytes.body.textContent).toContain('0xff00');
  });

  test('eth.sign: typed data as the core\'s view, its ignored fields and its warnings', () => {
    const typed = render('eth.sign', {
      ...VIEWS['eth.sign:typed'],
      typedData: {
        ...VIEWS['eth.sign:typed'].typedData,
        view: { ...TYPED_VIEW, ignored: ['extra'] },
        warnings: ['chain-mismatch', 'chain-absent'],
      },
      chains: { 1: { name: 'Ethereum' } },
      chain: { id: 1, name: 'Ethereum' },
    });
    const text = typed.body.textContent;
    expect(text).toContain('Domain:\n  name: Ether Mail\n  chainId: 100\n\nMail:\n  from: Alice\n  contents: Hello\n  tags (string[]):\n    [0]: a\n    [1]: b');
    expect(text).toContain("The site also sent this field, which isn't signed");
    expect(text).toContain('This data is for chain 100, but the site is on Ethereum (chain 1).');
    expect(text).toContain('This data names no chain.');
  });

  // The panel turns main's hex back into what it shows (freedom-core #88):
  // text only when the bytes are well-formed UTF-8, hex otherwise; hex that
  // isn't whole bytes is off the schema.
  test('eth.sign: a message is text only when its bytes are well-formed UTF-8; its hex must be whole bytes', () => {
    const personal = (hex) => ({ ...VIEWS['eth.sign:personal'], message: { hex, rawHash: false } });
    expect(render('eth.sign', personal('0x68c3a9')).body.textContent).toContain('hé');
    // An empty message: valid, shown as (empty) text, not as bytes.
    expect(checkMessage(message('eth.sign', personal('0x'))).valid).toBe(true);
    const empty = render('eth.sign', personal('0x')).body.textContent;
    expect(empty).toContain('Text');
    expect(empty).not.toContain('Bytes');
    for (const hex of ['0xfffefd00', '0xc3']) {
      const shown = render('eth.sign', personal(hex)).body.textContent;
      expect(shown).toContain(hex);
      expect(shown).toContain('Bytes');
    }
    for (const bad of ['0x0', '0x41zz42', 'ab']) {
      expect(checkMessage(message('eth.sign', personal(bad))).valid).toBe(false);
    }
    expect(checkMessage(message('eth.sign', personal('0xABcd'))).valid).toBe(true);
  });

  // Every value of the core's view whole: structs and arrays nested, empty
  // ones said so, the domain first and its chainId in decimal.
  test('eth.sign: typed data nests arrays and structs, says what is empty, and shows a chainId past 2^53 exactly', () => {
    const typedOf = (view, warnings = []) => ({
      ...VIEWS['eth.sign:typed'],
      typedData: { ...VIEWS['eth.sign:typed'].typedData, view, warnings },
    });
    const nested = {
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'salt', type: 'bytes32' },
        ],
        Item: [{ name: 'id', type: 'uint32' }, { name: 'tags', type: 'string[]' }],
        E: [],
        M: [
          { name: 'items', type: 'Item[]' },
          { name: 'nested', type: 'uint256[][]' },
          { name: 'none', type: 'address[]' },
          { name: 'empty', type: 'E' },
          { name: 'flag', type: 'bool' },
          { name: 'raw', type: 'bytes' },
        ],
      },
      domain: { name: 'Arr', chainId: '0x20000000000000', salt: '0x' + '11'.repeat(32) },
      primary_type: 'M',
      message: {
        items: [{ id: '1', tags: ['a', 'b'] }, { id: '2', tags: [] }],
        nested: [['1'], [], ['2', '3']],
        none: [],
        empty: {},
        flag: false,
        raw: '0xabcd',
      },
      ignored: [],
      named_type: 'match',
      chain: 'match',
    };
    expect(render('eth.sign', typedOf(nested)).body.textContent).toContain(
      [
        'Domain:',
        '  name: Arr',
        '  chainId: 9007199254740992',
        `  salt: 0x${'11'.repeat(32)}`,
        '',
        'M:',
        '  items (Item[]):',
        '    [0]:',
        '      id: 1',
        '      tags (string[]):',
        '        [0]: a',
        '        [1]: b',
        '    [1]:',
        '      id: 2',
        '      tags (string[]): (empty)',
        '  nested (uint256[][]):',
        '    [0]:',
        '      [0]: 1',
        '    [1]: (empty)',
        '    [2]:',
        '      [0]: 2',
        '      [1]: 3',
        '  none (address[]): (empty)',
        '  empty (E):',
        '    (no fields)',
        '  flag: false',
        '  raw: 0xabcd',
      ].join('\n')
    );
    // 2^53 + 1, which a Number can't hold: its exact digits, never 2^53.
    const past = render('eth.sign', typedOf({ ...nested, domain: { ...nested.domain, chainId: '0x20000000000001' } })).body.textContent;
    expect(past).toContain('  chainId: 9007199254740993\n');
    expect(past).not.toContain('9007199254740992');
    // An empty domain and a struct with no fields.
    const bare = { ...nested, types: { EIP712Domain: [], M: [] }, domain: {}, message: {} };
    expect(render('eth.sign', typedOf(bare)).body.textContent).toContain('Domain:\n  (empty)\n\nM:\n  (no fields)');
    // A warning the panel doesn't know shows nothing; a chain with no name is its id.
    const unnamed = render('eth.sign', { ...typedOf({ ...nested, domain: { chainId: '0x9' } }, ['chain-mismatch', 'unknown']), chains: {} });
    expect(unnamed.body.textContent).toContain(`This data is for chain 9, but the site is on`);
    expect(unnamed.body.textContent).not.toContain('unknown');
  });

  // A named primaryType is the type signed, or refused (cored 0.40.0,
  // deviation `named-primary`): the core's view never says `mismatch`, and
  // its prompt never warns 'named-type'. A view that does is off its schema.
  test("eth.sign: typed data whose view says named_type mismatch, or warns 'named-type', is off its schema", () => {
    const typed = (view, warnings) => ({
      ...VIEWS['eth.sign:typed'],
      typedData: { ...VIEWS['eth.sign:typed'].typedData, view, warnings },
    });
    expect(checkMessage(message('eth.sign', typed({ ...TYPED_VIEW, named_type: 'unknown' }, []))).valid).toBe(true);
    expect(checkMessage(message('eth.sign', typed({ ...TYPED_VIEW, named_type: 'mismatch' }, []))).valid).toBe(false);
    expect(checkMessage(message('eth.sign', typed(TYPED_VIEW, ['named-type']))).valid).toBe(false);
    expect(checkMessage(message('eth.sign', typed(TYPED_VIEW, ['chain-mismatch', 'chain-absent']))).valid).toBe(true);
  });

  test('eth.send: the fee, its check, and the second press a fee above the threshold needs', () => {
    const plain = render('eth.send', VIEWS['eth.send']);
    expect(plain.approve).toBe('Confirm');
    expect(plain.body.textContent).toContain('1.5 xDAI');
    expect(plain.body.textContent).toContain('~0.000021 xDAI');
    expect(plain.body.textContent).toContain('Up to 0.000021 xDAI');
    expect(plain.body.textContent).toContain("About 1.0× today's network fee");
    expect(inputs(plain.body, 'checkbox')).toEqual([]);
    expect(plain.form.choices()).toEqual({ alwaysAllow: false, feeAcknowledged: false });
    const above = { ...VIEWS['eth.send'].feeCheck, ratio: '4.2', above: true, autoApprove: false };
    const first = render('eth.send', { ...VIEWS['eth.send'], feeCheck: above, alwaysAllow: true, tx: { ...VIEWS['eth.send'].tx, data: '0xa9059cbb' } });
    expect(first.body.textContent).toContain("This network fee is 4.2× today's network fee.");
    expect(first.body.textContent).toContain('This transaction interacts with a smart contract.');
    // The first press asks main again; the prompt it shows again takes the second.
    expect(first.form.choices()).toEqual({ alwaysAllow: false, feeAcknowledged: false });
    const again = render('eth.send', { ...VIEWS['eth.send'], feeCheck: { ...above, askAgain: true }, feeAskAgain: true });
    expect(again.approve).toBe('Send anyway');
    expect(again.body.textContent).toContain('Check the fee, then press Send anyway to pay it.');
    expect(again.form.choices()).toEqual({ alwaysAllow: false, feeAcknowledged: true });
    // No quote: the approval asks for it again.
    const noFee = render('eth.send', { ...VIEWS['eth.send'], fee: null, feeCheck: null });
    expect(noFee.approve).toBe('Try again');
    expect(noFee.form.choices()).toEqual({});
    // A Safe's executor pays.
    expect(render('eth.send', { ...VIEWS['eth.send'], fee: { paidBy: 'executor' }, feeCheck: null }).body.textContent).toContain(
      'Paid by an owner account'
    );
  });

  // Design 0016, C1 (SAFE-3's PR 7): a Safe's send on the core's Safe
  // backend shows the SafeTx the core built by its nonce (the plan's [U]
  // #15), and only that of it.
  test("eth.send: a Safe's send on the core shows its SafeTx's nonce, \"Safe transaction #N\"", () => {
    const safe = { ...VIEWS['eth.send'], account: { ...ACCOUNT, type: 'safe' }, fee: { paidBy: 'executor' }, feeCheck: null };
    const view = { ...safe, safeTx: { nonce: 7 } };
    expect(checkMessage(message('eth.send', view)).valid).toBe(true);
    const shown = render('eth.send', view);
    const texts = shown.body.children.map((child) => child.textContent);
    expect(texts.join('\n')).toContain('#7');
    expect(texts.join('\n')).toContain('Safe transaction');
    expect(shown.form.choices()).toEqual({ alwaysAllow: false, feeAcknowledged: false });
    // Without it, as before; anything else of the SafeTx is refused.
    expect(render('eth.send', safe).body.textContent).not.toContain('Safe transaction');
    for (const safeTx of [{ nonce: -1 }, { nonce: '7' }, { nonce: 7, to: ACCOUNT.address }, {}, null]) {
      expect(checkMessage(message('eth.send', { ...safe, safeTx })).valid).toBe(false);
    }
    expect(checkMessage(message('eth.send', { ...view, safeTxHash: '0x' + 'ab'.repeat(32) })).valid).toBe(false);
  });

  // Design 0012, PHN-2 ("A phone payment's rule"): a phone send's "Always
  // allow" is saved only once its payment shows as the one confirmed, and
  // the prompt says so under the box, for a phone's send alone.
  test('eth.send: a phone\'s "Always allow" says when it is saved; no other account\'s does', () => {
    const NOTE =
      'On a phone, this is saved only once the network shows the payment as the one you confirmed. ' +
      'If Freedom restarts before then, the site asks again next time.';
    const contract = { ...VIEWS['eth.send'].tx, data: '0xa9059cbb' };
    const send = (type, alwaysAllow) =>
      render('eth.send', { ...VIEWS['eth.send'], account: { ...ACCOUNT, type }, tx: contract, alwaysAllow });
    const phone = send('remote', true);
    const texts = phone.body.children.map((child) => child.textContent);
    const box = texts.indexOf('Always allow this site to call this function without asking');
    expect(box).toBeGreaterThan(-1);
    // Right after the box.
    expect(texts[box + 1]).toBe(NOTE);
    expect(texts.filter((text) => text === NOTE)).toHaveLength(1);
    expect(phone.form.choices()).toEqual({ alwaysAllow: false, feeAcknowledged: false });
    // Not offered, or not a phone: no note.
    expect(send('remote', false).body.textContent).not.toContain(NOTE);
    for (const type of ['mnemonic', 'ledger']) {
      const other = send(type, true);
      expect(inputs(other.body, 'checkbox')).toHaveLength(1);
      expect(other.body.textContent).not.toContain(NOTE);
    }
  });

  // A rule sends only a fee the check lets through: under the box, the
  // prompt says why "Always allow" still asks about this one, in the
  // chrome sidebar's words (lib/wallet/fee-check.js).
  test('eth.send: "Always allow" says it still asks while one source prices the fee, or none compares it', async () => {
    const { FEE_CHECK, alwaysAllowWaits } = await import('../lib/wallet/fee-check.js');
    const contract = { ...VIEWS['eth.send'].tx, data: '0xa9059cbb' };
    const verdict = VIEWS['eth.send'].feeCheck;
    const send = (feeCheck, alwaysAllow = true) =>
      render('eth.send', { ...VIEWS['eth.send'], tx: contract, feeCheck, alwaysAllow });
    const one = { ...verdict, oneEndpoint: true, autoApprove: false };
    const none = { ...verdict, comparable: false, ratio: null, basis: null, autoApprove: false };
    for (const [feeCheck, text] of [
      [one, FEE_CHECK.alwaysAllowOneSource],
      [none, FEE_CHECK.alwaysAllowNotCompared],
    ]) {
      const texts = send(feeCheck).body.children.map((child) => child.textContent);
      const box = texts.indexOf('Always allow this site to call this function without asking');
      expect(texts[box + 1]).toBe(text);
    }
    // A fee the rule can send, one above the threshold, no box, or a
    // device's send (the core asks a Ledger's or a phone's every time,
    // whatever the fee): no note.
    const above = { ...verdict, ratio: '20', above: true, autoApprove: false };
    const device = (type) =>
      render('eth.send', { ...VIEWS['eth.send'], account: { ...ACCOUNT, type }, tx: contract, feeCheck: one, alwaysAllow: true });
    for (const body of [send(verdict).body, send(above).body, send(one, false).body, device('ledger').body, device('remote').body]) {
      expect(body.textContent).not.toContain('Always allow still asks you');
    }
    // The same words as the chrome's sidebar, for every verdict.
    for (const feeCheck of [verdict, one, none, above, { ...one, above: true }, null]) {
      expect(kinds.alwaysAllowWaits(feeCheck)).toBe(alwaysAllowWaits(feeCheck));
    }
  });

  test('vault.unlock: the password, never empty; a wrong one said so', () => {
    const { body, form, approve } = render('vault.unlock', { ...VIEWS['vault.unlock'], failed: true });
    expect(approve).toBe('Unlock');
    expect(body.textContent).toContain('Incorrect password');
    const [field] = inputs(body, 'password');
    expect(form.choices()).toBeNull();
    field.value = 'correct horse';
    expect(form.choices()).toEqual({ password: 'correct horse' });
  });

  test('swarm.publish and swarm.messaging: "always allow" where main offers it', () => {
    const publish = render('swarm.publish', VIEWS['swarm.publish:files']);
    expect(publish.body.textContent).toContain('index.html, a.css, b.js …and 2 more');
    expect(publish.form.choices()).toEqual({ alwaysAllow: false });
    const send = render('swarm.messaging', VIEWS['swarm.messaging']);
    expect(send.heading).toBe('Confirm Message');
    expect(send.form.choices()).toEqual({ alwaysAllow: false });
    const grant = render('swarm.messaging', { method: 'swarm_subscribe', grantMode: true });
    expect(grant.heading).toBe('Messaging Access');
    expect(inputs(grant.body, 'checkbox')).toEqual([]);
    expect(grant.form.choices()).toEqual({});
  });

  // #1187: the publisher, its address, the reference, the history, the
  // timestamp and the path, each as main's check wrote it; "always allow"
  // shows the rule as it stands, and a rejection carries it too.
  test('swarm.act: main\'s canonical request, the rule as it stands, on Open and on Reject', () => {
    const texts = (body) => body.all().map((n) => n.text);
    const shown = render('swarm.act', VIEWS['swarm.act']);
    expect([shown.heading, shown.approve]).toEqual(['Open Shared Content', 'Open']);
    expect(texts(shown.body)).toEqual(
      expect.arrayContaining([
        'Publisher',
        VIEWS['swarm.act'].publisher,
        'Publisher address',
        VIEWS['swarm.act'].address,
        'Reference',
        'a1'.repeat(32),
        'History',
        'b2'.repeat(32),
        'Timestamp',
        '1767225600',
        'Path',
        'docs/readme.txt',
      ])
    );
    for (const label of ['Publisher', 'Reference', 'History', 'Path']) {
      const field = shown.body.all().find((n) => n.className.startsWith('field') && n.children[0]?.text === label);
      expect(field.className).toBe('field page');
    }
    expect(shown.form.choices()).toEqual({ alwaysAllow: false });
    expect(shown.form.rejectChoices()).toEqual({ alwaysAllow: false });
    // Granted: ticked, and unticking it is the choice either way.
    const granted = render('swarm.act', { ...VIEWS['swarm.act'], granted: true });
    const [box] = inputs(granted.body, 'checkbox');
    expect(box.checked).toBe(true);
    box.checked = false;
    expect(granted.form.choices()).toEqual({ alwaysAllow: false });
    expect(granted.form.rejectChoices()).toEqual({ alwaysAllow: false });
    // An empty path is the manifest's root; no timestamp, no path: those rows go.
    expect(texts(render('swarm.act', { ...VIEWS['swarm.act'], path: '' }).body)).toEqual(expect.arrayContaining(['/']));
    const { timestamp: _t, path: _p, ...bare } = VIEWS['swarm.act'];
    expect(texts(render('swarm.act', bare).body)).not.toEqual(expect.arrayContaining(['Path']));
    expect(texts(render('swarm.act', bare).body)).not.toEqual(expect.arrayContaining(['Timestamp']));
    for (const off of [
      { ...VIEWS['swarm.act'], reference: 'A1'.repeat(32) },
      { ...VIEWS['swarm.act'], historyAddress: 'b2'.repeat(31) },
      { ...VIEWS['swarm.act'], timestamp: -1 },
      { ...VIEWS['swarm.act'], extra: 1 },
    ]) {
      expect(checkMessage(message('swarm.act', off)).valid).toBe(false);
    }
  });

  // #1416, main's swarm-connect.js copy: the grant asks once and offers no
  // rule; an add shows the core's reading and the relay's host as the
  // page's; a sign-in shows none of the page's text.
  test('swarm.storage: the grant, an add with the core\'s reading, a sign-in; "always allow" but on the grant', () => {
    const texts = (body) => body.all().map((n) => n.text);
    const grant = render('swarm.storage', VIEWS['swarm.storage:grant']);
    expect([grant.heading, grant.approve]).toEqual(['Storage Access', 'Allow']);
    expect(grant.body.textContent).toContain('wants to provide storage for your node');
    expect(grant.body.textContent).toContain('The site learns your node’s wallet address');
    expect(inputs(grant.body, 'checkbox')).toEqual([]);
    expect(grant.form.choices()).toEqual({});
    for (const method of ['swarm_addBatch', 'swarm_getStorageStatus', 'swarm_signIn']) {
      expect(checkMessage(message('swarm.storage', { method, grantMode: true })).valid).toBe(true);
    }

    const add = render('swarm.storage', VIEWS['swarm.storage:add']);
    expect([add.heading, add.approve]).toEqual(['Add Storage', 'Allow']);
    expect(texts(add.body)).toEqual(
      expect.arrayContaining([
        'wants to add storage it paid for',
        'Size',
        // The plans' decimal units, as the Storage screen shows it (#1490).
        '45 MB',
        'Paid until',
        new Date('2027-03-01T12:00:00.000Z').toLocaleDateString(),
        'Uploads through',
        'relay.example',
        'Read from Gnosis',
        'Verified',
      ])
    );
    // The host is the page's; the size, date and check are main's.
    const field = (label) => add.body.all().find((n) => n.className.startsWith('field') && n.children[0]?.text === label);
    expect(field('Uploads through').className).toBe('field page');
    for (const label of ['Size', 'Paid until', 'Read from Gnosis']) expect(field(label).className).toBe('field own');
    expect(add.body.textContent).not.toContain('Only one Gnosis source answered');
    expect(add.body.textContent).not.toContain('a7a7');
    expect(add.form.choices()).toEqual({ alwaysAllow: false });
    inputs(add.body, 'checkbox')[0].checked = true;
    expect(add.form.choices()).toEqual({ alwaysAllow: true });

    // Unverified, no relay, no size the table knows, no expiry: those rows go.
    const bare = render('swarm.storage', {
      ...VIEWS['swarm.storage:add'],
      batch: { ...VIEWS['swarm.storage:add'].batch, verified: false, relay: null, relayHost: null, capacityBytes: 0, expiresAt: null },
    });
    expect(texts(bare.body)).not.toEqual(expect.arrayContaining(['Uploads through']));
    expect(texts(bare.body)).not.toEqual(expect.arrayContaining(['Size']));
    expect(texts(bare.body)).not.toEqual(expect.arrayContaining(['Paid until']));
    expect(texts(bare.body)).toEqual(expect.arrayContaining(['One source, not verified']));
    expect(bare.body.textContent).toContain('Only one Gnosis source answered, so the size and date above are not verified.');

    const signIn = render('swarm.storage', VIEWS['swarm.storage:sign-in']);
    expect([signIn.heading, signIn.approve]).toEqual(['Sign In', 'Allow']);
    expect(signIn.body.textContent).toContain('wants you to sign in with your node’s wallet');
    expect(signIn.body.textContent).toContain('Freedom writes the sign-in message; the site cannot choose what you sign.');
    expect(signIn.form.choices()).toEqual({ alwaysAllow: false });

    // A sign-in carries no batch, an add always one; a re-add is no other mode.
    for (const off of [
      { ...VIEWS['swarm.storage:sign-in'], batch: VIEWS['swarm.storage:add'].batch },
      { method: 'swarm_addBatch', grantMode: false },
      { method: 'swarm_getStorageStatus', grantMode: false },
      { method: 'swarm_publishData', grantMode: true },
      { ...VIEWS['swarm.storage:add'], batch: { ...VIEWS['swarm.storage:add'].batch, expiresAt: 'soon' } },
      { ...VIEWS['swarm.storage:add'], batch: { ...VIEWS['swarm.storage:add'].batch, batchId: 'A7'.repeat(32) } },
    ]) {
      expect(checkMessage(message('swarm.storage', off)).valid).toBe(false);
    }
  });

  // #1490: the plans' decimal units, down to the smallest (depth 17) batch,
  // the same words as the Storage screen and the sidebar's prompt
  // (swarm-readiness.js's formatStorageSize, which this classic script copies).
  test('swarm.storage: an add sizes its batch as the storage plans do', async () => {
    const { formatStorageSize } = await import('../lib/wallet/swarm-readiness.js');
    for (const [capacityBytes, size] of [
      [687_620_000, '688 MB'],
      [44_700, '45 kB'],
      [7_730_000_000, '7.7 GB'],
    ]) {
      const batch = { ...VIEWS['swarm.storage:add'].batch, capacityBytes };
      const add = render('swarm.storage', { ...VIEWS['swarm.storage:add'], batch });
      expect(add.body.all().map((n) => n.text)).toContain(size);
    }
    for (const bytes of [0, 1, 999, 999.5, 44_700, 999_499, 999_500, 1e9, 1.234e11, 2.5e12, NaN]) {
      expect(kinds.formatStorageSize(bytes)).toBe(formatStorageSize(bytes));
    }
  });

  test('swarm.publish: a page-signed SOC names its signer when main shows one (#647)', () => {
    const texts = (body) => body.all().map((n) => n.text);
    const signed = render('swarm.publish', VIEWS['swarm.publish:soc']);
    expect(texts(signed.body)).toEqual(
      expect.arrayContaining(['Single Owner Chunk', 'Owner', OTHER])
    );
    expect(signed.form.choices()).toEqual({ alwaysAllow: false });
    const { owner: _owner, ...unnamed } = VIEWS['swarm.publish:soc'];
    expect(texts(render('swarm.publish', unnamed).body)).not.toContain('Owner');
    const off = { ...VIEWS['swarm.publish:soc'], owner: 'ab'.repeat(20) };
    expect(checkMessage(message('swarm.publish', off)).valid).toBe(false);
  });

  test('swarm.feed: an identity main offers; a shared one never writes a raw chunk', () => {
    const { body, form } = render('swarm.feed', VIEWS['swarm.feed']);
    const radios = inputs(body, 'radio');
    expect(radios.map((r) => [r.disabled, r.checked])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(form.choices()).toEqual({ identity: 'app-scoped:3', alwaysAllow: false });
    radios[0].checked = true;
    radios[1].checked = false;
    expect(form.choices()).toBeNull();
    const feeds = render('swarm.feed', { ...VIEWS['swarm.feed'], method: 'swarm_createFeed', mode: 'feeds', name: 'blog', identifier: undefined });
    expect(feeds.heading).toBe('Feed Access');
    // freedom-cored 0.49.0: "Always allow" covers the selected identity's
    // feeds, and another pick changes the site's default.
    const said = feeds.body.all().map((n) => n.text);
    expect(said).toEqual(
      expect.arrayContaining([
        'Always allow feeds published by the selected identity. Other publishers still ask.',
        'Choosing another identity than the active one makes it this site’s default for new feeds and signing.',
      ])
    );
  });

  // freedom-core #753: a feed's update or entry signs with the feed's own
  // identity, whatever is active. Main names that publisher, and the prompt
  // offers no identity to pick: "Always allow" only for one it found that
  // can sign, saying when it isn't the active one.
  test("swarm.feed: a fixed feed's publisher is named, never picked", () => {
    const texts = (body) => body.all().map((n) => n.text);
    const { identifier: _identifier, ...signing } = VIEWS['swarm.feed'];
    const fixed = { ...signing, method: 'swarm_updateFeed', mode: 'feeds', name: 'blog' };
    const publisher = { ...NEW_IDENTITY, stored: true };
    for (const view of [{ ...fixed, publisher }, { ...fixed, publisher: null }]) {
      expect(checkMessage(message('swarm.feed', view)).valid).toBe(true);
    }
    expect(checkMessage(message('swarm.feed', { ...fixed, publisher: { ...publisher, extra: 1 } })).valid).toBe(false);

    // The active one: named, no radio, no note.
    const active = render('swarm.feed', { ...fixed, publisher });
    expect(inputs(active.body, 'radio')).toEqual([]);
    expect(texts(active.body)).toEqual(
      expect.arrayContaining(['Publisher identity', 'App identity 3', 'Always allow feeds published by App identity 3. Other publishers still ask.'])
    );
    expect(texts(active.body).join(' ')).not.toContain('new feeds and signing');
    expect(active.form.choices()).toEqual({ alwaysAllow: false });
    inputs(active.body, 'checkbox')[0].checked = true;
    expect(active.form.choices()).toEqual({ alwaysAllow: true });

    // Another than the active one: "Always allow" says it makes it active.
    const other = render('swarm.feed', { ...fixed, activeIdentityId: 'bee-wallet', publisher });
    expect(texts(other.body)).toContain(
      'This feed signs as App identity 3. Always allow also makes App identity 3 this site’s default for new feeds and signing.'
    );

    // None found: said, and no "Always allow".
    const none = render('swarm.feed', { ...fixed, publisher: null });
    expect(texts(none.body)).toContain("Freedom couldn't tell which of this site's identities publishes this feed.");
    expect(inputs(none.body, 'checkbox')).toEqual([]);
    expect(none.form.choices()).toEqual({});

    // One that can't sign: no "Always allow".
    const unavailable = render('swarm.feed', { ...fixed, publisher: { ...publisher, unavailable: true } });
    expect(inputs(unavailable.body, 'checkbox')).toEqual([]);
    expect(texts(unavailable.body)).toContain(
      "App identity 3 can't sign, so Freedom can't write this feed. Publishing as another identity needs a new feed name."
    );
    expect(unavailable.form.choices()).toEqual({});
  });

  test("swarm.feed: the encryption key's own copy, and the keys main's check read (#991)", () => {
    const texts = (body) => body.all().map((n) => n.text);
    const KEY_A = `0x02${'ab'.repeat(32)}`;
    const { identifier: _identifier, ...signing } = VIEWS['swarm.feed'];
    const shared = { ...signing, method: 'swarm_deriveSharedSecrets', publicKeys: [KEY_A] };
    expect(checkMessage(message('swarm.feed', shared)).valid).toBe(true);
    const one = render('swarm.feed', shared);
    expect(one.heading).toBe('Encryption Key');
    expect(texts(one.body)).toEqual(
      expect.arrayContaining([
        'wants to use its encryption key',
        'Shared key with 02abab…abab',
        'This key belongs to this site only. Using it lets the site read what others encrypted to it.',
        'Always allow this site to sign and use its encryption key without asking',
      ])
    );
    // No raw chunk, so a shared identity may be picked.
    expect(inputs(one.body, 'radio').map((r) => r.disabled)).toEqual([false, false]);
    expect(texts(render('swarm.feed', { ...shared, publicKeys: [KEY_A, KEY_A] }).body)).toContain(
      'Shared keys with 2 public keys'
    );
    const key = render('swarm.feed', { ...signing, method: 'swarm_getEncryptionKey' });
    expect(key.heading).toBe('Encryption Key');
    expect(texts(key.body)).toContain('Encryption public key');
    // A key as main's check never writes one is off the schema.
    expect(
      checkMessage(message('swarm.feed', { ...shared, publicKeys: [KEY_A.slice(2)] })).valid
    ).toBe(false);
  });

  // freedom-core #676: a manifest may declare #1416's storage capability,
  // so a sheet changes or removes all five; a sixth is off the schema.
  test('swarm.manifest: all five capabilities, storage among them, and no more', () => {
    const capability = (key, label) => ({ key, label, detail: `${label} detail`, why: `For ${key}` });
    const five = [
      capability('publish', 'Publish to Swarm'),
      capability('feeds', 'Manage feeds'),
      capability('signing', 'Sign Swarm content'),
      capability('messaging', 'Send and receive messages'),
      capability('storage', 'Provide storage'),
    ];
    const removed = five.map(({ key, label }) => ({ key, label }));
    const view = { model: { ...VIEWS['swarm.manifest'].model, changed: five, removed } };
    expect(checkMessage(message('swarm.manifest', view)).valid).toBe(true);
    expect(render('swarm.manifest', view).body.textContent).toContain('Provide storage removed');
    const six = [...five, capability('extra', 'Extra')];
    for (const model of [
      { ...view.model, changed: six },
      { ...view.model, removed: six.map(({ key, label }) => ({ key, label })) },
    ]) {
      expect(checkMessage(message('swarm.manifest', { model })).valid).toBe(false);
    }
  });

  test('swarm.manifest: asking each time unless the user allows all', () => {
    const { body, form } = render('swarm.manifest', VIEWS['swarm.manifest']);
    expect(form.choices()).toEqual({ outcome: 'individual' });
    const radios = inputs(body, 'radio');
    radios[0].checked = false;
    radios[1].checked = true;
    expect(form.choices()).toEqual({ outcome: 'allow' });
    expect(body.textContent).toContain('Messaging removed');
  });

  // freedom-cored 0.49.0: Allow all binds automatic feeds and signing to the
  // site's publisher only with the vault unlocked, so it may ask for it.
  test('swarm.manifest: an Allow all with feeds or signing says it may ask for the unlock', () => {
    const texts = (body) => body.all().map((n) => n.text).join(' ');
    const UNLOCK = 'Allow all may ask you to unlock your vault';
    expect(texts(render('swarm.manifest', VIEWS['swarm.manifest']).body)).not.toContain(UNLOCK);
    const model = (key) => ({
      ...VIEWS['swarm.manifest'].model,
      changed: [{ key, label: key, detail: `${key} detail`, why: `For ${key}` }],
    });
    for (const key of ['feeds', 'signing']) {
      const { body } = render('swarm.manifest', { model: model(key) });
      expect(texts(body)).toContain(UNLOCK);
      expect(texts(body)).not.toContain('Your vault still unlocks at signing time');
    }
  });

  test('radicle: each prompt\'s copy, and the writing rule as the box says', () => {
    expect(render('radicle.node', VIEWS['radicle.node']).approve).toBe('Seed repository');
    expect(render('radicle.node', { ...VIEWS['radicle.node'], method: 'radicle_unseed' }).heading).toBe('Stop seeding this repository?');
    expect(render('radicle.sign', VIEWS['radicle.sign:grant']).form).toBeNull();
    const write = render('radicle.sign', { ...VIEWS['radicle.sign:write'], alwaysAllow: true });
    expect(write.heading).toBe('Open this issue as you?');
    expect(write.form.choices()).toEqual({ alwaysAllow: true });
    inputs(write.body, 'checkbox')[0].checked = false;
    expect(write.form.choices()).toEqual({ alwaysAllow: false });
    // A rejection carries the box too, and the prompt says why it asks.
    expect(write.form.rejectChoices()).toEqual({ alwaysAllow: false });
    expect(write.body.textContent).toContain('reached its limit of automatic writes');
    const ruleOff = render('radicle.sign', { ...VIEWS['radicle.sign:write'], alwaysAllow: false });
    expect(ruleOff.body.textContent).not.toContain('automatic writes');
    const held = render('radicle.sign', { ...VIEWS['radicle.sign:write'], agentHeld: true });
    expect(held.body.textContent).toContain('Freedom Agent is using this tab.');
    expect(held.form.choices()).toEqual({});
  });

  test('the connect prompts\' copy', () => {
    expect(render('swarm.connect', {}).body.textContent).toContain('Publish content through your Swarm node');
    expect(render('radicle.connect', {}).heading).toBe('Connect Radicle node?');
  });
});

// The wallet's own prompts (APS-3): main's view of the request a token binds.
describe('the wallet\'s own kinds', () => {
  const TO = '0x2222222222222222222222222222222222222222';
  const HASH = `0x${'ab'.repeat(32)}`;
  const GNOSIS = { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' };
  const FEE = { gasLimit: '21000', maxFeePerGas: '1000000000', maxPriorityFeePerGas: '1000000' };
  const VERDICT = { maxCost: '21000000000000', comparable: true, ratio: '4.5', above: true, oneEndpoint: false, basis: 'header', autoApprove: false };
  const hostileData = `0x${Buffer.from(HOSTILE, 'utf8').toString('hex')}`;
  const WALLET = {
    'wallet.send': { account: ACCOUNT, chain: GNOSIS, tx: { to: TO, value: '0', data: hostileData }, transfer: null, fee: FEE, feeCheck: VERDICT, feeAskAgain: false },
    'wallet.safe_send': { account: { index: 1000, name: 'Team Safe', address: SAFE, type: 'safe' }, chain: GNOSIS, tx: { to: TO, value: '5', data: '0x' }, transfer: null },
    'wallet.intent_resend': { account: ACCOUNT, chain: GNOSIS, nonce: 7, hash: HASH, replaced: null, safe: null, fee: null },
    'wallet.intent_replace': { account: { ...ACCOUNT, type: 'ledger' }, chain: GNOSIS, nonce: 7, tx: { to: TO, value: '0', data: '0x' }, transfer: null, fee: { gasLimit: '21000', gasPrice: '3' }, feeCheck: null, feeAskAgain: false },
    'wallet.intent_close': { account: { index: null, name: '', address: TO, type: 'unknown' }, chain: GNOSIS, nonce: 7, hashes: [HASH, HASH] },
    'wallet.executor_send': { account: ACCOUNT, chain: GNOSIS, tx: { to: SAFE, value: '0', data: '0x6a761202' }, fee: { gasLimit: '90000', gasPrice: '2000000000' }, feeCheck: VERDICT, feeAskAgain: true },
    'wallet.safe_activate': { account: ACCOUNT, chain: GNOSIS, safe: SAFE, fee: { gasLimit: '300000', gasPrice: '2000000000' }, feeCheck: null, feeAskAgain: false, speedUp: false },
    'wallet.account_remove': {
      account: { index: 1000, name: 'Team Safe', address: SAFE, type: 'safe' },
      recovery: 'safe',
      path: null,
      safe: { chain: GNOSIS, owners: [ACCOUNT, { index: null, name: '', address: null, type: 'unknown' }], threshold: 2 },
      held: { payments: 0, activation: false, executions: 0 },
    },
    'wallet.swarm_storage': {
      action: 'buy',
      wallet: OTHER,
      chain: GNOSIS,
      cost: '420000000000000000',
      reserve: '15000000000000000',
      fundsReceived: false,
      price: '2500000000000000',
      size: 688_000_000,
      days: 30,
      immutable: true,
      batch: null,
      deposit: '1000000000000000',
    },
  };

  // Codex on freedom-browser #1663, B8: a native value and fee are shown
  // with the chain's native decimals, as main's token snapshot has them
  // (`chain.decimals`), never an assumed 18; 18 where main sends none.
  test('a native value and fee read in the chain\'s own decimals', () => {
    const six = { ...GNOSIS, decimals: 6 };
    const view = { ...WALLET['wallet.send'], chain: six, tx: { to: TO, value: '1000000', data: '0x' }, feeCheck: { ...VERDICT, maxCost: '2100000' } };
    expect(checkMessage(message('wallet.send', view)).valid).toBe(true);
    const text = render('wallet.send', view).body.textContent;
    expect(text).toContain('1 xDAI');
    expect(text).toContain('Up to 2.1 xDAI');
    expect(text).not.toContain('0.000000000001');
    // A page's send, as main shows it (page-eip1193.js `sendShown`).
    const page = { ...VIEWS['eth.send'], chain: six, tx: { ...VIEWS['eth.send'].tx, value: '1500000' } };
    expect(checkMessage(message('eth.send', page)).valid).toBe(true);
    expect(render('eth.send', page).body.textContent).toContain('1.5 xDAI');
    // None sent: 18.
    expect(render('wallet.send', { ...view, chain: GNOSIS, tx: { ...view.tx, value: '1500000000000000000' } }).body.textContent).toContain('1.5 xDAI');
    // Not a native decimals a currency can have: off the schema.
    expect(checkMessage(message('wallet.send', { ...view, chain: { ...GNOSIS, decimals: 99 } })).valid).toBe(false);
  });

  test.each(Object.keys(WALLET))('%s fits its schema, and its page-free fields render as text', (kind) => {
    expect(checkMessage(message(kind, WALLET[kind])).valid).toBe(true);
    const { body, form } = render(kind, WALLET[kind]);
    expect(form.choices()).toEqual({});
    const tags = new Set(body.all().map((n) => n.tagName));
    for (const tag of ['SCRIPT', 'IMG', 'SVG', 'STYLE', 'A', 'INPUT']) expect(tags.has(tag)).toBe(false);
  });

  test('a send shows its data as hex, cut; its fee above the threshold; the second press labelled', () => {
    const first = render('wallet.send', WALLET['wallet.send']);
    expect(first.approve).toBe('Send');
    expect(first.body.textContent).toContain("This network fee is 4.5× today's network fee.");
    expect(first.body.textContent).toContain('Up to 0.000021 xDAI');
    expect(first.body.all().find((n) => n.className === 'field-full').textContent).toBe(hostileData);
    expect(render('wallet.send', { ...WALLET['wallet.send'], feeAskAgain: true }).approve).toBe('Send anyway');
    expect(render('wallet.executor_send', WALLET['wallet.executor_send']).approve).toBe('Send anyway');
    expect(render('wallet.executor_send', { ...WALLET['wallet.executor_send'], feeAskAgain: false }).approve).toBe('Confirm fee and execute');
  });

  // SAFE-3: a Safe's activation asks every time, its fee the transaction's
  // own when the core's check passed it, or the core's verdict, asked again
  // above the threshold; a speed-up says it replaces the one sent.
  test('an activation shows who pays, the account it activates and its fee; a speed-up and a second press say so', () => {
    const plain = render('wallet.safe_activate', WALLET['wallet.safe_activate']);
    expect([plain.heading, plain.approve]).toEqual(['Activate account', 'Activate']);
    expect(plain.body.textContent).toContain(SAFE);
    expect(plain.body.textContent).toContain('Up to 0.0006 xDAI');
    expect(plain.body.textContent).not.toContain('today');
    const asked = { ...WALLET['wallet.safe_activate'], fee: null, feeCheck: VERDICT };
    expect(checkMessage(message('wallet.safe_activate', asked)).valid).toBe(true);
    expect(render('wallet.safe_activate', asked).body.textContent).toContain("This network fee is 4.5× today's network fee.");
    expect(render('wallet.safe_activate', { ...asked, feeAskAgain: true }).approve).toBe('Send anyway');
    const faster = render('wallet.safe_activate', { ...WALLET['wallet.safe_activate'], speedUp: true });
    expect([faster.heading, faster.approve]).toEqual(['Speed up activation', 'Speed up']);
    expect(faster.body.textContent).toContain('Only one of the two can go through');
    // Not an address, or a field it doesn't have: off its schema.
    expect(checkMessage(message('wallet.safe_activate', { ...WALLET['wallet.safe_activate'], safe: 'Team Safe' })).valid).toBe(false);
    expect(checkMessage(message('wallet.safe_activate', { ...WALLET['wallet.safe_activate'], tx: { to: SAFE } })).valid).toBe(false);
  });

  // Codex rounds 3 and 4 on #1563: a removal says what adds the account
  // back, by its kind, and what of it is still held in Held payments.
  test("a Safe's removal shows the account, its owners and how many sign, and says what the phrase can't restore", () => {
    const shown = render('wallet.account_remove', WALLET['wallet.account_remove']);
    expect([shown.heading, shown.approve]).toEqual(['Remove multi-owner account?', 'Remove']);
    const text = shown.body.textContent;
    expect(text).toContain(SAFE);
    expect(text).toContain('2 of 2');
    expect(text).toContain('An account not in this wallet');
    expect(text).toContain("Your recovery phrase alone can't add this account back");
    expect(text).toContain('export your account list first');
    expect(text).not.toContain('Held payments');
    const held = render('wallet.account_remove', { ...WALLET['wallet.account_remove'], held: { payments: 0, activation: true, executions: 2 } }).body.textContent;
    // Recorded, sent or not: never "was sent" (Codex round 5 on #1563).
    expect(held).toContain("This account's activation is still recorded in Payments waiting. Removing the account doesn't cancel it");
    expect(held).toContain('2 transactions of this account are still recorded in Payments waiting');
    expect(held).not.toMatch(/was sent|were sent/);
    // Codex's ninth look at #1566: a count main can't tell (the account's
    // signing key unknown while locked) is said as unknown, never as none.
    const unknown = { ...WALLET['wallet.account_remove'], held: { payments: null, activation: false, executions: 0 } };
    expect(checkMessage(message('wallet.account_remove', unknown)).valid).toBe(true);
    expect(render('wallet.account_remove', unknown).body.textContent).toContain("Freedom can't tell right now which payments in Payments waiting are from this account");
    expect(render('wallet.account_remove', WALLET['wallet.account_remove']).body.textContent).not.toContain("can't tell right now");
    expect(checkMessage(message('wallet.account_remove', { ...WALLET['wallet.account_remove'], safe: { ...WALLET['wallet.account_remove'].safe, threshold: 0 } })).valid).toBe(false);
    expect(checkMessage(message('wallet.account_remove', { ...WALLET['wallet.account_remove'], salt: '1' })).valid).toBe(false);
  });

  test.each([
    ['phrase', null, 'from your recovery phrase. Its name'],
    ['path', "m/44'/60'/0'/0/9", "at the derivation path m/44'/60'/0'/0/9"],
    ['ledger', null, 'from your Ledger'],
    ['phone', null, 'by connecting your phone'],
  ])('a %s account says what adds it back; its held payments are said', (recovery, path, says) => {
    const view = { account: ACCOUNT, recovery, path, safe: null, held: { payments: 1, activation: false, executions: 0 } };
    expect(checkMessage(message('wallet.account_remove', view)).valid).toBe(true);
    const shown = render('wallet.account_remove', view);
    expect(shown.heading).toBe('Remove account?');
    expect(shown.body.textContent).toContain(says);
    expect(shown.body.textContent).toContain("A payment from this account is still in Payments waiting. Removing the account doesn't cancel it");
    expect(shown.body.textContent).not.toMatch(/mnemonic/i);
  });

  // What the Swarm node's wallet spends on storage (publish-setup-service.js):
  // every field main's record of the purchase.
  test("storage the node's wallet pays for: what it buys, the most it costs, from which wallet, and whether the funds it waited for arrived", () => {
    const buy = render('wallet.swarm_storage', WALLET['wallet.swarm_storage']);
    expect([buy.heading, buy.approve]).toEqual(['Buy Storage', 'Buy']);
    const text = buy.body.textContent;
    for (const expected of [
      '688 MB',
      '30 days',
      '0.25 xBZZ',
      '0.1 xBZZ',
      'Up to 0.42 xDAI',
      '0.015 xDAI',
      `Your Swarm node's wallet  ${OTHER}`,
      'Gnosis Chain (chain 100)',
      "Once this storage is full, it can't take more uploads",
    ]) {
      expect(text).toContain(expected);
    }
    expect(text).toContain('Set aside for network fees');
    // Asked once the funds the wallet waited for arrived (#1571: only ever
    // on a funded price; the owner's decision, 2026-12-24): said first.
    expect(text).not.toContain('Funds received');
    expect(render('wallet.swarm_storage', { ...WALLET['wallet.swarm_storage'], fundsReceived: true }).body.textContent.startsWith('Funds received: buy 688 MB for 30 days for 0.25 xBZZ?')).toBe(true);
    expect(text).not.toContain('goes ahead once it arrives');
    expect(text).not.toContain('An earlier storage purchase');
    // Beside an earlier buy that may have paid (round 30): said first.
    const warned = { ...WALLET['wallet.swarm_storage'], unresolved: true };
    expect(checkMessage(message('wallet.swarm_storage', warned)).valid).toBe(true);
    expect(render('wallet.swarm_storage', warned).body.textContent).toContain("An earlier storage purchase of this wallet may have been paid, and Freedom can't confirm whether it produced a batch. Storage shows what your node lists. Approving authorizes another purchase; rejecting keeps this warning.");
    // No batch listed with room (round 31): a site's storage can still
    // appear, said first.
    expect(text).not.toContain("When Freedom read your node's list");
    // Round 35: a dated fact about the read, never a present-tense verdict.
    const readAt = new Date(2026, 11, 23, 9, 41).getTime();
    const noRoom = { ...WALLET['wallet.swarm_storage'], noRoomListed: true, roomAt: readAt };
    expect(checkMessage(message('wallet.swarm_storage', noRoom)).valid).toBe(true);
    const noRoomText = render('wallet.swarm_storage', noRoom).body.textContent;
    expect(noRoomText.startsWith("When Freedom read your node's list at 09:41, none of the storage it listed had room for new uploads. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.")).toBe(true);
    expect(noRoomText).not.toContain('has room for new uploads now');
    // Room not established (round 32): said conditionally, the caveat kept.
    const unconfirmed = { ...WALLET['wallet.swarm_storage'], roomUnconfirmed: true, roomAt: readAt };
    expect(checkMessage(message('wallet.swarm_storage', unconfirmed)).valid).toBe(true);
    const unconfirmedText = render('wallet.swarm_storage', unconfirmed).body.textContent;
    // Round 36: unconfirmed, as it is (a failed read, or two that disagree).
    expect(unconfirmedText.startsWith("Freedom couldn't confirm whether the listed storage had room. Storage a site bought for this wallet can still appear after a restore")).toBe(true);
    expect(unconfirmedText).not.toContain('none of the storage it listed');
    expect(checkMessage(message('wallet.swarm_storage', { ...noRoom, roomAt: 'soon' })).valid).toBe(false);
    // A buy beside an open top-up (round 32): listed, with why.
    const besideOpen = { ...WALLET['wallet.swarm_storage'], besideOpen: [{ kind: 'deposit', amount: '1000000000000000', at: new Date(2026, 11, 20, 14, 5).getTime(), hash: null, sent: true }] };
    expect(checkMessage(message('wallet.swarm_storage', besideOpen)).valid).toBe(true);
    const besideText = render('wallet.swarm_storage', besideOpen).body.textContent;
    expect(besideText).toContain('A top-up of 0.1 xBZZ started at 14:05 and sent');
    expect(besideText).toContain("This purchase adds to your node's chequebook deposit: if these still land, it may be paid on top of them.");
    // A top-up's card says what Freedom's lists cover (round 32).
    const topUpText = render('wallet.swarm_storage', { ...WALLET['wallet.swarm_storage'], action: 'deposit', size: null, days: null, price: null, immutable: null, deposit: '5000000000000000' }).body.textContent;
    expect(topUpText).toContain("Freedom lists the top-ups and swaps it starts. Your node's automatic refills and a storage purchase's own deposit aren't among them.");
    expect(besideText).not.toContain('automatic refills');

    const BATCH = 'cd'.repeat(32);
    const extend = { ...WALLET['wallet.swarm_storage'], action: 'extend', batch: BATCH, size: 2_600_000_000, days: 1, immutable: null, deposit: null, fundsReceived: false };
    expect(checkMessage(message('wallet.swarm_storage', extend)).valid).toBe(true);
    const longer = render('wallet.swarm_storage', extend);
    expect([longer.heading, longer.approve]).toEqual(['Extend Storage', 'Extend']);
    expect(longer.body.textContent).toContain(BATCH);
    expect(longer.body.textContent).toContain('1 day');
    expect(longer.body.textContent).toContain('2.6 GB');
    expect(longer.body.textContent).not.toContain('needs');
    expect(longer.body.textContent).not.toContain('Funds received');
    // Growing a batch: its price a ceiling, read again right before paying
    // (round 57); keeping it longer alone, an exact price.
    expect(longer.body.textContent).toContain('Price');
    expect(longer.body.textContent).toMatch(/PriceUp to /);
    expect(longer.body.textContent).toContain('Freedom reads the price again right before paying and pays that, never more than this.');
    const onlyLonger = render('wallet.swarm_storage', { ...extend, size: null }).body.textContent;
    expect(onlyLonger).not.toMatch(/PriceUp to /);
    expect(onlyLonger).not.toContain('reads the price again right before paying');
    // Once the funds arrived: growing (its price a ceiling), keeping longer,
    // and a top-up, each named. No card ever says what to send: it is only
    // asked on a funded price.
    expect(render('wallet.swarm_storage', { ...extend, fundsReceived: true }).body.textContent).toContain('Funds received: grow this storage to 2.6 GB and add 1 day for up to 0.25 xBZZ?');
    expect(render('wallet.swarm_storage', { ...extend, size: null, fundsReceived: true }).body.textContent).toContain('Funds received: add 1 day to this storage for 0.25 xBZZ?');
    expect(render('wallet.swarm_storage', { ...extend, action: 'deposit', batch: null, size: null, days: null, price: null, deposit: '5000000000000000', fundsReceived: true }).body.textContent).toContain('Funds received: top up the deposit for 0.5 xBZZ?');
    expect(checkMessage(message('wallet.swarm_storage', { ...extend, fundsReceived: null })).valid).toBe(false);

    const deposit = { ...extend, action: 'deposit', batch: null, size: null, days: null, price: null, deposit: '5000000000000000' };
    expect(checkMessage(message('wallet.swarm_storage', deposit)).valid).toBe(true);
    const topUp = render('wallet.swarm_storage', deposit);
    expect([topUp.heading, topUp.approve]).toEqual(['Top Up Deposit', 'Top up']);
    expect(topUp.body.textContent).toContain('0.5 xBZZ');
    expect(topUp.body.textContent).not.toContain('Price');
    expect(topUp.body.textContent).toContain('Up to 0.42 xDAI');
    expect(topUp.body.textContent).not.toContain('Waiting for confirmation');

    // Beside open payments (#1571): each listed, waiting for confirmation,
    // after the user said they checked.
    const at = new Date(2026, 11, 20, 14, 5).getTime();
    const beside = { ...deposit, deposit: '1000000000000000', open: [{ kind: 'deposit', amount: '1000000000000000', at, hash: '0x1111111111111111111111111111111111111111111111111111111111111111' }, { kind: 'swap', amount: '432000000000000000', at, hash: null }, { kind: 'swap', amount: null, at, hash: null }] };
    expect(checkMessage(message('wallet.swarm_storage', beside)).valid).toBe(true);
    const listed = render('wallet.swarm_storage', beside).body.textContent;
    expect(listed).toContain('A top-up of 0.1 xBZZ started at 14:05 (0x11111111…1111)');
    // A swap's amount is its xDAI.
    expect(listed).toContain('A swap of 0.432 xDAI for xBZZ started at 14:05');
    expect(listed).toContain('A swap of xDAI for xBZZ started at 14:05');
    // Sent on the bridge's word, its time still when it started (round 26 on #1571).
    const sent = { ...beside, open: [{ kind: 'deposit', amount: '1000000000000000', at, hash: '0x1111111111111111111111111111111111111111111111111111111111111111', sent: true }] };
    expect(render('wallet.swarm_storage', sent).body.textContent).toContain('A top-up of 0.1 xBZZ started at 14:05 and sent (0x11111111…1111)');
    expect(render('wallet.swarm_storage', sent).body.textContent).not.toContain('sent at');
    expect(listed).toContain('You said you checked these: if they still land, this may be paid on top of them.');
    // Every payment the user checked is listed, the 65th and newest too (round 10): main bounds the list at 1024.
    const many = { ...beside, open: Array.from({ length: 65 }, (_, i) => ({ kind: 'deposit', amount: String(i + 1), at: at + i, hash: null })) };
    expect(checkMessage(message('wallet.swarm_storage', many)).valid).toBe(true);
    expect(render('wallet.swarm_storage', many).body.textContent.match(/Waiting for confirmation/g)).toHaveLength(65);
    const bound = { ...beside, open: Array.from({ length: 1025 }, () => ({ kind: 'deposit', amount: '1', at, hash: null })) };
    expect(checkMessage(message('wallet.swarm_storage', bound)).valid).toBe(false);
    // No field beyond what the bridge saw (#1571): an "up to" flag is off the schema.
    expect(checkMessage(message('wallet.swarm_storage', { ...beside, open: [{ ...beside.open[0], upTo: true }] })).valid).toBe(false);
    for (const off of [
      { ...beside, open: [{ kind: 'refill', amount: null, at, hash: null }] },
      { ...beside, open: [{ kind: 'deposit', amount: '0.1', at, hash: null }] },
      { ...beside, open: [{ kind: 'deposit', amount: null, at, hash: 'nope' }] },
      { ...beside, open: 'some' },
    ]) {
      expect(checkMessage(message('wallet.swarm_storage', off)).valid).toBe(false);
    }
    // The credit card lists them too.
    const credit = { action: 'refill-cap', capPlur: '1000000000000000', windowSeconds: 604800, wallet: null, open: [{ kind: 'deposit', amount: '1000000000000000', at, hash: '0x1111111111111111111111111111111111111111111111111111111111111111' }] };
    expect(checkMessage(message('wallet.swarm_credit', credit)).valid).toBe(true);
    // With its hash, as on the storage card.
    expect(render('wallet.swarm_credit', credit).body.textContent).toContain('A top-up of 0.1 xBZZ started at 14:05 (0x11111111…1111)');
    // Sent on the bridge's word: "started at … and sent", as on the storage card (round 27).
    const creditSent = { ...credit, open: [{ ...credit.open[0], sent: true }] };
    expect(checkMessage(message('wallet.swarm_credit', creditSent)).valid).toBe(true);
    expect(render('wallet.swarm_credit', creditSent).body.textContent).toContain('A top-up of 0.1 xBZZ started at 14:05 and sent (0x11111111…1111)');
    // Past the list's bound, the older ones left out are counted, never hidden (round 11).
    const omitted = { ...credit, openOmitted: 6 };
    expect(checkMessage(message('wallet.swarm_credit', omitted)).valid).toBe(true);
    expect(render('wallet.swarm_credit', omitted).body.textContent).toContain('6 older payments are waiting for confirmation too, not listed here.');
    expect(checkMessage(message('wallet.swarm_credit', { ...credit, openOmitted: 0 })).valid).toBe(false);

    // Off its schema: another action, a batch that isn't one, a field it doesn't have.
    for (const off of [
      { ...extend, action: 'swap' },
      { ...extend, batch: 'not-a-batch' },
      { ...extend, cost: '0.42' },
      { ...extend, url: 'https://example.com' },
    ]) {
      expect(checkMessage(message('wallet.swarm_storage', off)).valid).toBe(false);
    }
  });

  test("a standing permission for the node's chequebook: a refill cap, or paying peers again", () => {
    const capView = { action: 'refill-cap', capPlur: '100000000000000', windowSeconds: 604800, wallet: OTHER };
    expect(checkMessage(message('wallet.swarm_credit', capView)).valid).toBe(true);
    const cap = render('wallet.swarm_credit', capView);
    expect([cap.heading, cap.approve]).toEqual(['Automatic Refills', 'Allow']);
    expect(cap.body.textContent).toContain('0.01 xBZZ every 7 days');
    expect(cap.body.textContent).toContain(OTHER);
    const peers = render('wallet.swarm_credit', { action: 'pay-peers', capPlur: null, windowSeconds: null, wallet: null });
    expect([peers.heading, peers.approve]).toEqual(['Pay Peers', 'Turn on']);
    expect(checkMessage(message('wallet.swarm_credit', { ...capView, action: 'spend' })).valid).toBe(false);
  });

  test('a token transfer is read from the data; an account not in the wallet says so; a device says where to confirm', () => {
    const amount = (5n * 10n ** 18n).toString();
    const transfer = render('wallet.send', { ...WALLET['wallet.send'], transfer: { token: TO, recipient: SAFE, amount } });
    expect(transfer.body.textContent).toContain('An ERC-20 transfer, read from the data below');
    expect(transfer.body.textContent).toContain(amount);
    expect(render('wallet.intent_close', WALLET['wallet.intent_close']).body.textContent).toContain('An account not in this wallet');
    expect(render('wallet.intent_replace', WALLET['wallet.intent_replace']).body.textContent).toContain('You confirm this on your Ledger');
  });

  // APS-4: a resend asked again because the payment was replaced says so.
  test('a resend asked again after a replacement says why, and names the transaction approved before', () => {
    const plain = render('wallet.intent_resend', WALLET['wallet.intent_resend']);
    expect(plain.body.textContent).not.toContain('replaced');
    const before = `0x${'cd'.repeat(32)}`;
    const view = { ...WALLET['wallet.intent_resend'], replaced: before };
    expect(checkMessage(message('wallet.intent_resend', view)).valid).toBe(true);
    const again = render('wallet.intent_resend', view);
    expect(again.body.textContent).toContain('This payment was replaced with a higher fee after you approved sending it again');
    expect(again.body.textContent).toContain(before);
    expect(again.body.textContent).toContain(HASH);
    expect(again.approve).toBe('Send again');
  });

  // Codex round 3 on #1563: a held activation's (or execution's) resend
  // names the multi-owner account it is for and the most its signed
  // transaction can cost, from the journal's entry for that hash.
  test("a held activation's resend names its Safe and its fee; neither is required", () => {
    const view = { ...WALLET['wallet.intent_resend'], safe: SAFE, fee: { gasLimit: '300000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' } };
    expect(checkMessage(message('wallet.intent_resend', view)).valid).toBe(true);
    const shown = render('wallet.intent_resend', view).body.textContent;
    expect(shown).toContain(SAFE);
    expect(shown).toContain('Up to 0.0006 xDAI');
    const plain = render('wallet.intent_resend', WALLET['wallet.intent_resend']).body.textContent;
    expect(plain).not.toContain('Multi-owner account');
    expect(plain).not.toContain('Network fee');
    expect(checkMessage(message('wallet.intent_resend', { ...view, safe: 'Team Safe' })).valid).toBe(false);
  });

  // Codex, #1210: the wallet's own decision is answered once its token is
  // minted, and the device step comes after, on the chrome's screen.
  test('an approval waits on a device for a page\'s prompt only, never for the wallet\'s own', () => {
    const on = (type) => ({ ...ACCOUNT, type });
    expect(kinds.deviceOf(checkMessage(message('eth.send', { ...VIEWS['eth.send'], account: on('ledger') })))).toBe('ledger');
    expect(kinds.deviceOf(checkMessage(message('eth.send', { ...VIEWS['eth.send'], account: on('remote') })))).toBe('remote');
    expect(kinds.deviceOf(checkMessage(message('eth.send', VIEWS['eth.send'])))).toBeNull();
    for (const kind of ['wallet.send', 'wallet.intent_replace', 'wallet.executor_send']) {
      const prompt = checkMessage(message(kind, { ...WALLET[kind], account: on('ledger') }));
      expect(prompt.valid).toBe(true);
      expect(kinds.deviceOf(prompt)).toBeNull();
    }
    expect(kinds.deviceOf(checkMessage(message('eth.send', { ...VIEWS['eth.send'], account: on('ledger'), extra: 1 })))).toBeNull();
    expect(kinds.deviceOf(null)).toBeNull();
  });

  test('off its schema: an unknown field, a bad hash, a page\'s choice in the account, a guest named', () => {
    expect(checkMessage({ ...message('wallet.send', WALLET['wallet.send']), guest: 4 }).valid).toBe(false);
    expect(checkMessage({ ...message('eth.connect', VIEWS['eth.connect']), guest: null }).valid).toBe(false);
    for (const [kind, view] of [
      ['wallet.send', { ...WALLET['wallet.send'], memo: 'x' }],
      ['wallet.intent_resend', { ...WALLET['wallet.intent_resend'], hash: '0x12' }],
      ['wallet.intent_resend', { ...WALLET['wallet.intent_resend'], replaced: '<b>replaced</b>' }],
      ['wallet.intent_resend', { account: ACCOUNT, chain: GNOSIS, nonce: 7, hash: HASH }],
      ['wallet.intent_close', { ...WALLET['wallet.intent_close'], hashes: Array.from({ length: 65 }, () => HASH) }],
      ['wallet.safe_send', { ...WALLET['wallet.safe_send'], account: { ...ACCOUNT, type: 'Safe <b>' } }],
    ]) {
      expect(checkMessage(message(kind, view)).valid).toBe(false);
    }
  });
});

// x402's payment (APS-5), as `main/approvals/wallet-approvals.js` builds it:
// a 402's payment, the seller's entry the server's choice, all main's.
describe('x402\'s payment', () => {
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const BASE = { id: 8453, name: 'Base', symbol: 'ETH' };
  const PAYMENT = {
    account: ACCOUNT,
    site: 'https://pay.example',
    url: 'https://pay.example/article?id=7',
    payment: { scheme: 'exact', network: 'eip155:8453', asset: USDC, amount: '2500000', payTo: OTHER },
    chain: BASE,
    token: { symbol: 'USDC', decimals: 6 },
    grant: null,
  };
  // Every field the seller's 402 or the paid URL fills, hostile.
  const hostilePayment = {
    ...PAYMENT,
    url: `https://pay.example/${HOSTILE}`,
    payment: { scheme: HOSTILE.slice(0, 64), network: HOSTILE, asset: HOSTILE, amount: '2500000', payTo: HOSTILE },
    chain: null,
    token: null,
  };

  test('main\'s views fit their schemas, ask for no choice, and show the payment in whole units', () => {
    for (const [kind, view] of [
      ['wallet.x402_payment', PAYMENT],
      ['wallet.x402_payment', { ...PAYMENT, grant: { capAmount: '10000000', windowSeconds: 30 * 24 * 60 * 60 }, account: { ...ACCOUNT, type: 'remote' } }],
      ['wallet.x402_payment', hostilePayment],
    ]) {
      expect(checkMessage(message(kind, view)).valid).toBe(true);
      expect(render(kind, view).form.choices()).toEqual({});
    }
    const shown = render('wallet.x402_payment', PAYMENT);
    expect(shown.heading).toBe('Payment Required');
    expect(shown.approve).toBe('Pay');
    expect(shown.body.textContent).toContain('2.5 USDC');
    expect(shown.body.textContent).toContain(ADDRESS);
    expect(shown.body.textContent).toContain('Base (chain 8453)');
    expect(shown.body.textContent).toContain(PAYMENT.url);
    expect(shown.body.textContent).not.toContain('Auto-pay');
  });

  test('an allowance granted with the payment says what auto-pay may then spend; a device says where to confirm', () => {
    const view = { ...PAYMENT, grant: { capAmount: '10000000', windowSeconds: 30 * 24 * 60 * 60 }, account: { ...ACCOUNT, type: 'ledger' } };
    const text = render('wallet.x402_payment', view).body.textContent;
    expect(text).toContain('Auto-pay future payments to this site');
    expect(text).toContain('10 USDC');
    expect(text).toContain('30 days');
    expect(text).toContain('Freedom pays this site without asking');
    expect(text).toContain('You confirm this on your Ledger');
  });

  test('the seller\'s hostile entry and URL show as literal text and add no element', () => {
    const benign = render('wallet.x402_payment', plainOf(hostilePayment));
    const hostile = render('wallet.x402_payment', hostilePayment);
    const text = hostile.body.textContent;
    const tags = new Set(hostile.body.all().map((n) => n.tagName));
    for (const tag of ['SCRIPT', 'IMG', 'SVG', 'STYLE', 'A', 'IFRAME', 'FORM', 'OBJECT', 'INPUT']) expect(tags.has(tag)).toBe(false);
    for (const node of hostile.body.all()) expect(node.className).toMatch(/^[a-z -]*$/);
    expect(text).toContain('<img src=x onerror=');
    expect(text).not.toContain(cp(0x202e));
    expect(text).toContain(`${String.fromCharCode(92)}u{202E}`);
    // An asset main doesn't know is named, raw, with a warning.
    expect(text).toContain('2500000 base units');
    expect(text).toContain("This site asks for payment in an asset Freedom doesn't recognise.");
    const strip = (list) => list.filter((entry) => entry !== 'DIV.field-full');
    expect(strip(shape(hostile.body))).toEqual(strip(shape(benign.body)));
  });

  test('off its schema: an unknown field, a page\'s choice where main\'s goes, an amount not in digits, a guest named', () => {
    expect(checkMessage({ ...message('wallet.x402_payment', PAYMENT), guest: 4 }).valid).toBe(false);
    for (const [kind, view] of [
      ['wallet.x402_payment', { ...PAYMENT, memo: 'x' }],
      ['wallet.x402_payment', { ...PAYMENT, payment: { ...PAYMENT.payment, amount: '0x10' } }],
      ['wallet.x402_payment', { ...PAYMENT, payment: { ...PAYMENT.payment, extra: '1' } }],
      ['wallet.x402_payment', { ...PAYMENT, payment: { ...PAYMENT.payment, payTo: 'x'.repeat(1025) } }],
      ['wallet.x402_payment', { ...PAYMENT, token: { symbol: 'USDC', decimals: 6, logo: 'javascript:alert(1)' } }],
      ['wallet.x402_payment', { ...PAYMENT, grant: { capAmount: '10', windowSeconds: 0 } }],
      ['wallet.x402_payment', { ...PAYMENT, account: { ...ACCOUNT, type: 'Ledger <b>' } }],
    ]) {
      expect(checkMessage(message(kind, view)).valid).toBe(false);
    }
  });
});

// Touch ID, where main offers it (APS-3): the panel asks main to use it.
describe('vault.unlock with Touch ID', () => {
  test('an empty password means Touch ID only where main offers it', () => {
    const offered = render('vault.unlock', { reason: 'send', touchId: true });
    expect(checkMessage(message('vault.unlock', { reason: 'send', touchId: true })).valid).toBe(true);
    expect(offered.body.textContent).toContain('Leave the password empty to unlock with Touch ID.');
    expect(offered.form.choices()).toEqual({ touchId: true });
    inputs(offered.body, 'password')[0].value = 'pw';
    expect(offered.form.choices()).toEqual({ password: 'pw' });
    expect(render('vault.unlock', { reason: 'send' }).form.choices()).toBeNull();
  });
});

describe('the Safe signing boards (APS-3b)', () => {
  const { boardChoices } = require('../../main/approvals/safe-boards');
  const radiosOf = (body) => inputs(body, 'radio');
  const pick = (body, index) => {
    radiosOf(body).forEach((radio, i) => {
      radio.checked = i === index;
    });
    for (const fn of radiosOf(body)[index].listeners.change || []) fn();
  };

  test('a message\'s board: the owners still to sign as choices, main\'s checker takes each; Reject cancels', () => {
    const view = VIEWS['eth.safe_message'];
    const { body, form, heading, approve } = render('eth.safe_message', view);
    expect([heading, approve, KINDS['eth.safe_message'].reject(view)]).toEqual(['Collect signatures', 'Sign', 'Cancel request']);
    const text = body.textContent;
    expect(text).toContain('1 of 2');
    expect(text).toContain('Any 2 of the 3 owners can sign.');
    expect(text).toContain('Declined on the device');
    expect(text).toContain('Team Safe');
    expect(text).not.toContain('session');
    expect(radiosOf(body)).toHaveLength(2);
    expect(form.choices()).toEqual({ action: 'sign', owner: 5 });
    expect(boardChoices('message', view)(form.choices())).toEqual({ action: 'sign', owner: 5 });
    pick(body, 1);
    expect(form.choices()).toEqual({ action: 'sign', owner: 6 });
    expect(boardChoices('message', view)(form.choices())).toEqual({ action: 'sign', owner: 6 });
    // No discard for a message; no owner who has signed.
    expect(boardChoices('message', view)({ action: 'discard' })).toBeNull();
    expect(boardChoices('message', view)({ action: 'sign', owner: 0 })).toBeNull();
    expect(boardChoices('message', view)({ action: 'sign', owner: 5, extra: 1 })).toBeNull();
  });

  test('a send\'s board: the SafeTx main holds, its executor, discard as its own choice; the Approve label follows the choice', () => {
    const view = VIEWS['eth.safe_send'];
    const { body, form } = render('eth.safe_send', view);
    expect(KINDS['eth.safe_send'].reject(view)).toBe('Leave');
    const text = body.textContent;
    expect(text).toContain(OTHER);
    expect(text).toContain('0.4 xDAI');
    expect(text).toContain('Paid by Main Wallet');
    const labels = [];
    form.watch((label) => labels.push(label));
    expect(radiosOf(body)).toHaveLength(3);
    pick(body, 2);
    expect(form.choices()).toEqual({ action: 'discard' });
    expect(boardChoices('send', view)(form.choices())).toEqual({ action: 'discard' });
    pick(body, 0);
    expect(labels).toEqual(['Discard', 'Sign']);
    // The wallet's own board is the same board, with no site.
    expect(render('wallet.safe_board', view).body.textContent).toContain("Your multi-owner account's transaction");
  });

  test('a discard asked again, a superseded SafeTx, and an execution to try again', () => {
    const discard = { ...SEND_BOARD, step: 'discard' };
    const asked = render('eth.safe_send', discard);
    expect([asked.heading, asked.approve, KINDS['eth.safe_send'].reject(discard)]).toEqual(['Discard transaction?', 'Discard', 'Keep']);
    expect(asked.form.choices()).toEqual({ action: 'discard' });
    expect(radiosOf(asked.body)).toHaveLength(0);
    const outdated = render('wallet.safe_board', { ...SEND_BOARD, step: 'superseded' });
    expect([outdated.heading, outdated.approve]).toEqual(['Transaction outdated', 'Discard transaction']);
    expect(outdated.form.choices()).toEqual({ action: 'discard' });
    const funds = { ...SEND_BOARD, collected: 2, step: 'retry', error: { code: 'needs-funds', message: 'insufficient funds' } };
    const retry = render('eth.safe_send', funds);
    expect(retry.approve).toBe("I've added funds: try again");
    expect(retry.body.textContent).toContain('insufficient funds');
    expect(retry.form.choices()).toEqual({ action: 'retry' });
    expect(boardChoices('send', funds)(retry.form.choices())).toEqual({ action: 'retry' });
    // Signing isn't a choice on this step.
    expect(boardChoices('send', funds)({ action: 'sign', owner: 5 })).toBeNull();
  });

  // SAFE-3's PR 9 (the core's Safe backend): an entry from an older version,
  // which no owner signs here, and a Safe changed outside Freedom.
  test('an entry from an older version: its discard, and Send once it already has its threshold', () => {
    const below = { ...SEND_BOARD, step: 'older' };
    expect(checkMessage(message('wallet.safe_board', below)).valid).toBe(true);
    const asked = render('wallet.safe_board', below);
    expect([asked.heading, asked.approve]).toEqual(['Transaction from an older version', 'Discard transaction']);
    expect(asked.body.textContent).toContain("This transaction was started in an older version of Freedom, so its owners can't sign it here.");
    expect(asked.body.textContent).toContain('Discard it and send it again.');
    expect(asked.body.textContent).not.toContain('It executes once enough owners have signed');
    expect(asked.body.textContent).not.toContain('Network fee');
    expect(radiosOf(asked.body)).toHaveLength(0);
    expect(asked.form.choices()).toEqual({ action: 'discard' });
    expect(boardChoices('send', below)({ action: 'send' })).toBeNull();
    expect(boardChoices('send', below)({ action: 'sign', owner: 5 })).toBeNull();

    const ready = { ...SEND_BOARD, collected: 2, step: 'older' };
    const sendable = render('eth.safe_send', ready);
    expect(sendable.approve).toBe('Send');
    expect(sendable.body.textContent).toContain('It already has enough signatures, so you can still send it.');
    expect(sendable.body.textContent).not.toContain('Sign with');
    expect(sendable.body.textContent).toContain('Paid by Main Wallet');
    const labels = [];
    sendable.form.watch((label) => labels.push(label));
    expect(radiosOf(sendable.body)).toHaveLength(2);
    expect(sendable.form.choices()).toEqual({ action: 'send' });
    expect(boardChoices('send', ready)(sendable.form.choices())).toEqual({ action: 'send' });
    pick(sendable.body, 1);
    expect(sendable.form.choices()).toEqual({ action: 'discard' });
    expect(boardChoices('send', ready)(sendable.form.choices())).toEqual({ action: 'discard' });
    pick(sendable.body, 0);
    expect(labels).toEqual(['Discard', 'Send']);
    // A message's board has no Send, and a send's only on this step.
    expect(boardChoices('message', { ...BOARD, collected: 2, step: 'older' })({ action: 'send' })).toBeNull();
    expect(boardChoices('send', { ...SEND_BOARD, collected: 2 })({ action: 'send' })).toBeNull();
  });

  test('a Safe changed outside Freedom: only its discard, what changed named', () => {
    const view = { ...SEND_BOARD, collected: 2, step: 'changed', changed: ['owners', 'module'] };
    expect(checkMessage(message('wallet.safe_board', view)).valid).toBe(true);
    const shown = render('wallet.safe_board', view);
    expect([shown.heading, shown.approve, KINDS['wallet.safe_board'].reject(view)]).toEqual([
      'Account changed outside Freedom',
      'Discard transaction',
      'Leave',
    ]);
    expect(shown.body.textContent).toContain("This account was changed outside Freedom, so Freedom can't sign or send this transaction.");
    expect(shown.body.textContent).toContain('its owners and its modules');
    expect(shown.body.textContent).not.toContain('Network fee');
    expect(radiosOf(shown.body)).toHaveLength(0);
    expect(shown.form.choices()).toEqual({ action: 'discard' });
    expect(boardChoices('send', view)({ action: 'send' })).toBeNull();
    expect(boardChoices('send', view)({ action: 'retry' })).toBeNull();
    // Named by the core's names only, and only on a send's board.
    expect(checkMessage(message('wallet.safe_board', { ...view, changed: ['<b>owners</b>'] })).valid).toBe(false);
    expect(checkMessage(message('eth.safe_message', { ...VIEWS['eth.safe_message'], changed: [] })).valid).toBe(false);
  });

  test.each(['SAFE_UNVERIFIED', 'SAFE_NONCE_BEHIND', 'SAFE_STORE_FULL', 'SAFE_SELF_CALL', 'SAFE_CHANGED', 'SAFE_NOT_PROPOSED'])(
    "the core's refusal (%s) in the wallet's words: an owner's note, and an execution's reason",
    (code) => {
      const { PLAIN_TEXTS } = require('../../main/wallet/safe/errors');
      const text = PLAIN_TEXTS[code];
      const noted = { ...SEND_BOARD, notes: [{ owner: 5, note: 'failed', message: text }] };
      expect(checkMessage(message('wallet.safe_board', noted)).valid).toBe(true);
      expect(render('wallet.safe_board', noted).body.textContent).toContain(text);
      const failed = { ...SEND_BOARD, collected: 2, step: 'retry', error: { code: 'failed', message: text } };
      expect(checkMessage(message('wallet.safe_board', failed)).valid).toBe(true);
      expect(render('wallet.safe_board', failed).body.textContent).toContain(text);
    }
  );

  test('an approval waits on the device of the owner chosen to sign', () => {
    for (const kind of ['eth.safe_message', 'eth.safe_send', 'wallet.safe_board']) {
      const prompt = checkMessage(message(kind, VIEWS[kind]));
      expect(prompt.valid).toBe(true);
      expect(kinds.deviceOf(prompt, { action: 'sign', owner: 5 })).toBe('ledger');
      expect(kinds.deviceOf(prompt, { action: 'sign', owner: 6 })).toBe('remote');
      expect(kinds.deviceOf(prompt, { action: 'sign', owner: 0 })).toBeNull();
      expect(kinds.deviceOf(prompt, { action: 'discard' })).toBeNull();
      expect(kinds.deviceOf(prompt)).toBeNull();
    }
  });

  test('off its schema: a token, a display, an unknown step, a guest named for the wallet\'s board', () => {
    const off = [
      ['eth.safe_message', { ...VIEWS['eth.safe_message'], token: 'session-1' }],
      ['eth.safe_send', { ...SEND_BOARD, display: { label: 'x' } }],
      ['eth.safe_send', { ...SEND_BOARD, step: 'execute' }],
      ['eth.safe_send', { ...SEND_BOARD, owners: [{ ...SEND_BOARD.owners[0], type: 'Ledger <b>' }] }],
      ['eth.safe_send', { ...SEND_BOARD, tx: { ...SEND_BOARD.tx, to: 'javascript:alert(1)' } }],
    ];
    for (const [kind, view] of off) expect(checkMessage(message(kind, view)).valid).toBe(false);
    expect(checkMessage({ ...message('wallet.safe_board', SEND_BOARD), guest: 4 }).valid).toBe(false);
    expect(checkMessage({ ...message('eth.safe_send', SEND_BOARD), guest: null }).valid).toBe(false);
  });
});

// A sign-in to a site over HTTP (#1152), as `main/approvals/wallet-approvals.js`
// builds it: main's message for the page the tab loaded, whose statement and
// nonce are the site's.
describe('a sign-in', () => {
  const SIGN_IN = {
    account: ACCOUNT,
    site: 'club.example',
    message: `club.example wants you to sign in with your Ethereum account:\n${ADDRESS}\n\nSign in to Example Club\n\nURI: https://club.example/\nVersion: 1\nChain ID: 1\nNonce: 8nQ2vLx0mK91\nIssued At: 2026-12-11T18:00:00.000Z`,
  };

  test("main's view fits its schema, asks for no choice, and shows the site, the account and the message", () => {
    expect(checkMessage(message('wallet.sign_in', SIGN_IN)).valid).toBe(true);
    const shown = render('wallet.sign_in', SIGN_IN);
    expect(shown.heading).toBe('Sign In');
    expect(shown.approve).toBe('Sign in');
    expect(shown.form.choices()).toEqual({});
    const text = shown.body.textContent;
    expect(text).toContain('club.example');
    expect(text).toContain(ADDRESS);
    expect(text).toContain('Sign in to Example Club');
    expect(text).toContain("It can't move funds or approve anything else.");
    const ledger = render('wallet.sign_in', { ...SIGN_IN, account: { ...ACCOUNT, type: 'ledger' } });
    expect(ledger.body.textContent).toContain('You confirm this on your Ledger');
  });

  test("the site's statement, hostile, shows as literal text and adds no element", () => {
    const hostile = render('wallet.sign_in', { ...SIGN_IN, message: `${SIGN_IN.message}\n${HOSTILE}` });
    const tags = new Set(hostile.body.all().map((n) => n.tagName));
    for (const tag of ['SCRIPT', 'IMG', 'SVG', 'STYLE', 'A', 'IFRAME', 'FORM', 'OBJECT', 'INPUT']) expect(tags.has(tag)).toBe(false);
    expect(hostile.body.textContent).toContain('<img src=x onerror=');
  });

  test('off its schema: an unknown field, a message past its bound, a guest named', () => {
    expect(checkMessage({ ...message('wallet.sign_in', SIGN_IN), guest: 4 }).valid).toBe(false);
    for (const view of [{ ...SIGN_IN, memo: 'x' }, { ...SIGN_IN, message: 'x'.repeat(8193) }, { ...SIGN_IN, site: 7 }]) {
      expect(checkMessage(message('wallet.sign_in', view)).valid).toBe(false);
    }
  });
});
