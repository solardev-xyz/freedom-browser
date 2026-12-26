const originalWindow = global.window;

const loadNavigationUtils = async () => {
  jest.resetModules();
  global.window = {
    location: { href: 'file:///app/index.html' },
    internalPages: { routable: {} },
  };

  return import('./navigation-utils.js');
};

describe('navigation-utils', () => {
  afterEach(() => {
    global.window = originalWindow;
  });

  describe('resolveProtocolIconType', () => {
    test('defaults to http and handles dweb protocols', async () => {
      const { resolveProtocolIconType } = await loadNavigationUtils();

      expect(resolveProtocolIconType({ value: '' })).toBe('http');
      expect(resolveProtocolIconType({ value: 'bzz://hash' })).toBe('swarm');
      expect(resolveProtocolIconType({ value: 'ipfs://cid' })).toBe('ipfs');
      expect(resolveProtocolIconType({ value: 'ipns://name' })).toBe('ipns');
      expect(
        resolveProtocolIconType({
          value: 'web3://0x0000000000000000000000000000000000000000.eip155-1/',
        })
      ).toBe('onchain');
      expect(resolveProtocolIconType({ value: 'https://example.com' })).toBe('https');
    });

    test('maps ens names through resolved protocols', async () => {
      const { resolveProtocolIconType } = await loadNavigationUtils();

      expect(
        resolveProtocolIconType({
          value: 'ens://vitalik.eth',
          ensProtocols: new Map([['vitalik.eth', 'ipfs']]),
        })
      ).toBe('ipfs');
      expect(
        resolveProtocolIconType({
          value: 'vitalik.eth/docs',
          ensProtocols: new Map(),
        })
      ).toBe('http');
      expect(
        resolveProtocolIconType({
          value: 'vitalik.eth/docs',
          ensProtocols: new Map([['vitalik.eth', 'ipfs']]),
        })
      ).toBe('ipfs');
    });

    test('transport scheme wins over ens lookup for transport-prefixed display urls', async () => {
      const { resolveProtocolIconType } = await loadNavigationUtils();

      // After ENS resolution the address bar shows `bzz://name.eth`,
      // `ipfs://name.eth`, or `ipns://name.eth`. The icon must follow the
      // transport scheme even when the host is an ENS name (and even when
      // there's no path / trailing slash to distinguish it).
      expect(
        resolveProtocolIconType({
          value: 'bzz://meinhard.eth',
          ensProtocols: new Map([['meinhard.eth', 'bzz']]),
        })
      ).toBe('swarm');
      expect(
        resolveProtocolIconType({
          value: 'ipfs://vitalik.eth',
          ensProtocols: new Map([['vitalik.eth', 'ipfs']]),
        })
      ).toBe('ipfs');
      expect(
        resolveProtocolIconType({
          value: 'ipns://app.uniswap.eth/swap',
          ensProtocols: new Map(),
        })
      ).toBe('ipns');
      expect(resolveProtocolIconType({ value: 'bzz://meinhard.eth/path' })).toBe('swarm');
    });

    test('uses the neutral globe for internal pages and identifies Radicle URLs', async () => {
      const { resolveProtocolIconType } = await loadNavigationUtils();

      // Internal pages reuse the neutral http globe so the address bar
      // always shows *something* — and never falls back to a stale ENS
      // trust shield left behind by a previous navigation.
      expect(resolveProtocolIconType({ value: 'freedom://history' })).toBe('http');
      expect(resolveProtocolIconType({ value: 'freedom://settings' })).toBe('http');
      expect(resolveProtocolIconType({ value: 'rad://rid' })).toBe('radicle');
    });

    test('prefers secure icon when the page is marked secure', async () => {
      const { resolveProtocolIconType } = await loadNavigationUtils();

      expect(
        resolveProtocolIconType({
          value: 'example.com',
          currentPageSecure: true,
        })
      ).toBe('https');
    });
  });

  describe('buildRadicleDisabledUrl', () => {
    test('creates a rad-browser disabled url and preserves input', async () => {
      const { buildRadicleDisabledUrl } = await loadNavigationUtils();

      expect(buildRadicleDisabledUrl('file:///app/index.html')).toBe(
        'file:///app/pages/rad-browser.html?error=disabled'
      );
      expect(buildRadicleDisabledUrl('file:///app/index.html', 'rad://zabc')).toBe(
        'file:///app/pages/rad-browser.html?error=disabled&input=rad%3A%2F%2Fzabc'
      );
    });
  });

  describe('resolveTrustBadge', () => {
    const verifiedTrust = { level: 'verified', agreed: ['a', 'b'], queried: ['a', 'b', 'c'] };
    const conflictTrust = { level: 'conflict', agreed: [], dissented: ['a', 'b'] };

    test('returns null for non-ENS URLs', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([['vitalik.eth', verifiedTrust]]);

      expect(resolveTrustBadge({ value: 'https://example.com', ensTrustByName })).toBeNull();
      expect(resolveTrustBadge({ value: 'bzz://hash', ensTrustByName })).toBeNull();
      expect(resolveTrustBadge({ value: 'freedom://history', ensTrustByName })).toBeNull();
      expect(resolveTrustBadge({ value: '', ensTrustByName })).toBeNull();
    });

    test('returns null when the ENS name has no trust entry', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([['other.eth', verifiedTrust]]);

      expect(resolveTrustBadge({ value: 'ens://vitalik.eth', ensTrustByName })).toBeNull();
    });

    test('returns badge for ens:// URLs with trust entry', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([['vitalik.eth', verifiedTrust]]);

      const badge = resolveTrustBadge({ value: 'ens://vitalik.eth', ensTrustByName });

      expect(badge).toEqual({
        level: 'verified',
        name: 'vitalik.eth',
        trust: verifiedTrust,
      });
    });

    test('returns badge for bare .eth, .box, .wei, and .gwei URLs', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([
        ['vitalik.eth', verifiedTrust],
        ['example.box', conflictTrust],
        ['alice.wei', { ...verifiedTrust, system: 'wns' }],
        ['apoorv.gwei', { ...verifiedTrust, system: 'gns' }],
      ]);

      expect(resolveTrustBadge({ value: 'vitalik.eth', ensTrustByName }).level).toBe('verified');
      expect(resolveTrustBadge({ value: 'example.box', ensTrustByName }).level).toBe('conflict');
      expect(resolveTrustBadge({ value: 'alice.wei', ensTrustByName }).trust.system).toBe('wns');
      expect(resolveTrustBadge({ value: 'apoorv.gwei', ensTrustByName }).trust.system).toBe('gns');
    });

    test('strips path and is case-insensitive', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([['vitalik.eth', verifiedTrust]]);

      expect(resolveTrustBadge({ value: 'ens://vitalik.eth/profile', ensTrustByName }).level).toBe(
        'verified'
      );
      expect(resolveTrustBadge({ value: 'VITALIK.ETH', ensTrustByName }).level).toBe('verified');
      expect(resolveTrustBadge({ value: 'ENS://Vitalik.ETH/x', ensTrustByName }).level).toBe(
        'verified'
      );
      expect(
        resolveTrustBadge({ value: 'vitalik.eth/path?q=1#frag', ensTrustByName }).level
      ).toBe('verified');
    });

    test('returns badge for transport-prefixed ENS hosts', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([
        ['meinhard.eth', verifiedTrust],
        ['vitalik.eth', conflictTrust],
      ]);

      expect(resolveTrustBadge({ value: 'bzz://meinhard.eth', ensTrustByName }).level).toBe(
        'verified'
      );
      expect(resolveTrustBadge({ value: 'bzz://meinhard.eth/path', ensTrustByName }).level).toBe(
        'verified'
      );
      expect(resolveTrustBadge({ value: 'ipfs://vitalik.eth', ensTrustByName }).level).toBe(
        'conflict'
      );
      expect(resolveTrustBadge({ value: 'ipns://vitalik.eth/x', ensTrustByName }).level).toBe(
        'conflict'
      );
    });

    test('returns an onchain badge only when provenance matches the URL identity', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const contract = '0x00000095643cffa7d9fae407a84dfcb6406456c6';
      const provenance = {
        chainId: 1,
        contract,
        trust: { level: 'verified', method: 'myotis' },
      };

      expect(resolveTrustBadge({
        value: `web3://${contract}/swap`,
        onchainProvenance: provenance,
      })).toEqual({
        kind: 'onchain',
        level: 'verified',
        name: 'web3://0x0000009564…b6406456c6',
        trust: provenance.trust,
        provenance,
      });
      expect(resolveTrustBadge({
        value: `web3://${contract}:100/`,
        onchainProvenance: provenance,
      })).toBeNull();
    });

    test('tolerates missing / empty arguments', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();

      expect(resolveTrustBadge()).toBeNull();
      expect(resolveTrustBadge({})).toBeNull();
      expect(resolveTrustBadge({ value: 'ens://x.eth' })).toBeNull();
    });

    test('returns null when trust has no level (defensive)', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([['vitalik.eth', { agreed: ['a'] }]]);

      expect(resolveTrustBadge({ value: 'ens://vitalik.eth', ensTrustByName })).toBeNull();
    });
  });

  // freedom-core design 0009, Labels: a bzz:/ipfs:/ipns: page's content
  // label, which main keeps for the navigation that loaded the tab's page.
  describe('the content label', () => {
    const HASH = 'ab'.repeat(32);
    const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
    const IPNS_KEY = 'k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8';
    const verifiedTrust = { level: 'verified', agreed: ['a', 'b'], queried: ['a', 'b', 'c'] };

    test('the four sentences are the design\'s proposed wording', async () => {
      const { CONTENT_TRUST_SENTENCE } = await loadNavigationUtils();
      expect(CONTENT_TRUST_SENTENCE).toEqual({
        verified: 'Content verified by Freedom',
        latest_asserted: 'Content verified; latest version as reported by your node',
        node_asserted: "Content retrieved by Freedom's node",
        unverified: 'Content not verified: served by your external node as is',
      });
    });

    test('a hash or CID page shows its content label as its own shield', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const dwebContent = { url: `bzz://${HASH}/index.html`, content: 'unverified' };

      expect(resolveTrustBadge({ value: `bzz://${HASH}/index.html`, dwebContent })).toEqual({
        kind: 'content',
        level: 'unverified',
        name: `bzz://${'ab'.repeat(6)}…${'ab'.repeat(5)}`,
        trust: dwebContent,
        content: 'unverified',
        description: 'Content not verified: served by your external node as is',
        uri: `bzz://${HASH}`,
      });

      const levels = {
        verified: 'verified',
        latest_asserted: 'verified',
        node_asserted: 'user-configured',
        unverified: 'unverified',
      };
      for (const [content, level] of Object.entries(levels)) {
        const badge = resolveTrustBadge({
          value: `ipfs://${CID}/docs/`,
          dwebContent: { url: `ipfs://${CID}/`, content },
        });
        expect(badge.level).toBe(level);
        expect(badge.uri).toBe(`ipfs://${CID}`);
      }
    });

    test('the label follows the page, not a path within it or an edited address', async () => {
      const { resolveTrustBadge, resolveDwebContent } = await loadNavigationUtils();
      const dwebContent = { url: `bzz://${HASH}/index.html`, content: 'verified' };
      // A same-document navigation to another path keeps the document's label.
      expect(resolveDwebContent({ value: `BZZ://${HASH.toUpperCase()}/app#/route`, dwebContent }))
        .toBe('verified');
      for (const value of [
        `bzz://${'cd'.repeat(32)}/`,
        `ipfs://${HASH}/`,
        'https://example.com/',
        `bzz://${HASH}x/`,
        `view-source:bzz://${HASH}/`,
        '',
      ]) {
        expect(resolveDwebContent({ value, dwebContent })).toBeNull();
        expect(resolveTrustBadge({ value, dwebContent })).toBeNull();
      }
      // No record, or one that isn't a label or a dweb page: nothing.
      for (const record of [
        null,
        { url: `bzz://${HASH}/`, content: 'trusted' },
        { url: `bzz://${HASH}/`, content: 'constructor' },
        { url: 'https://example.com/', content: 'verified' },
      ]) {
        expect(resolveTrustBadge({ value: `bzz://${HASH}/`, dwebContent: record })).toBeNull();
      }
    });

    test("a name's shield stays its resolution's, and carries the content label", async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([['meinhard.eth', verifiedTrust]]);
      const dwebContent = { url: 'bzz://meinhard.eth/', content: 'unverified' };

      for (const value of ['bzz://meinhard.eth/', 'meinhard.eth', 'ens://meinhard.eth/about']) {
        expect(resolveTrustBadge({ value, ensTrustByName, dwebContent })).toEqual({
          level: 'verified',
          name: 'meinhard.eth',
          trust: verifiedTrust,
          content: 'unverified',
        });
      }
      // Another name in the address bar: its own badge, with no label.
      const other = new Map([...ensTrustByName, ['other.eth', verifiedTrust]]);
      expect(
        resolveTrustBadge({ value: 'other.eth', ensTrustByName: other, dwebContent })
      ).toEqual({ level: 'verified', name: 'other.eth', trust: verifiedTrust });
    });

    test('a name shown as ens:// over the key it resolved to', async () => {
      const { resolveTrustBadge } = await loadNavigationUtils();
      const ensTrustByName = new Map([['site.box', verifiedTrust]]);
      const ensUriByName = new Map([['site.box', `ipns://${IPNS_KEY}`]]);
      const dwebContent = { url: `ipns://${IPNS_KEY}/`, content: 'latest_asserted' };

      expect(
        resolveTrustBadge({ value: 'ens://site.box', ensTrustByName, ensUriByName, dwebContent })
          .content
      ).toBe('latest_asserted');
      expect(
        resolveTrustBadge({ value: 'ens://site.box', ensTrustByName, dwebContent }).content
      ).toBeUndefined();
    });

    test('a name page the chrome did not resolve gets a content badge under its name', async () => {
      const { resolveTrustBadge, buildTrustRows } = await loadNavigationUtils();
      const dwebContent = { url: 'ipfs://vitalik.eth/', content: 'node_asserted' };
      const badge = resolveTrustBadge({ value: 'ipfs://vitalik.eth/', dwebContent });
      expect(badge).toMatchObject({
        kind: 'content',
        level: 'user-configured',
        name: 'ipfs://vitalik.eth',
        content: 'node_asserted',
      });
      // No hash row: a name names none.
      expect(buildTrustRows(badge)).toEqual({
        status: "Content retrieved by Freedom's node",
        trustRows: [],
        contentRows: [{ label: 'Network', display: 'IPFS', copy: '' }],
      });
    });

    test("a content badge's popover: the label as status, the page's reference below", async () => {
      const { buildTrustRows } = await loadNavigationUtils();
      expect(
        buildTrustRows({ kind: 'content', content: 'verified', uri: `bzz://${HASH}` })
      ).toEqual({
        status: 'Content verified by Freedom',
        trustRows: [],
        contentRows: [
          { label: 'Network', display: 'Swarm', copy: '' },
          { label: 'Hash', display: HASH, copy: HASH, autoFit: HASH },
        ],
      });
    });

    test("a name's popover: the content row follows what the name resolved to", async () => {
      const { buildTrustRows } = await loadNavigationUtils();
      const rows = (content) =>
        buildTrustRows({
          level: 'verified',
          trust: verifiedTrust,
          uri: `ipfs://${CID}`,
          content,
        }).contentRows;

      expect(rows('latest_asserted')).toEqual([
        { label: 'Network', display: 'IPFS', copy: '' },
        { label: 'CID', display: CID, copy: CID, autoFit: CID },
        {
          label: '',
          display: 'Content verified; latest version as reported by your node',
          copy: '',
          wrap: true,
        },
      ]);
      // No label (not loaded yet, or main's error page): the rows as before.
      expect(rows(null)).toEqual(rows(undefined));
      expect(rows(null)).toHaveLength(2);
      expect(rows('trusted')).toHaveLength(2);
    });
  });

  describe('buildTrustRows', () => {
    // The fixtures below mirror the four user-visible levels surfaced by
    // the ENS resolver. Each test pins the exact row sequence so a future
    // copy / ordering regression in this security-relevant surface is
    // caught here rather than at review time.

    test('verified with full quorum: lists shared summary, block, RPCs, network, hash', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          agreed: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com', 'eth.api.pocket.network'],
          queried: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com', 'eth.api.pocket.network'],
          block: { number: 25030249 },
        },
        uri: 'ipfs://QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
      });

      expect(result.status).toBe('ENS resolution verified');
      expect(result.trustRows).toEqual([
        { label: 'Verified by', display: '3 of 3 public RPCs', copy: '' },
        { label: 'Evidence', display: 'Matching RPC responses', copy: '' },
        { label: 'Block', display: '25030249', copy: '25030249' },
        {
          label: 'RPC 1',
          display: 'ethereum-rpc.publicnode.com',
          copy: 'ethereum-rpc.publicnode.com',
          autoFit: 'ethereum-rpc.publicnode.com',
        },
        {
          label: 'RPC 2',
          display: 'eth.blocktailor.com',
          copy: 'eth.blocktailor.com',
          autoFit: 'eth.blocktailor.com',
        },
        {
          label: 'RPC 3',
          display: 'eth.api.pocket.network',
          copy: 'eth.api.pocket.network',
          autoFit: 'eth.api.pocket.network',
        },
      ]);
      expect(result.contentRows).toEqual([
        { label: 'Network', display: 'IPFS', copy: '' },
        {
          label: 'CID',
          display: 'QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
          copy: 'QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
          autoFit: 'QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
        },
      ]);
    });

    test('onchain provenance reuses verification rows and identifies the loaded document', async () => {
      const { buildTrustRows } = await loadNavigationUtils();
      const contract = '0x00000095643CFfA7D9fae407a84dfCB6406456c6';
      const htmlHash = `0x${'ab'.repeat(32)}`;

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          level: 'verified',
          method: 'myotis',
          finality: 'optimistic',
          block: 25_684_159,
        },
        onchainProvenance: {
          chainId: 1,
          network: 'Ethereum',
          contract,
          htmlHash,
        },
      });

      expect(result.status).toBe('Onchain application retrieval verified');
      expect(result.trustRows).toEqual([
        { label: 'Verified by', display: 'Myotis light client', copy: '' },
        { label: 'Evidence', display: 'Optimistic beacon proof (not finalized)', copy: '' },
        { label: 'Block', display: '25684159', copy: '25684159' },
      ]);
      expect(result.contentRows).toEqual([
        { label: 'Network', display: 'Ethereum', copy: '' },
        { label: 'Contract', display: contract, copy: contract, autoFit: contract },
        { label: 'HTML hash', display: htmlHash, copy: htmlHash, autoFit: htmlHash },
      ]);
    });

    test('verified with partial quorum: only lists RPCs that responded', async () => {
      // 3 queried, 2 agreed — quorum still met, but the third RPC dropped
      // out and shouldn't be rendered as a numbered row alongside the
      // responders.
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          agreed: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com'],
          queried: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com', 'down.example'],
          block: { number: 25038025 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('ENS resolution verified');
      expect(result.trustRows.map((r) => r.label)).toEqual([
        'Verified by',
        'Evidence',
        'Block',
        'RPC 1',
        'RPC 2',
      ]);
      expect(result.trustRows[0]).toEqual({
        label: 'Verified by',
        display: '2 of 3 public RPCs',
        copy: '',
      });
    });

    test('unverified from one RPC says a single public RPC', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'unverified',
        trust: {
          agreed: ['solo.example.com'],
          queried: ['solo.example.com'],
          block: { number: 25038025 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('ENS resolution not verified');
      expect(result.trustRows.slice(0, 2)).toEqual([
        { label: 'Resolved by', display: 'A single public RPC', copy: '' },
        {
          label: 'Evidence',
          display: 'Single response (not independently verified)',
          copy: '',
        },
      ]);
    });

    test('unverified below-quorum agreement names every agreeing RPC', async () => {
      // K = M = 3, first wave all errored, a second wave of two fresh
      // endpoints agreed: below M, so unverified, but not a single source.
      // The summary must not say "single" above two numbered RPC rows.
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'unverified',
        trust: {
          agreed: ['test-d.example.com', 'test-e.example.com'],
          queried: ['test-d.example.com', 'test-e.example.com'],
          block: { number: 25038025 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('ENS resolution not verified');
      expect(result.trustRows.map((r) => r.label)).toEqual([
        'Resolved by',
        'Evidence',
        'Block',
        'RPC 1',
        'RPC 2',
      ]);
      expect(result.trustRows[0]).toEqual({
        label: 'Resolved by',
        display: '2 of 2 public RPCs agreed',
        copy: '',
      });
      expect(result.trustRows[1]).toEqual({
        label: 'Evidence',
        display: 'Matching responses, fewer than required',
        copy: '',
      });
      expect(result.trustRows.map((r) => r.display).join(' ')).not.toMatch(/single/i);
    });

    test('WNS trust uses WNS-specific status copy', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          system: 'wns',
          agreed: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com'],
          queried: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com'],
          block: { number: 25038025 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('WNS resolution verified');
    });

    test('GNS trust uses GNS-specific status copy', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          system: 'gns',
          agreed: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com'],
          queried: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com'],
          block: { number: 25038025 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('GNS resolution verified');
    });

    test('user-configured: uses the shared resolution summary and identifies its server', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'user-configured',
        trust: {
          agreed: ['rpc.mycompany.com'],
          queried: ['rpc.mycompany.com'],
          block: { number: 25030249 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('Resolved with your configured RPC');
      expect(result.trustRows.map((r) => r.label)).toEqual([
        'Resolved by',
        'Evidence',
        'Block',
        'Server',
      ]);
      expect(result.trustRows[0]).toEqual({
        label: 'Resolved by',
        display: 'Your configured RPC',
        copy: '',
      });
      expect(result.trustRows[3]).toEqual({
        label: 'Server',
        display: 'rpc.mycompany.com',
        copy: 'rpc.mycompany.com',
        autoFit: 'rpc.mycompany.com',
      });
    });

    test('unverified: explains the single-source evidence without claiming verification', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'unverified',
        trust: {
          agreed: ['ethereum-rpc.publicnode.com'],
          queried: ['ethereum-rpc.publicnode.com'],
          block: { number: 25030249 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('ENS resolution not verified');
      expect(result.trustRows.map((r) => r.label)).toEqual([
        'Resolved by',
        'Evidence',
        'Block',
        'RPC 1',
      ]);
      expect(result.trustRows.slice(0, 2).map((r) => r.display)).toEqual([
        'A single public RPC',
        'Single response (not independently verified)',
      ]);
    });

    // An `unverified` answer is one RPC's only when one agreed. A wave with
    // fewer endpoints than the configured M (deviation `reduced-quorum-wave`)
    // and, since cored 0.42.0, two waves judged together below M
    // (`cross-wave-agreement-below-m`) agree on two or more. These are the
    // core's trust objects for those scenarios in freedom-core's
    // vectors/naming-replay.json, at the freedom-core commit CI pins.
    describe('unverified: counts the RPCs that agreed', () => {
      const block = { number: 19999992 };
      const rows = async (trust) => {
        const { buildTrustRows } = await loadNavigationUtils();
        const result = buildTrustRows({
          level: 'unverified',
          trust: { level: 'unverified', system: 'ens', dissented: [], block, ...trust },
          uri: 'ipfs://QmHash',
        });
        expect(result.status).toBe('ENS resolution not verified');
        return result.trustRows.map((r) => [r.label, r.display]);
      };

      test.each([
        [
          'cross-wave-agreement-below-m: 2 of 4 agreed, M 3',
          {
            agreed: ['c.rpc.example', 'a.rpc.example'],
            queried: ['c.rpc.example', 'b.rpc.example', 'd.rpc.example', 'a.rpc.example'],
            quorum: { k: 4, m: 3, achieved: false },
          },
          '2 of 4 public RPCs agreed',
          'Matching responses, fewer than the 3 required',
        ],
        [
          'reduced-quorum-wave-second-wave: 2 of 2 agreed, the wave judged at M 2',
          {
            agreed: ['e.rpc.example', 'a.rpc.example'],
            queried: ['e.rpc.example', 'a.rpc.example'],
            quorum: { k: 2, m: 2, achieved: false },
          },
          '2 of 2 public RPCs agreed',
          'Matching responses, fewer than required',
        ],
        [
          'reduced-quorum-wave-first-wave: 3 of 3 agreed, the wave judged at M 3',
          {
            agreed: ['b.rpc.example', 'c.rpc.example', 'a.rpc.example'],
            queried: ['b.rpc.example', 'c.rpc.example', 'a.rpc.example'],
            quorum: { k: 3, m: 3, achieved: false },
          },
          '3 of 3 public RPCs agreed',
          'Matching responses, fewer than required',
        ],
        [
          'two agreed, with no quorum and no queried list',
          { agreed: ['a.rpc.example', 'b.rpc.example'] },
          '2 public RPCs agreed',
          'Matching responses, fewer than required',
        ],
      ])('%s', async (_label, trust, resolvedBy, evidence) => {
        expect(await rows(trust)).toEqual([
          ['Resolved by', resolvedBy],
          ['Evidence', evidence],
          ['Block', '19999992'],
          ...trust.agreed.map((host, idx) => [`RPC ${idx + 1}`, host]),
        ]);
      });

      test.each([
        [
          'cross-wave-agreement-second-wave-errors: 1 of 3 answered, M 2',
          {
            agreed: ['a.rpc.example'],
            queried: ['a.rpc.example', 'b.rpc.example', 'c.rpc.example'],
            quorum: { k: 3, m: 2, achieved: false },
          },
        ],
        [
          'reduced-quorum-wave: 1 of 1, M 1',
          {
            agreed: ['a.rpc.example'],
            queried: ['a.rpc.example'],
            quorum: { k: 1, m: 1, achieved: false },
          },
        ],
      ])('%s: still a single public RPC', async (_label, trust) => {
        expect(await rows(trust)).toEqual([
          ['Resolved by', 'A single public RPC'],
          ['Evidence', 'Single response (not independently verified)'],
          ['Block', '19999992'],
          ['RPC 1', 'a.rpc.example'],
        ]);
      });
    });

    test('unverifiedAgreement: the agreeing count, and M only when it is above it', async () => {
      const { unverifiedAgreement } = await loadNavigationUtils();
      expect(unverifiedAgreement(undefined)).toEqual({ agreed: 0, required: null });
      expect(unverifiedAgreement({ agreed: ['a'] })).toEqual({ agreed: 1, required: null });
      expect(unverifiedAgreement({ agreed: ['a', 'b'], quorum: { m: 3 } })).toEqual({
        agreed: 2,
        required: 3,
      });
      expect(unverifiedAgreement({ agreed: ['a', 'b'], quorum: { m: 2 } })).toEqual({
        agreed: 2,
        required: null,
      });
      expect(unverifiedAgreement({ agreed: ['a', 'b'], quorum: { m: '3' } })).toEqual({
        agreed: 2,
        required: 3,
      });
      expect(unverifiedAgreement({ agreed: ['a', 'b'], quorum: { m: 2.5 } })).toEqual({
        agreed: 2,
        required: null,
      });
    });

    test('conflict with one dissenter: uses singular "Dissenting RPC" label', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'conflict',
        trust: {
          agreed: ['ethereum-rpc.publicnode.com'],
          queried: ['ethereum-rpc.publicnode.com', 'eth.blocktailor.com'],
          dissented: ['eth.blocktailor.com'],
          block: { number: 25030249 },
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.status).toBe('Verification failed: RPCs disagree');
      expect(result.trustRows.map((r) => r.label)).toEqual([
        'Checked by',
        'Evidence',
        'Block',
        'RPC 1',
        'Dissenting RPC',
      ]);
    });

    test('conflict with multiple dissenters: numbers each "Dissenting RPC N"', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'conflict',
        trust: {
          agreed: [],
          queried: ['a.example', 'b.example', 'c.example'],
          dissented: ['b.example', 'c.example'],
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.trustRows.map((r) => r.label)).toEqual([
        'Checked by',
        'Evidence',
        'Dissenting RPC 1',
        'Dissenting RPC 2',
      ]);
    });

    // cored 0.42.0 (freedom-core #636; design 0004, "Agreement across
    // waves"): a lone first-wave answer gets a second wave, judged with it.
    // The core's trust then counts both waves' endpoints (`queried`), and a
    // conflict has every one of them dissenting, as naming.integration.test.js
    // reads from the real core. The popover counts them as it gets them.
    test("both waves' endpoints: verified by 2 of 4, or a conflict checked by all 4", async () => {
      const { buildTrustRows } = await loadNavigationUtils();
      const queried = ['a.rpc.example', 'b.rpc.example', 'c.rpc.example', 'd.rpc.example'];
      const block = { number: 19999992 };

      const verified = buildTrustRows({
        level: 'verified',
        trust: {
          level: 'verified',
          agreed: ['a.rpc.example', 'd.rpc.example'],
          dissented: [],
          queried,
          block,
          quorum: { k: 4, m: 2, achieved: true },
        },
        uri: 'ipfs://QmHash',
      });
      expect(verified.status).toBe('ENS resolution verified');
      expect(verified.trustRows.map((r) => [r.label, r.display])).toEqual([
        ['Verified by', '2 of 4 public RPCs'],
        ['Evidence', 'Matching RPC responses'],
        ['Block', '19999992'],
        ['RPC 1', 'a.rpc.example'],
        ['RPC 2', 'd.rpc.example'],
      ]);

      const conflict = buildTrustRows({
        level: 'conflict',
        trust: {
          level: 'conflict',
          agreed: [],
          dissented: queried,
          queried,
          block,
          quorum: { k: 4, m: 2, achieved: false },
        },
        uri: '',
      });
      expect(conflict.status).toBe('Verification failed: RPCs disagree');
      expect(conflict.trustRows.map((r) => [r.label, r.display])).toEqual([
        ['Checked by', '4 public RPCs'],
        ['Evidence', 'Conflicting RPC responses'],
        ['Block', '19999992'],
        ...queried.map((host, idx) => [`Dissenting RPC ${idx + 1}`, host]),
      ]);
    });

    test('myotis-verified: uses the shared verification summary without a server row', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          method: 'myotis',
          finality: 'finalized',
          proof: 'P2P light client (beacon-finalized, sync-committee proof)',
          block: 25633314,
          agreed: ['myotis-p2p'],
          queried: ['myotis-p2p'],
        },
        uri: 'ipfs://QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
      });

      expect(result.status).toBe('ENS resolution verified');
      expect(result.trustRows).toEqual([
        { label: 'Verified by', display: 'Myotis light client', copy: '' },
        { label: 'Evidence', display: 'Beacon-finalized proof', copy: '' },
        { label: 'Block', display: '25633314', copy: '25633314' },
      ]);
      expect(result.contentRows[0]).toEqual({ label: 'Network', display: 'IPFS', copy: '' });
    });

    test('myotis optimistic: shows verified evidence while disclosing non-finality', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          method: 'myotis',
          finality: 'optimistic',
          proof: 'P2P light client (optimistic beacon root — attested, not finalized)',
          block: 25633315,
          agreed: ['myotis-p2p'],
          queried: ['myotis-p2p'],
        },
        uri: 'bzz://abc123',
      });

      expect(result.status).toBe('ENS resolution verified');
      expect(result.trustRows).toEqual([
        { label: 'Verified by', display: 'Myotis light client', copy: '' },
        {
          label: 'Evidence',
          display: 'Optimistic beacon proof (not finalized)',
          copy: '',
        },
        { label: 'Block', display: '25633315', copy: '25633315' },
      ]);
    });

    test('colibri-verified: uses the shared verification summary and identifies its server', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          method: 'colibri',
          proof: 'ZK sync-committee proof',
          prover: 'mainnet1.colibri-proof.tech',
          agreed: ['mainnet1.colibri-proof.tech'],
          queried: ['mainnet1.colibri-proof.tech'],
        },
        uri: 'ipfs://QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
      });

      expect(result.status).toBe('ENS resolution verified');
      expect(result.trustRows).toEqual([
        { label: 'Verified by', display: 'Colibri', copy: '' },
        { label: 'Evidence', display: 'ZK sync-committee proof', copy: '' },
        {
          label: 'Server',
          display: 'mainnet1.colibri-proof.tech',
          copy: 'mainnet1.colibri-proof.tech',
          autoFit: 'mainnet1.colibri-proof.tech',
        },
      ]);
      // Content rows are independent of the verification method.
      expect(result.contentRows).toEqual([
        { label: 'Network', display: 'IPFS', copy: '' },
        {
          label: 'CID',
          display: 'QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
          copy: 'QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
          autoFit: 'QmPSYsfe8CVrBMrbh3q8qjzQYnAmDX8H4xkERzvFBaYkMS',
        },
      ]);
    });

    test('colibri-verified without prover or proof still uses the shared summary', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: { method: 'colibri' },
        uri: 'bzz://abc123',
      });

      expect(result.status).toBe('ENS resolution verified');
      expect(result.trustRows).toEqual([
        { label: 'Verified by', display: 'Colibri', copy: '' },
        { label: 'Evidence', display: 'Cryptographic proof', copy: '' },
      ]);
    });

    test('returns null status for an unknown trust level', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      // Caller (toggleTrustPopover) decides what to do — current behaviour
      // is to log a warning and clear the status row rather than render
      // a confusing fallback sentence.
      const result = buildTrustRows({ level: 'mystery', trust: {}, uri: '' });
      expect(result.status).toBeNull();
    });

    test('Network falls back to uppercased scheme for unmapped URI schemes', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: { agreed: [], queried: [] },
        uri: 'arweave://abcd',
      });

      // No entry in TRUST_NETWORK_NAME for 'arweave' — fall back to
      // 'ARWEAVE' rather than dropping the row entirely.
      expect(result.contentRows[0]).toEqual({
        label: 'Network',
        display: 'ARWEAVE',
        copy: '',
      });
      // No entry in TRUST_HASH_LABEL either — the hash row uses the
      // generic 'Content Hash' label.
      expect(result.contentRows[1]).toEqual({
        label: 'Content Hash',
        display: 'abcd',
        copy: 'abcd',
        autoFit: 'abcd',
      });
    });

    test('Swarm via cached protocol (URI missing) normalizes "swarm" → "bzz"', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      // state.ensProtocols stores 'swarm' (the resolver's friendly name),
      // but the lookup tables are keyed on URI schemes ('bzz'). When the
      // URI is missing we fall back to the cached protocol — and must
      // map 'swarm' to 'bzz' or the network row would render 'SWARM'
      // (uppercase fallback) instead of the friendly 'Swarm'.
      const result = buildTrustRows({
        level: 'verified',
        trust: { agreed: [], queried: [] },
        uri: '',
        proto: 'swarm',
      });

      expect(result.contentRows).toEqual([
        { label: 'Network', display: 'Swarm', copy: '' },
      ]);
    });

    test('IPNS URIs fall through to the uppercase network fallback', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      // 'ipns' isn't an explicit entry in TRUST_NETWORK_NAME but the
      // uppercase fallback yields 'IPNS', which is the user-facing
      // string we want anyway.
      const result = buildTrustRows({
        level: 'verified',
        trust: { agreed: [], queried: [] },
        uri: 'ipns://k51qzi5/',
      });

      expect(result.contentRows[0]).toEqual({
        label: 'Network',
        display: 'IPNS',
        copy: '',
      });
    });

    test('omits the Network row when there is no URI and no cached protocol', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: { agreed: [], queried: [] },
      });

      expect(result.contentRows).toEqual([]);
    });

    test('omits the Block row when no block.number is available', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      const result = buildTrustRows({
        level: 'verified',
        trust: {
          agreed: ['a'],
          queried: ['a'],
          // No `block` field at all.
        },
        uri: 'ipfs://QmHash',
      });

      expect(result.trustRows.map((r) => r.label)).toEqual([
        'Verified by',
        'Evidence',
        'RPC 1',
      ]);
    });

    test('tolerates missing arrays and missing arguments', async () => {
      const { buildTrustRows } = await loadNavigationUtils();

      // No trust object, no level, no uri, no proto — should still
      // produce a well-formed shape rather than throwing.
      const result = buildTrustRows();
      expect(result.status).toBeNull();
      expect(result.trustRows).toEqual([]);
      expect(result.contentRows).toEqual([]);
    });
  });

  describe('extractEnsResolutionMetadata', () => {
    // The CIDv0→CIDv1 (base32) and IPNS multihash→CIDv1 (base36) dual
    // records that previously lived here existed solely so the address bar
    // could collapse the Kubo subdomain-gateway form (`<cidv1>.ipfs.localhost`,
    // `<base36>.ipns.localhost`) back to the ENS name. With `ipfs:`/`ipns:`
    // promoted to standard schemes the protocol handler in
    // `src/main/ipfs/ipfs-protocol.js` follows Kubo's redirect internally
    // and Chromium never sees the subdomain form, so the dual records had
    // no live consumer. Single-form records suffice.
    test('records the IPFS CID for IPFS contenthashes', async () => {
      const { extractEnsResolutionMetadata } = await loadNavigationUtils();

      const { knownEnsPairs, resolvedProtocol } = extractEnsResolutionMetadata(
        'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG/',
        'evmnow.eth'
      );

      expect(resolvedProtocol).toBe('ipfs');
      expect(knownEnsPairs).toEqual([
        ['QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG', 'evmnow.eth'],
      ]);
    });

    test('records Ed25519 IPNS peer IDs (12D3Koo...) as-is', async () => {
      const { extractEnsResolutionMetadata } = await loadNavigationUtils();

      const { knownEnsPairs, resolvedProtocol } = extractEnsResolutionMetadata(
        'ipns://12D3KooWAsDaZWCkCEUN3myg49NoCMmrYYivmJVwjg7DVJBvWdaX',
        'jalil.eth'
      );

      expect(resolvedProtocol).toBe('ipns');
      expect(knownEnsPairs).toEqual([
        ['12D3KooWAsDaZWCkCEUN3myg49NoCMmrYYivmJVwjg7DVJBvWdaX', 'jalil.eth'],
      ]);
    });

    test('records secp256k1 IPNS peer IDs (16Uiu2H...) as-is', async () => {
      // Coverage for the third common libp2p peer-ID shape. The vector
      // is derived from the canonical secp256k1 public key in
      // libp2p/specs peer-ids.md
      // (08021221037777e994e452c21604f91de093ce415f5432f701dd8cd1a7a6fea0e630bfca99).
      const { extractEnsResolutionMetadata } = await loadNavigationUtils();

      const { knownEnsPairs, resolvedProtocol } = extractEnsResolutionMetadata(
        'ipns://16Uiu2HAmLhLvBoYaoZfaMUKuibM6ac163GwKY74c5kiSLg5KvLpY',
        'secp.eth'
      );

      expect(resolvedProtocol).toBe('ipns');
      expect(knownEnsPairs).toEqual([
        ['16Uiu2HAmLhLvBoYaoZfaMUKuibM6ac163GwKY74c5kiSLg5KvLpY', 'secp.eth'],
      ]);
    });

    test('records IPNS base36 CIDv1 names verbatim', async () => {
      const { extractEnsResolutionMetadata } = await loadNavigationUtils();

      const { knownEnsPairs, resolvedProtocol } = extractEnsResolutionMetadata(
        'ipns://k51qzi5uqu5dgkkr5wjh0m796f9u3tou74wn2q2u3shgh6yn52ce4hitig3if4',
        'jalil.eth'
      );

      expect(resolvedProtocol).toBe('ipns');
      expect(knownEnsPairs).toEqual([
        ['k51qzi5uqu5dgkkr5wjh0m796f9u3tou74wn2q2u3shgh6yn52ce4hitig3if4', 'jalil.eth'],
      ]);
    });
  });

  describe('getRadicleDisplayUrl', () => {
    test('reconstructs rad urls from rad-browser pages', async () => {
      const { getRadicleDisplayUrl } = await loadNavigationUtils();

      expect(
        getRadicleDisplayUrl('file:///app/pages/rad-browser.html?rid=zabc123&path=/tree/main')
      ).toBe('rad://zabc123/tree/main');
      expect(getRadicleDisplayUrl('file:///app/pages/rad-browser.html?path=/tree/main')).toBeNull();
      expect(getRadicleDisplayUrl('https://example.com')).toBeNull();
      expect(getRadicleDisplayUrl('not-a-url')).toBeNull();
    });
  });
});
