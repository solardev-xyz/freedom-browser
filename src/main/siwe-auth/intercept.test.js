const os = require('os');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');
const { Wallet } = require('ethers');

jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'siwe-intercept-'));
const mockTabs = new Map();
jest.mock('electron', () => ({
  app: { getPath: () => mockUserData },
  ipcMain: { handle: jest.fn() },
  webContents: { fromId: (id) => mockTabs.get(id) || null },
}));

const mockRegister = jest.fn();
jest.mock('../webrequest-dispatcher', () => ({
  registerWebRequestHandler: (...args) => mockRegister(...args),
}));
jest.mock('../ipfs/gateway-transport', () => ({ isGatewayTransportRequest: () => false }));

const mockAgentPages = new Set();
jest.mock('../wallet/agent-tab-custody', () => ({
  isAgentPageId: (id) => mockAgentPages.has(id),
}));

// Hardhat accounts #0 and #2: public test keys.
const signer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const otherSigner = new Wallet(
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'
);
const mockWallets = [
  { index: 0, name: 'Main Wallet', address: signer.address, type: 'mnemonic' },
  { index: 1, name: 'Team', address: '0x1111111111111111111111111111111111111111', type: 'safe' },
];
// Which account signs in, as the identity core answers it over the
// suite's wallets (test/helpers/accounts-resolve-core.js); `mockFile`, when
// a test sets it, is the file the core reads instead.
let mockFile = null;
jest.mock('../wallet/account-resolve', () =>
  require('../../../test/helpers/accounts-resolve-core').accountResolveFor(() => mockFile ?? { derivedWallets: mockWallets })
);

// The account's signer, as the core signs under the sign-in token: by
// default the account's own signature over the message; a test may answer
// otherwise.
let mockSign = null;
const mockSigned = [];
// The address the account's signer signs as: its record's, unless a test
// says the key is another (`mockKey.address`).
const mockKey = { address: null };
jest.mock('../wallet/signers', () => ({
  getSigner: (walletIndex, authorized) => ({
    getAddress: async () => mockKey.address ?? mockWallets.find((wallet) => wallet.index === walletIndex)?.address,
    signMessage: async (message) => {
      await authorized.beforeSign?.();
      mockSigned.push({ walletIndex, message, confirmation: authorized.confirmation });
      return mockSign(message);
    },
  }),
}));
// The token the approvals document's approval minted: read as the core binds
// it, and burnt however the sign-in ends.
const mockBurnt = [];
jest.mock('../wallet/signing-confirmation', () => ({
  KINDS: { SIGN_IN: 'sign-in' },
  confirmationFor: (token, kind, walletIndex, message) => {
    if (token !== 'token-1') throw new Error('unknown or already used confirmation');
    return { token, kind, account: walletIndex, payload: { message } };
  },
  withConfirmation: async (token, fn) => {
    try {
      return await fn();
    } finally {
      mockBurnt.push(token);
    }
  },
}));

// The SOCKS endpoint Freedom routes `.onion` through, or null with Tor off.
let mockOnionEndpoint = null;
jest.mock('../tor-manager', () => ({
  getOnionRoutingEndpoint: () => mockOnionEndpoint,
}));

const IPC = require('../../shared/ipc-channels');
const siwe = require('./intercept');

const TAB = 7;
const URL_ = 'https://club.example/members';
const CHALLENGE =
  'SIWE realm="club.example", nonce=abc12345xyz, chain-id=1, statement="Sign in to Example Club"';

function makeTab(id, url = URL_) {
  const tab = new EventEmitter();
  tab.isDestroyed = () => false;
  tab.getURL = () => url;
  // Like the real one, settles only when the page has loaded: after the
  // request (and its headers) went out.
  tab.loadURL = jest.fn(() => new Promise(() => {}));
  tab.hostWebContents = { send: jest.fn(), isDestroyed: () => false };
  mockTabs.set(id, tab);
  return tab;
}

