const originalWindow = global.window;

const loadNavigationUtils = async (internalPages = {}) => {
  jest.resetModules();
  global.window = {
    location: { href: 'file:///app/index.html' },
    internalPages: { routable: internalPages },
  };

  return import('./navigation-utils.js');
};

describe('navigation-utils extracted helpers', () => {
  afterEach(() => {
    global.window = originalWindow;
  });

  test('applies ens suffixes and extracts ens resolution metadata', async () => {
    const mod = await loadNavigationUtils();

    expect(mod.applyEnsSuffix('https://example.com/base/', '/docs?q=1')).toBe(
      'https://example.com/docs?q=1'
    );
    expect(mod.applyEnsSuffix('not-a-url', '/docs')).toBe('not-a-url/docs');
    // A content-addressed root survives suffix resolution byte for byte. Node
    // never folds it (these schemes are opaque here), so this pins the
    // passthrough only — the fold, and the restore that undoes it, are
    // Chromium-side and pinned by `test-e2e/ens-history-traversal.spec.js`.
    expect(mod.applyEnsSuffix('ipfs://QmEnsTraversalPage', '/')).toBe(
      'ipfs://QmEnsTraversalPage/'
    );
    expect(mod.applyEnsSuffix('ipfs://QmEnsTraversalPage', '/docs?q=1')).toBe(
      'ipfs://QmEnsTraversalPage/docs?q=1'
    );
    // A suffix that is an absolute URL of its own moves off the root; the
    // restore must not drag the old host back onto it. That half is ours and
    // holds in any runtime. The *new* root's case is the URL parser's, and
    // the two runtimes disagree: Node leaves these schemes opaque and keeps
    // `QmOtherPage`, while the renderer — where `ipfs:` is a registered
    // standard scheme — folds the host and returns `ipfs://qmotherpage/x`
    // (probed in the chrome window under xvfb, 2026-09-22). Nothing puts that
    // case back, on purpose: the restore only ever replaces a root it was
    // given, and the case of a root it never saw is not ours to invent.
    // Defensive either way — `parseEnsInput`'s suffix is always empty or
    // `/`/`?`/`#`-led (`page-urls.js:256-261`), so an absolute-URL suffix
    // never reaches any caller — so assert the runtime-independent half
    // rather than pinning Node's answer as if it were the renderer's.
    const offRoot = mod.applyEnsSuffix('ipfs://QmEnsTraversalPage', 'ipfs://QmOtherPage/x');
    expect(offRoot).not.toMatch(/QmEnsTraversalPage/i);
    expect(offRoot.toLowerCase()).toBe('ipfs://qmotherpage/x');

    expect(mod.extractEnsResolutionMetadata('bzz://abcdef/path', 'name.eth')).toEqual({
      knownEnsPairs: [['abcdef', 'name.eth']],
      resolvedProtocol: 'swarm',
    });
    expect(mod.extractEnsResolutionMetadata('ipfs://QmHash/path', 'name.eth')).toEqual({
      knownEnsPairs: [['QmHash', 'name.eth']],
      resolvedProtocol: 'ipfs',
    });
    // Real CIDv0 — only the CIDv0 form is recorded now. The CIDv1-base32
    // dual record was needed back when Chromium followed Kubo's subdomain
    // redirect; with `ipfs:` as a standard scheme the protocol handler
    // follows the redirect internally so the address bar never sees the
    // CIDv1 form.
    expect(
      mod.extractEnsResolutionMetadata(
        'ipfs://Qmbnp5ufs7kauPzwnu5boMjbXM97TvmuiNd5F7F2ex8ThC/path',
        'jthor.eth'
      )
    ).toEqual({
      knownEnsPairs: [['Qmbnp5ufs7kauPzwnu5boMjbXM97TvmuiNd5F7F2ex8ThC', 'jthor.eth']],
      resolvedProtocol: 'ipfs',
    });
    expect(mod.extractEnsResolutionMetadata('ipns://docs.example/path', 'name.eth')).toEqual({
      knownEnsPairs: [['docs.example', 'name.eth']],
      resolvedProtocol: 'ipns',
    });
    expect(mod.extractEnsResolutionMetadata('https://example.com', 'name.eth')).toEqual({
      knownEnsPairs: [],
      resolvedProtocol: null,
    });
  });

  test('derives display addresses with ens preservation and radicle conversion', async () => {
    const mod = await loadNavigationUtils();

    expect(
      mod.deriveDisplayAddress({
        url: 'http://127.0.0.1:1633/bzz/abcdef/path',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
        radicleApiPrefix: 'radapi://local/api/v1/repos/',
        knownEnsNames: new Map([['abcdef', 'name.eth']]),
      })
    ).toBe('bzz://name.eth/path');

    expect(
      mod.deriveDisplayAddress({
        url: 'radapi://local/api/v1/repos/zabc123/tree/main',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
        radicleApiPrefix: 'radapi://local/api/v1/repos/',
      })
    ).toBe('rad://zabc123/tree/main');

    expect(
      mod.deriveDisplayAddress({
        url: `freedom-preview://${'a'.repeat(40)}/index.html`,
      })
    ).toBe('Workspace preview');
  });

  test('builds view-source navigation for dweb and gateway urls', async () => {
    const mod = await loadNavigationUtils();

    expect(
      mod.buildViewSourceNavigation({
        value: 'view-source:bzz://abcdef/path',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
      })
    ).toEqual({
      addressValue: 'view-source:bzz://abcdef/path',
      loadUrl: 'view-source:http://127.0.0.1:1633/bzz/abcdef/path',
    });

    expect(
      mod.buildViewSourceNavigation({
        value: 'view-source:http://127.0.0.1:1633/bzz/abcdef/docs',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
        knownEnsNames: new Map([['abcdef', 'name.eth']]),
      })
    ).toEqual({
      addressValue: 'view-source:bzz://name.eth/docs',
      loadUrl: 'view-source:http://127.0.0.1:1633/bzz/abcdef/docs',
    });
  });

  test('buildViewSourceNavigation skips gateway rewrite for ENS-host transport URLs', async () => {
    // bzz://name.eth/path can't be rewritten to a gateway URL here because
    // the host needs ENS resolution first. The view-source dispatch in
    // navigation.js calls resolveEns and then re-enters with the resolved
    // bzz://<hash>/ form. This test guards against the regex matching the
    // ENS host as if it were a hex Swarm reference.
    const mod = await loadNavigationUtils();

    expect(
      mod.buildViewSourceNavigation({
        value: 'view-source:bzz://meinhard.eth/page',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
      })
    ).toEqual({
      addressValue: 'view-source:bzz://meinhard.eth/page',
      loadUrl: 'view-source:bzz://meinhard.eth/page',
    });

    expect(
      mod.buildViewSourceNavigation({
        value: 'view-source:ipfs://vitalik.eth/docs',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
      })
    ).toEqual({
      addressValue: 'view-source:ipfs://vitalik.eth/docs',
      loadUrl: 'view-source:ipfs://vitalik.eth/docs',
    });
  });

  // #312: a private window's start page is that window's new-tab page, so it
  // derives to an EMPTY address bar — like the home page, and unlike every
  // other internal page, which derives to its `freedom://<page>` name. Chrome
  // shows an empty omnibox on the Incognito NTP too.
  test('derives an empty address bar for the private start page, both forms', async () => {
    const mod = await loadNavigationUtils({
      home: 'home.html',
      private: 'private.html',
      settings: 'settings.html',
    });
    const common = {
      bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
      homeUrlNormalized: 'file:///app/pages/home.html',
    };

    // Resolved form (committed by Chromium once the page loads).
    expect(mod.deriveSwitchedTabDisplay({ url: 'file:///app/pages/private.html', ...common })).toBe(
      ''
    );
    expect(mod.deriveDisplayAddress({ url: 'file:///app/pages/private.html', ...common })).toBe('');

    // Friendly form (what `tab.url` carries while the tab is still resolving —
    // this is the one that produced `freedom://private` in the address bar).
    expect(mod.deriveSwitchedTabDisplay({ url: 'freedom://private', ...common })).toBe('');
    expect(mod.deriveDisplayAddress({ url: 'freedom://private', ...common })).toBe('');

    // Other internal pages are unaffected.
    expect(
      mod.deriveSwitchedTabDisplay({ url: 'file:///app/pages/settings.html', ...common })
    ).toBe('freedom://settings');

    // An uncommitted edit still wins over the empty new-tab derivation: a
    // private new tab the user has already typed into comes back with the
    // draft, not blanked. #314 layered on #312.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'freedom://private',
        ...common,
        addressBarPendingInput: 'half-typed',
      })
    ).toBe('half-typed');
  });

  test('restores an uncommitted address-bar edit on tab switch (#314)', async () => {
    const mod = await loadNavigationUtils({ history: 'history.html' });

    const base = {
      url: 'https://committed.example/page',
      bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
      homeUrlNormalized: 'file:///app/pages/home.html',
    };

    // A draft wins over the committed URL whether or not the tab is loading —
    // that gate is exactly what discarded the edit before.
    expect(
      mod.deriveSwitchedTabDisplay({ ...base, addressBarPendingInput: 'half-typed-url' })
    ).toBe('half-typed-url');
    expect(
      mod.deriveSwitchedTabDisplay({
        ...base,
        isLoading: true,
        addressBarSnapshot: 'snapshot value',
        addressBarPendingInput: 'half-typed-url',
      })
    ).toBe('half-typed-url');

    // A bar the user emptied restores as empty, not as the committed URL.
    expect(mod.deriveSwitchedTabDisplay({ ...base, addressBarPendingInput: '' })).toBe('');

    // No draft (the normal case): unchanged behaviour.
    expect(mod.deriveSwitchedTabDisplay({ ...base, addressBarPendingInput: null })).toBe(
      'https://committed.example/page'
    );
  });

  test('derives switched tab display values for loading, internal pages, and view-source', async () => {
    const mod = await loadNavigationUtils({
      history: 'history.html',
    });

    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'https://loading.example',
        isLoading: true,
        addressBarSnapshot: 'typed value',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('typed value');

    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/history.html',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('freedom://history');

    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'view-source:http://127.0.0.1:1633/bzz/abcdef/docs',
        isViewingSource: true,
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
        knownEnsNames: new Map([['abcdef', 'name.eth']]),
      })
    ).toBe('view-source:bzz://name.eth/docs');

    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/home.html',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('');

    // A tab parked on an error page restores the friendly target from the
    // `url` param, not the raw file:// error.html URL.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/error.html?error=ERR_CONNECTION_REFUSED&url=ipfs%3A%2F%2Fvitalik.eth&protocol=ipfs&retry=ipfs%3A%2F%2Fvitalik.eth',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
        ipfsRoutePrefix: 'http://127.0.0.1:8080/ipfs/',
        ipnsRoutePrefix: 'http://127.0.0.1:8080/ipns/',
      })
    ).toBe('ipfs://vitalik.eth');

    // Same rule for the name-resolution interstitials (#235): a tab parked
    // on one restores the blocked name, never the interstitial's file:// path.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/ens-unverified.html?name=retry.tez&uri=ipfs%3A%2F%2FQmRetryTez',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('retry.tez');

    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/ens-conflict.html?name=lagged.tez&block=%7B%7D&groups=%5B%5D',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('lagged.tez');

    // Fail-safe: an interstitial with no `name` param clears the address bar
    // rather than falling through to its on-disk path — the same fallback the
    // active-tab did-navigate handler applies.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/ens-conflict.html',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('');

    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/ens-unverified.html?uri=ipfs%3A%2F%2FQmRetryTez',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('');

    // The onchain trust gate follows the same rule with its own param: a tab
    // parked on it restores the `web3://` app identity, never the gate's
    // file:// path — which carries the single-use approval token.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/onchain-unverified.html?target=web3%3A%2F%2F0x00000095643cffa7d9fae407a84dfcb6406456c6.eip155-1%2F&token=abc123&conflict=1',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('web3://0x00000095643cffa7d9fae407a84dfcb6406456c6/');

    // A non-default chain keeps its `:<chainId>` suffix, same as the active
    // tab's address bar.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'file:///app/pages/onchain-unverified.html?target=web3%3A%2F%2F0x00000095643cffa7d9fae407a84dfcb6406456c6.eip155-100%2Fswap&token=abc123',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('web3://0x00000095643cffa7d9fae407a84dfcb6406456c6:100/swap');

    // Fail-safe: a gate URL with a missing/non-web3 target clears the address
    // bar rather than falling through to its on-disk path.
    for (const url of [
      'file:///app/pages/onchain-unverified.html',
      'file:///app/pages/onchain-unverified.html?target=https%3A%2F%2Fevil.example&token=abc123',
    ]) {
      expect(
        mod.deriveSwitchedTabDisplay({
          url,
          bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
          homeUrlNormalized: 'file:///app/pages/home.html',
        })
      ).toBe('');
    }

    // `view-source:` of the gate is refused at dispatch, but a tab that
    // already holds one (session restore, a pre-fix history entry) must not
    // repaint the approval token into the address bar on switchback either:
    // the gate test also runs on the stripped URL, and fails safe to blank.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'view-source:file:///app/pages/onchain-unverified.html?target=web3%3A%2F%2F0x00000095643cffa7d9fae407a84dfcb6406456c6.eip155-1%2F&token=aaaabbbbcccc',
        isViewingSource: true,
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('');

    // …but a remote look-alike path is real content and keeps its own URL.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'https://evil.test/pages/onchain-unverified.html?target=web3%3A%2F%2F0x00000095643cffa7d9fae407a84dfcb6406456c6.eip155-1%2F',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe(
      'https://evil.test/pages/onchain-unverified.html?target=web3%3A%2F%2F0x00000095643cffa7d9fae407a84dfcb6406456c6.eip155-1%2F'
    );

    // The interstitial test runs on the committed URL as-is, never on the
    // `view-source:` inner URL: viewing an interstitial's source is source
    // text, not the block itself, and the active-tab handler's view-source
    // branch (which runs ahead of its interstitial branch) shows
    // `view-source:<inner display>`. Both surfaces have to agree.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'view-source:file:///app/pages/ens-conflict.html?name=lagged.tez&block=%7B%7D',
        isViewingSource: true,
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('view-source:file:///app/pages/ens-conflict.html?name=lagged.tez&block=%7B%7D');

    // #235 regression: a remote page served at a chrome-look-alike path must
    // never dictate the switched-tab address bar. `deriveSwitchedTabDisplay`
    // used to run both the interstitial and the error-page recovery on a bare
    // `/<file>.html` substring test, so `https://evil.test/error.html?url=…`
    // repainted the address bar (protocol icon included) with the attacker's
    // chosen value while the webview rendered the attacker's page.
    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'https://evil.test/error.html?error=offline&url=bzz%3A%2F%2Fvitalik.eth&protocol=swarm',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('https://evil.test/error.html?error=offline&url=bzz%3A%2F%2Fvitalik.eth&protocol=swarm');

    expect(
      mod.deriveSwitchedTabDisplay({
        url: 'https://evil.test/ens-conflict.html?name=bank.eth',
        bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toBe('https://evil.test/ens-conflict.html?name=bank.eth');
  });

  test('computes bookmark bar state and extracts original urls from error pages', async () => {
    const mod = await loadNavigationUtils();

    expect(
      mod.getBookmarkBarState({
        url: '',
        bookmarkBarOverride: false,
        homeUrl: 'file:///app/pages/home.html',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toEqual({
      isHomePage: true,
      visible: true,
    });

    expect(
      mod.getBookmarkBarState({
        url: 'https://example.com',
        bookmarkBarOverride: true,
        homeUrl: 'file:///app/pages/home.html',
        homeUrlNormalized: 'file:///app/pages/home.html',
      })
    ).toEqual({
      isHomePage: false,
      visible: true,
    });

    expect(
      mod.getOriginalUrlFromErrorPage(
        'file:///app/pages/error.html?error=offline&url=https%3A%2F%2Fexample.com',
        'file:///app/pages/error.html'
      )
    ).toBe('https://example.com');
    expect(mod.getOriginalUrlFromErrorPage('https://example.com')).toBeNull();
    expect(mod.getOriginalUrlFromErrorPage('not-a-url/error.html?')).toBeNull();
    // Only the shell's own error page counts (#235).
    expect(
      mod.getOriginalUrlFromErrorPage('https://evil.test/error.html?url=bzz%3A%2F%2Fvitalik.eth')
    ).toBeNull();
    expect(
      mod.getOriginalUrlFromErrorPage('file:///app/pages/error.html.evil?url=https%3A%2F%2Fa.test')
    ).toBeNull();
  });

  // #1497: a Tor window's "waiting for Tor" notice names the page it waits
  // for, and the address bar keeps that page, not the start page's emptiness.
  test("a Tor window's notice stands for the page it waits for", async () => {
    const mod = await loadNavigationUtils({ tor: 'tor.html', settings: 'settings.html' });
    const notice = 'file:///app/pages/tor.html?url=https%3A%2F%2Fcheck.torproject.org%2F#offline';
    expect(mod.getHeldUrlFromTorNotice(notice)).toBe('https://check.torproject.org/');
    // The plain Tor page is the window's start page, and stands for nothing.
    expect(mod.getHeldUrlFromTorNotice('file:///app/pages/tor.html')).toBeNull();
    expect(mod.getHeldUrlFromTorNotice('file:///app/pages/tor.html#offline')).toBeNull();
    // Only the shell's own Tor page counts (#235).
    expect(
      mod.getHeldUrlFromTorNotice('https://evil.test/pages/tor.html?url=https%3A%2F%2Fa.test')
    ).toBeNull();
    expect(
      mod.getHeldUrlFromTorNotice('file:///app/pages/tor.html.evil?url=https%3A%2F%2Fa.test')
    ).toBeNull();

    const common = {
      bzzRoutePrefix: 'http://127.0.0.1:1633/bzz/',
      homeUrlNormalized: 'file:///app/pages/home.html',
    };
    // Switching back to the waiting tab restores the page it waits for.
    expect(mod.deriveSwitchedTabDisplay({ url: notice, ...common })).toBe(
      'https://check.torproject.org/'
    );
    // The start page itself still shows an empty address bar.
    expect(mod.deriveSwitchedTabDisplay({ url: 'file:///app/pages/tor.html', ...common })).toBe('');
  });
});