function response(overrides = {}) {
  return {
    id: 101,
    url: URL_,
    method: 'GET',
    resourceType: 'mainFrame',
    statusCode: 401,
    webContentsId: TAB,
    responseHeaders: { 'WWW-Authenticate': [CHALLENGE] },
    ...overrides,
  };
}

function sentChallenge(tab) {
  const call = tab.hostWebContents.send.mock.calls.find(
    ([channel]) => channel === IPC.SIWE_CHALLENGE
  );
  return call?.[1];
}

let tab;

/** The card's Sign in, approved: from the chrome that hosts the tab. */
const complete = (walletIndex, id, confirmation = 'token-1') =>
  siwe.complete(tab.hostWebContents, { id, walletIndex, confirmation });

beforeEach(() => {
  mockOnionEndpoint = null;
  mockSign = (message) => signer.signMessage(message);
  mockSigned.length = 0;
  mockBurnt.length = 0;
  siwe._resetForTests();
  mockTabs.clear();
  mockAgentPages.clear();
  fs.rmSync(path.join(mockUserData, 'siwe-accounts.json'), { force: true });
  fs.rmSync(path.join(mockUserData, 'siwe-accounts.json.tmp'), { force: true });
  tab = makeTab(TAB);
});

afterAll(() => {
  fs.rmSync(mockUserData, { recursive: true, force: true });
});

describe('installSiweInterception', () => {
  test('registers the detector and the injector under siwe- names', () => {
    siwe.installSiweInterception();
    expect(mockRegister).toHaveBeenCalledWith(
      'onHeadersReceived',
      'siwe-detect',
      expect.any(Function)
    );
    expect(mockRegister).toHaveBeenCalledWith(
      'onBeforeSendHeaders',
      'siwe-inject',
      expect.any(Function)
    );
  });
});

describe('detectHandler', () => {
  test("passes the 401 through and tells the tab's window", () => {
    expect(siwe.detectHandler(response())).toBeNull();
    expect(sentChallenge(tab)).toMatchObject({
      webContentsId: TAB,
      url: URL_,
      origin: 'https://club.example',
      domain: 'club.example',
      statement: 'Sign in to Example Club',
      chainId: 1,
      rememberedAddress: null,
    });
  });

  test.each([
    ['another status', { statusCode: 403 }],
    ['a subresource', { resourceType: 'xhr' }],
    ['a POST', { method: 'POST' }],
    ['no SIWE challenge', { responseHeaders: { 'WWW-Authenticate': ['Basic realm="x"'] } }],
    [
      'a challenge for another host',
      {
        responseHeaders: {
          'WWW-Authenticate': ['SIWE realm="evil.example", nonce=abc12345, chain-id=1'],
        },
      },
    ],
    ['plain http to a remote host', { url: 'http://club.example/members' }],
  ])('ignores %s', (_label, overrides) => {
    siwe.detectHandler(response(overrides));
    expect(tab.hostWebContents.send).not.toHaveBeenCalled();
  });

  test('ignores a tab the Agent is driving', () => {
    mockAgentPages.add(TAB);
    siwe.detectHandler(response());
    expect(tab.hostWebContents.send).not.toHaveBeenCalled();
  });

  test('a newer challenge in the tab replaces the older one', () => {
    siwe.detectHandler(response());
    const first = sentChallenge(tab);
    tab.hostWebContents.send.mockClear();
    siwe.detectHandler(response({ id: 102 }));
    const second = sentChallenge(tab);
    expect(second.id).not.toBe(first.id);
    expect(siwe.getChallenge({ id: first.id })).toBeNull();
    expect(siwe.getChallenge({ id: second.id })).toMatchObject({ id: second.id });
  });

  test('leaving the page drops the challenge and tells the window', () => {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    tab.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(siwe.getChallenge({ id })).toBeNull();
    expect(tab.hostWebContents.send).toHaveBeenCalledWith(IPC.SIWE_CHALLENGE_CLOSED, { id });
  });

  test('a same-document or subframe navigation keeps it', () => {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    tab.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    tab.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    expect(siwe.getChallenge({ id })).not.toBeNull();
  });
});

describe('prepare and complete', () => {
  async function prepared(walletIndex = 0) {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    const result = await siwe.prepare({ id, walletIndex });
    return { id, ...result };
  }

  test('builds the message for the chosen account, bound to the page', async () => {
    const { success, address, message } = await prepared();
    expect(success).toBe(true);
    expect(address).toBe(signer.address);
    expect(message).toMatch(/^club\.example wants you to sign in with your Ethereum account:\n/);
    expect(message).toContain(`\n${signer.address}\n\nSign in to Example Club\n\nURI: ${URL_}\n`);
    expect(message).toContain('\nChain ID: 1\nNonce: abc12345xyz\nIssued At: ');
  });

  test('refuses a Safe account and an unknown one', async () => {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    expect(await siwe.prepare({ id, walletIndex: 1 })).toMatchObject({
      success: false,
      code: 'unsupported_account',
    });
    expect(await siwe.prepare({ id, walletIndex: 9 })).toMatchObject({
      success: false,
      code: 'no_account',
    });
  });

  // Codex's eighth look at #1566: the message is prepared from the core's
  // answer for the account, as the token for it is checked: two records at
  // its index, or a path the vault refuses, prepare nothing.
  test("prepares from the core's answer: two records or a refused path prepare nothing", async () => {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    try {
      mockFile = { derivedWallets: [mockWallets[0], { ...mockWallets[0], name: 'Again' }] };
      expect(await siwe.prepare({ id, walletIndex: 0 })).toMatchObject({
        success: false,
        code: 'no_account',
        error: expect.stringMatching(/^Two accounts in your wallet/),
      });
      mockFile = { derivedWallets: [{ ...mockWallets[0], path: 7 }] };
      expect(await siwe.prepare({ id, walletIndex: 0 })).toMatchObject({
        success: false,
        code: 'no_account',
        error: expect.stringMatching(/derivation path/),
      });
    } finally {
      mockFile = null;
    }
  });

  test('a good signature reloads the page and the header goes on that request once', async () => {
    const { id, message } = await prepared();
    const signature = await signer.signMessage(message);

    expect(await complete(0, id)).toEqual({ success: true });
    expect(tab.loadURL).toHaveBeenCalledWith(URL_);
    expect(siwe.getChallenge({ id })).toBeNull();

    // The reload's own navigation must not be mistaken for leaving.
    tab.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(tab.hostWebContents.send).not.toHaveBeenCalledWith(IPC.SIWE_CHALLENGE_CLOSED, { id });

    const request = {
      id: 201,
      url: URL_,
      resourceType: 'mainFrame',
      webContentsId: TAB,
      requestHeaders: { authorization: 'Basic x' },
    };
    const injected = siwe.injectHandler(request);
    expect(Object.keys(injected.requestHeaders)).toEqual(['Authorization']);
    const token = injected.requestHeaders.Authorization.match(/^SIWE result="([^"]+)"$/)[1];
    expect(JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))).toEqual({
      message,
      signature,
    });

    expect(siwe.injectHandler({ ...request, id: 202 })).toBeNull();
  });

  test('the header never goes to another URL, tab or a subresource', async () => {
    const { id } = await prepared();
    await complete(0, id);
    const base = {
      id: 201,
      url: URL_,
      resourceType: 'mainFrame',
      webContentsId: TAB,
      requestHeaders: {},
    };
    expect(siwe.injectHandler({ ...base, url: 'https://club.example/other' })).toBeNull();
    expect(siwe.injectHandler({ ...base, webContentsId: 8 })).toBeNull();
    expect(siwe.injectHandler({ ...base, resourceType: 'xhr' })).toBeNull();
    expect(siwe.injectHandler(base)).not.toBeNull();
  });

  test('the header goes on the GET reload only, never a form POST to the same URL', async () => {
    const { id } = await prepared();
    await complete(0, id);
    const base = {
      id: 201,
      url: URL_,
      resourceType: 'mainFrame',
      webContentsId: TAB,
      requestHeaders: {},
    };
    expect(siwe.injectHandler({ ...base, method: 'POST' })).toBeNull();
    expect(siwe.injectHandler({ ...base, method: 'GET' })).not.toBeNull();
  });

  test('a reload that fails leaves no header waiting for a later load', async () => {
    tab.loadURL.mockImplementation(() => Promise.reject(new Error('ERR_CONNECTION_REFUSED')));
    const { id } = await prepared();
    await complete(0, id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      siwe.injectHandler({
        id: 201,
        url: URL_,
        resourceType: 'mainFrame',
        webContentsId: TAB,
        requestHeaders: {},
      })
    ).toBeNull();
  });

  test('a reload that finished leaves no header behind either', async () => {
    tab.loadURL.mockImplementation(() => Promise.resolve());
    const { id } = await prepared();
    await complete(0, id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      siwe.injectHandler({
        id: 201,
        url: URL_,
        resourceType: 'mainFrame',
        webContentsId: TAB,
        requestHeaders: {},
      })
    ).toBeNull();
  });

  test('a tab the Agent took while the card was open is not signed in', async () => {
    const { id } = await prepared();
    mockAgentPages.add(TAB);
    expect(await complete(0, id)).toMatchObject({
      success: false,
      code: 'stale',
    });
    expect(tab.loadURL).not.toHaveBeenCalled();
  });

  test('a tab the Agent took before the reload left does not get the header', async () => {
    const { id } = await prepared();
    await complete(0, id);
    mockAgentPages.add(TAB);
    expect(
      siwe.injectHandler({
        id: 201,
        url: URL_,
        resourceType: 'mainFrame',
        webContentsId: TAB,
        requestHeaders: {},
      })
    ).toBeNull();
  });

  test('a challenge whose tab the Agent took is no longer open', () => {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    mockAgentPages.add(TAB);
    expect(siwe.getChallenge({ id })).toBeNull();
    mockAgentPages.clear();
    expect(siwe.getChallenge({ id })).toBeNull();
  });

  test('preparing for a tab the Agent took drops the challenge', async () => {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    mockAgentPages.add(TAB);
    expect(await siwe.prepare({ id, walletIndex: 0 })).toMatchObject({
      success: false,
      code: 'stale',
    });
    expect(tab.hostWebContents.send).toHaveBeenCalledWith(IPC.SIWE_CHALLENGE_CLOSED, { id });
  });

  test('a site that still answers 401 is not asked again for that response', async () => {
    const { id } = await prepared();
    await complete(0, id);
    siwe.injectHandler({
      id: 301,
      url: URL_,
      resourceType: 'mainFrame',
      webContentsId: TAB,
      requestHeaders: {},
    });
    tab.hostWebContents.send.mockClear();

    siwe.detectHandler(response({ id: 301 }));
    expect(tab.hostWebContents.send).not.toHaveBeenCalled();

    // A later, fresh load asks again.
    siwe.detectHandler(response({ id: 302 }));
    expect(sentChallenge(tab)).toBeDefined();
  });

  test('remembers the account for the site', async () => {
    const { id } = await prepared();
    await complete(0, id);
    tab.hostWebContents.send.mockClear();
    siwe.detectHandler(response({ id: 400 }));
    expect(sentChallenge(tab).rememberedAddress).toBe(signer.address);
    expect(fs.existsSync(path.join(mockUserData, 'siwe-accounts.json'))).toBe(true);
  });

  test('forgets every remembered account, on disk too', async () => {
    const { id } = await prepared();
    await complete(0, id);
    siwe.forgetAllAccounts();
    expect(fs.existsSync(path.join(mockUserData, 'siwe-accounts.json'))).toBe(false);
    tab.hostWebContents.send.mockClear();
    siwe.detectHandler(response({ id: 401 }));
    expect(sentChallenge(tab).rememberedAddress).toBeNull();
    // Not cached either: a fresh read of the store finds nothing.
    siwe._resetForTests();
    siwe.detectHandler(response({ id: 402 }));
    expect(sentChallenge(tab).rememberedAddress).toBeNull();
  });

  test('forgetting accounts also removes a temp copy a crashed save left behind', async () => {
    const { id } = await prepared();
    await complete(0, id);
    const file = path.join(mockUserData, 'siwe-accounts.json');
    const temp = `${file}.tmp`;
    // What saveStore leaves when the app dies between its write and rename.
    fs.copyFileSync(file, temp);
    expect(fs.readFileSync(temp, 'utf8')).toContain(signer.address);
    siwe.forgetAllAccounts();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(temp)).toBe(false);
  });

  test('a temp copy that cannot be removed does not stop the main file going', async () => {
    const { id } = await prepared();
    await complete(0, id);
    const file = path.join(mockUserData, 'siwe-accounts.json');
    const temp = `${file}.tmp`;
    fs.mkdirSync(temp); // rmSync without `recursive` refuses a directory
    try {
      expect(() => siwe.forgetAllAccounts()).not.toThrow();
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test('forgetting accounts never throws when the file cannot be removed', () => {
    const file = path.join(mockUserData, 'siwe-accounts.json');
    fs.mkdirSync(file); // rmSync without `recursive` refuses a directory
    try {
      expect(() => siwe.forgetAllAccounts()).not.toThrow();
    } finally {
      fs.rmSync(file, { recursive: true, force: true });
    }
  });

  test('refuses a signature from another account', async () => {
    const { id } = await prepared();
    mockSign = (message) => otherSigner.signMessage(message);
    expect(await complete(0, id)).toMatchObject({
      success: false,
      code: 'bad_signature',
    });
    expect(tab.loadURL).not.toHaveBeenCalled();
  });

  test('refuses a signature over another message', async () => {
    const { id } = await prepared();
    mockSign = (message) => signer.signMessage(message.replace('club.example', 'evil.example'));
    expect(await complete(0, id)).toMatchObject({
      success: false,
      code: 'bad_signature',
    });
  });

  test('refuses when nothing was prepared for the account', async () => {
    await prepared(0);
    const { id } = sentChallenge(tab);
    expect(await complete(3, id)).toMatchObject({
      success: false,
      code: 'not_prepared',
    });
  });

  test('refuses when the tab moved to another site', async () => {
    const { id } = await prepared();
    tab.getURL = () => 'https://evil.example/';
    expect(await complete(0, id)).toMatchObject({
      success: false,
      code: 'stale',
    });
    expect(tab.loadURL).not.toHaveBeenCalled();
  });

  test('refuses a cancelled or unknown challenge', async () => {
    const { id } = await prepared();
    siwe.cancel({ id });
    expect(await complete(0, id)).toMatchObject({
      success: false,
      code: 'stale',
    });
    expect(await siwe.prepare({ id: 'nope', walletIndex: 0 })).toMatchObject({
      success: false,
      code: 'stale',
    });
  });

  test('refuses an expired challenge', async () => {
    jest.useFakeTimers({ now: Date.now() });
    try {
      const { id } = await prepared();
      jest.setSystemTime(Date.now() + 11 * 60 * 1000);
      expect(await complete(0, id)).toMatchObject({
        success: false,
        code: 'expired',
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

// The token flow (freedom-core design 0012, `sign-in`): the account signs
// main's own message under the approvals document's token, which is burnt
// however the sign-in ends.
describe('signing under the sign-in token', () => {
  async function prepared(walletIndex = 0) {
    siwe.detectHandler(response());
    const { id } = sentChallenge(tab);
    const result = await siwe.prepare({ id, walletIndex });
    return { id, ...result };
  }

  // Codex's ninth look at #1566: a vault account unlocked after the message
  // was prepared may be another key than the address the message names
  // (the one the card showed): nothing is signed.
  test('an account that now signs as another address than the message names signs nothing', async () => {
    const { id } = await prepared();
    mockKey.address = otherSigner.address;
    try {
      expect(await complete(0, id)).toMatchObject({ success: false, code: 'bad_signature', error: expect.stringMatching(/^This account signs as another address/) });
      expect(mockSigned).toEqual([]);
    } finally {
      mockKey.address = null;
    }
  });

  test('the account signs the prepared message with the token, once', async () => {
    const { id, message } = await prepared();
    expect(await complete(0, id)).toEqual({ success: true });
    expect(mockSigned).toEqual([
      {
        walletIndex: 0,
        message,
        confirmation: { token: 'token-1', kind: 'sign-in', account: 0, payload: { message } },
      },
    ]);
    expect(mockBurnt).toEqual(['token-1']);
  });

  test('only for the chrome that hosts the tab', async () => {
    const { id } = await prepared();
    const other = { send: jest.fn(), isDestroyed: () => false };
    expect(
      await siwe.complete(other, { id, walletIndex: 0, confirmation: 'token-1' })
    ).toMatchObject({
      success: false,
      code: 'stale',
    });
    expect(mockSigned).toEqual([]);
    expect(mockBurnt).toEqual(['token-1']);
    expect(() => siwe.signInApprovalRequest(other, { id }, 0)).toThrow(
      'not on a tab of this window'
    );
  });

  test("the approvals document's request is main's own message", async () => {
    const { id, message } = await prepared();
    expect(siwe.signInApprovalRequest(tab.hostWebContents, { id }, 0)).toEqual({
      message,
      site: 'club.example',
      webContentsId: TAB,
    });
    expect(() => siwe.signInApprovalRequest(tab.hostWebContents, { id }, 3)).toThrow(
      'Nothing was prepared'
    );
    siwe.cancel({ id });
    expect(() => siwe.signInApprovalRequest(tab.hostWebContents, { id }, 0)).toThrow(
      'no longer open'
    );
  });

  test('a token the panel never minted signs nothing', async () => {
    const { id } = await prepared();
    expect(await complete(0, id, 'forged')).toMatchObject({ success: false });
    expect(mockSigned).toEqual([]);
    expect(mockBurnt).toEqual(['forged']);
    expect(tab.loadURL).not.toHaveBeenCalled();
  });

  test('a page that left while the device asked is not signed in', async () => {
    const { id } = await prepared();
    mockSign = async (message) => {
      tab.getURL = () => 'https://evil.example/';
      return signer.signMessage(message);
    };
    expect(await complete(0, id)).toMatchObject({ success: false, code: 'stale' });
    expect(tab.loadURL).not.toHaveBeenCalled();
  });

  test('the Agent taking the tab before the key is asked stops the signature', async () => {
    const { id } = await prepared();
    let asked = false;
    mockSign = async (message) => {
      asked = true;
      return signer.signMessage(message);
    };
    // Taken after the checks before signing, before the signer's own last
    // check.
    let reads = 0;
    tab.getURL = () => {
      reads += 1;
      if (reads === 1) mockAgentPages.add(TAB);
      return URL_;
    };
    expect(await complete(0, id)).toMatchObject({ success: false, code: 'stale' });
    expect(asked).toBe(false);
  });

  test("a signer's failure is the card's, with its code", async () => {
    const { id } = await prepared();
    mockSign = async () => {
      throw Object.assign(new Error('Vault is locked'), { code: 'vault_locked' });
    };
    expect(await complete(0, id)).toEqual({
      success: false,
      error: 'Vault is locked',
      code: 'vault_locked',
    });
    expect(tab.loadURL).not.toHaveBeenCalled();
  });
});

// An onion service without HTTPS: its address is its key and Tor encrypts
// the traffic, so it is as safe as HTTPS, but only if the load really went
// over Tor (#1152).
describe('a plain-HTTP onion service', () => {
  const ONION = '2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion';
  const ONION_URL = `http://${ONION}/members`;
  const ONION_CHALLENGE = `SIWE realm="${ONION}", nonce=abc12345xyz, chain-id=1`;
  const TOR = '127.0.0.1:9150';
  const viaProxy = (proxy) => ({ session: { resolveProxy: jest.fn(async () => proxy) } });
  const onionResponse = (overrides = {}) =>
    response({
      url: ONION_URL,
      responseHeaders: { 'WWW-Authenticate': [ONION_CHALLENGE] },
      ...overrides,
    });

  beforeEach(() => {
    tab = makeTab(TAB, ONION_URL);
  });

  test("asks the user when the page came over Freedom's Tor proxy", async () => {
    mockOnionEndpoint = TOR;
    const context = viaProxy(`SOCKS5 ${TOR}`);

    await expect(siwe.detectHandler(onionResponse(), context)).resolves.toBeNull();
    expect(context.session.resolveProxy).toHaveBeenCalledWith(ONION_URL);
    expect(sentChallenge(tab)).toMatchObject({ origin: `http://${ONION}` });

    const { id } = sentChallenge(tab);
    const { message } = await siwe.prepare({ id, walletIndex: 0 });
    // The http scheme is part of what the user signs.
    expect(message.startsWith(`http://${ONION} wants you to sign in`)).toBe(true);
  });

  test.each([
    ['Tor is off', null, 'DIRECT'],
    ['the session sends it DIRECT', TOR, 'DIRECT'],
    ['another SOCKS proxy routes it', TOR, 'SOCKS5 10.0.0.1:1080'],
  ])('ignores the challenge when %s', async (_why, endpoint, proxy) => {
    mockOnionEndpoint = endpoint;
    await siwe.detectHandler(onionResponse(), viaProxy(proxy));
    expect(sentChallenge(tab)).toBeUndefined();
  });

  test('trusts Tor on this machine only, never a SOCKS proxy elsewhere on the network', async () => {
    for (const [endpoint, trusted] of [
      ['192.168.1.20:9050', false],
      ['tor.example:9050', false],
      ['localhost:9050', true],
      ['[::1]:9050', true],
    ]) {
      siwe._resetForTests();
      tab.hostWebContents.send.mockClear();
      mockOnionEndpoint = endpoint;
      await siwe.detectHandler(onionResponse(), viaProxy(`SOCKS5 ${endpoint}`));
      expect([endpoint, Boolean(sentChallenge(tab))]).toEqual([endpoint, trusted]);
    }
  });

  test('a navigation during the lookup makes its answer stale', async () => {
    mockOnionEndpoint = TOR;
    let answer;
    const context = {
      session: { resolveProxy: jest.fn(() => new Promise((resolve) => (answer = resolve))) },
    };
    const detecting = siwe.detectHandler(onionResponse(), context);
    // The user goes to an HTTPS page that asks to sign in too.
    tab.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    siwe.detectHandler(response({ id: 103 }));
    const newer = sentChallenge(tab);
    expect(newer).toMatchObject({ origin: 'https://club.example' });

    answer(`SOCKS5 ${TOR}`);
    await detecting;
    // The newer challenge stays; the onion card never opens.
    expect(siwe.getChallenge({ id: newer.id })).not.toBeNull();
    const challenges = tab.hostWebContents.send.mock.calls.filter(
      ([channel]) => channel === IPC.SIWE_CHALLENGE
    );
    expect(challenges).toHaveLength(1);
    expect(tab.listenerCount('did-start-navigation')).toBe(1); // only the newer card's watch
  });

  test('a same-document navigation during the lookup does not', async () => {
    mockOnionEndpoint = TOR;
    let answer;
    const context = {
      session: { resolveProxy: jest.fn(() => new Promise((resolve) => (answer = resolve))) },
    };
    const detecting = siwe.detectHandler(onionResponse(), context);
    tab.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    answer(`SOCKS5 ${TOR}`);
    await detecting;
    expect(sentChallenge(tab)).toMatchObject({ origin: `http://${ONION}` });
  });

  test('the Agent taking the tab during the lookup ends the sign-in', async () => {
    mockOnionEndpoint = TOR;
    let answer;
    const context = {
      session: { resolveProxy: jest.fn(() => new Promise((resolve) => (answer = resolve))) },
    };
    const detecting = siwe.detectHandler(onionResponse(), context);
    mockAgentPages.add(TAB);
    answer(`SOCKS5 ${TOR}`);
    await detecting;
    expect(sentChallenge(tab)).toBeUndefined();
  });

  test.each([
    ['Tor stops', null],
    ['Tor moves to a proxy elsewhere', '192.168.1.20:9050'],
  ])('an answer is stale if %s while the session answers', async (_why, after) => {
    mockOnionEndpoint = TOR;
    let answer;
    const lookup = () => ({
      session: { resolveProxy: jest.fn(() => new Promise((resolve) => (answer = resolve))) },
    });
    const detecting = siwe.detectHandler(onionResponse(), lookup());
    mockOnionEndpoint = after;
    answer(`SOCKS5 ${TOR}`);
    await detecting;
    expect(sentChallenge(tab)).toBeUndefined();
  });

  test('ignores it when the session cannot say how it routes the page', async () => {
    mockOnionEndpoint = TOR;
    await siwe.detectHandler(onionResponse(), {
      session: { resolveProxy: jest.fn(async () => Promise.reject(new Error('gone'))) },
    });
    await siwe.detectHandler(onionResponse({ id: 102 }), {});
    expect(sentChallenge(tab)).toBeUndefined();
  });

  async function signedIn() {
    mockOnionEndpoint = TOR;
    await siwe.detectHandler(onionResponse(), viaProxy(`SOCKS5 ${TOR}`));
    const { id } = sentChallenge(tab);
    await siwe.prepare({ id, walletIndex: 0 });
    expect(await complete(0, id)).toEqual({ success: true });
    return {
      id: 201,
      url: ONION_URL,
      resourceType: 'mainFrame',
      webContentsId: TAB,
      requestHeaders: {},
    };
  }

  test('sends the signed header on the reload while Tor still routes it', async () => {
    const request = await signedIn();
    const injected = await siwe.injectHandler(request, viaProxy(`SOCKS5 ${TOR}`));
    expect(injected.requestHeaders.Authorization).toMatch(/^SIWE result="/);
  });

  test('no signed header if the Agent takes the tab while the route is checked', async () => {
    const request = await signedIn();
    let answer;
    const injecting = siwe.injectHandler(request, {
      session: { resolveProxy: jest.fn(() => new Promise((resolve) => (answer = resolve))) },
    });
    mockAgentPages.add(TAB);
    answer(`SOCKS5 ${TOR}`);
    await expect(injecting).resolves.toBeNull();
  });

  test('no signed header if Tor stops while the route is checked', async () => {
    const request = await signedIn();
    let answer;
    const injecting = siwe.injectHandler(request, {
      session: { resolveProxy: jest.fn(() => new Promise((resolve) => (answer = resolve))) },
    });
    mockOnionEndpoint = null;
    answer(`SOCKS5 ${TOR}`);
    await expect(injecting).resolves.toBeNull();
  });

  test('drops the signed header if Tor stopped before the reload', async () => {
    const request = await signedIn();
    mockOnionEndpoint = null;
    await expect(siwe.injectHandler(request, viaProxy('DIRECT'))).resolves.toBeNull();
    // Gone for good: a later request does not get it either.
    mockOnionEndpoint = TOR;
    expect(siwe.injectHandler({ ...request, id: 202 }, viaProxy(`SOCKS5 ${TOR}`))).toBeNull();
  });
});
