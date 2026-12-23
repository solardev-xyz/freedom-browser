// IPC channel names shared between main and renderer processes

module.exports = {
  // Bookmarks
  BOOKMARKS_GET: 'bookmarks:get',
  BOOKMARKS_ADD: 'bookmarks:add',
  BOOKMARKS_UPDATE: 'bookmarks:update',
  BOOKMARKS_REMOVE: 'bookmarks:remove',
  BOOKMARKS_REORDER: 'bookmarks:reorder',
  BOOKMARKS_BAR_TOGGLE: 'bookmarks-bar:toggle',

  // Ant node management
  ANT_START: 'ant:start',
  ANT_STOP: 'ant:stop',
  ANT_GET_STATUS: 'ant:getStatus',
  ANT_STATUS_UPDATE: 'ant:statusUpdate',
  ANT_CHECK_BINARY: 'ant:checkBinary',
  ANT_API_GET: 'ant:api-get',
  ANT_CACHE_STATUS: 'ant:cache-status',
  ANT_CACHE_GET_SETTINGS: 'ant:cache-get-settings',
  ANT_CACHE_SET_SIZE: 'ant:cache-set-size',
  ANT_CACHE_CLEAR: 'ant:cache-clear',

  // IPFS node management
  IPFS_START: 'ipfs:start',
  IPFS_STOP: 'ipfs:stop',
  IPFS_GET_STATUS: 'ipfs:getStatus',
  IPFS_STATUS_UPDATE: 'ipfs:statusUpdate',
  IPFS_CHECK_BINARY: 'ipfs:checkBinary',

  // Myotis P2P Ethereum light client (experimental)
  MYOTIS_START: 'myotis:start',
  MYOTIS_STOP: 'myotis:stop',
  MYOTIS_RETRY_CHECKPOINT: 'myotis:retryCheckpoint',
  MYOTIS_REPAIR_SYNC_DATA: 'myotis:repairSyncData',
  MYOTIS_RECOVERY_HELP: 'myotis:recoveryHelp',
  MYOTIS_GET_STATUS: 'myotis:getStatus',
  MYOTIS_STATUS_UPDATE: 'myotis:statusUpdate',

  // Radicle node management
  RADICLE_START: 'radicle:start',
  RADICLE_STOP: 'radicle:stop',
  RADICLE_GET_STATUS: 'radicle:getStatus',
  RADICLE_STATUS_UPDATE: 'radicle:statusUpdate',
  RADICLE_CHECK_BINARY: 'radicle:checkBinary',
  RADICLE_SEED: 'radicle:seed',
  // Whether the asking page's window may seed: a private window only with
  // Allow seeding from private windows on (freedom-core design 0008,
  // question 11). The Radicle viewer shows its Seed button by it.
  RADICLE_GET_SEED_AVAILABILITY: 'radicle:getSeedAvailability',
  RADICLE_GET_CONNECTIONS: 'radicle:getConnections',
  RADICLE_SYNC_REPO: 'radicle:syncRepo',
  RADICLE_GET_SEED_STATUS: 'radicle:getSeedStatus',
  RADICLE_SEED_STATUS_UPDATE: 'radicle:seedStatusUpdate',
  // Radicle's repair under the service (freedom-core design 0008, "The
  // escape"): "still repairing", and the quarantined repositories' Remove.
  RADICLE_GET_REPAIR: 'radicle:getRepair',
  RADICLE_REPAIR_UPDATE: 'radicle:repairUpdate',
  RADICLE_REMOVE_QUARANTINED: 'radicle:removeQuarantined',

  // Tor (Arti) node management — routes .onion traffic via a local SOCKS proxy
  TOR_START: 'tor:start',
  TOR_STOP: 'tor:stop',
  TOR_GET_STATUS: 'tor:getStatus',
  TOR_STATUS_UPDATE: 'tor:statusUpdate',
  TOR_CHECK_BINARY: 'tor:checkBinary',
  TOR_GET_VERSION: 'tor:getVersion',
  // Start Tor for an .onion address the user asked for, turning it on (#1248).
  TOR_START_FOR_ONION: 'tor:start-for-onion',

  // ENS resolution
  ENS_RESOLVE: 'ens:resolve',
  ENS_RESOLVE_ADDRESS: 'ens:resolve-address',
  ENS_RESOLVE_REVERSE: 'ens:resolve-reverse',
  ENS_INVALIDATE_CONTENT: 'ens:invalidate-content',

  // "Open without gateway" offer for an ENS/Swarm gateway URL (#70)
  GATEWAY_OFFER: 'gateway:offer',

  // Contract-hosted application provenance (host chrome only)
  ONCHAIN_APP_GET_PROVENANCE: 'onchain-app:get-provenance',

  // A dweb page's content label, for the trust panel (host chrome only)
  DWEB_GET_CONTENT_TRUST: 'dweb:get-content-trust',

  // Tezos Domains website resolution
  TEZOS_DOMAINS_RESOLVE: 'tezos-domains:resolve',
  TEZOS_DOMAINS_INVALIDATE: 'tezos-domains:invalidate',

  // Settings
  SETTINGS_GET: 'settings:get',
  SETTINGS_SAVE: 'settings:save',
  SETTINGS_UPDATED: 'settings:updated',

  // Ad blocking
  ADBLOCK_GET_STATUS: 'adblock:get-status',
  ADBLOCK_GET_ALLOWLIST: 'adblock:get-allowlist',
  ADBLOCK_ADD_ALLOWLIST_HOST: 'adblock:add-allowlist-host',
  ADBLOCK_REMOVE_ALLOWLIST_HOST: 'adblock:remove-allowlist-host',
  ADBLOCK_COSMETIC: 'adblock:cosmetic',
  ADBLOCK_SCRIPTLETS: 'adblock:scriptlets',
  // Keyboard shortcuts (Settings > Shortcuts page ↔ main). State/preview
  // are reads; set/reset persist overrides into the settings store, whose
  // SETTINGS_UPDATED broadcast then rebuilds the menu and refreshes the
  // renderer keydown matcher.
  SHORTCUTS_GET_STATE: 'shortcuts:get-state',
  SHORTCUTS_PREVIEW_BINDING: 'shortcuts:preview-binding',
  SHORTCUTS_SET_OVERRIDE: 'shortcuts:set-override',
  SHORTCUTS_RESET: 'shortcuts:reset',
  // Settings > Shortcuts arming/disarming a recording, so the browser-process
  // tab-switch keys (tab-switch-keys.js) let the chord reach the page.
  SHORTCUTS_SET_RECORDING: 'shortcuts:set-recording',
  // A tab page's digit-row keydown it did not cancel (webview-preload.js), so
  // tab-switch-keys.js can zoom where the menu accelerator cannot.
  PAGE_UNHANDLED_KEY: 'page:unhandled-key',

  // Bzz routing (Swarm)
  BZZ_SET_BASE: 'bzz:set-base',
  BZZ_CLEAR_BASE: 'bzz:clear-base',
  BZZ_START_PROBE: 'bzz:start-probe',
  BZZ_AWAIT_PROBE: 'bzz:await-probe',
  BZZ_CANCEL_PROBE: 'bzz:cancel-probe',

  // Window
  WINDOW_SET_TITLE: 'window:set-title',
  WINDOW_CLOSE: 'window:close',
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_TOGGLE_FULLSCREEN: 'window:toggle-fullscreen',
  // main → chrome: the window entered (true) or left (false) full screen;
  // the chrome hides itself while it is (browser-fullscreen.js, #78).
  WINDOW_FULLSCREEN_CHANGED: 'window:fullscreen-changed',
  WINDOW_TOGGLE_TOOLBARS_HIDDEN: 'window:toggle-toolbars-hidden',
  // main → chrome: the window became toolbarsHidden (true) or got its chrome back
  // (false); the chrome hides itself as in full screen (browser-fullscreen.js).
  WINDOW_TOOLBARS_HIDDEN_CHANGED: 'window:toolbars-hidden-changed',
  // chrome → main: the pointer reached the top edge of a window with its toolbars hidden.
  WINDOW_REVEAL_EDGE_BAR: 'window:reveal-edge-bar',
  // main → chrome: show (true) or fold (false) the edge bar.
  WINDOW_EDGE_BAR_CHANGED: 'window:edge-bar-changed',
  // chrome → main: a drag on the edge bar, 'start' | 'move' | 'end'.
  WINDOW_EDGE_BAR_DRAG: 'window:edge-bar-drag',
  WINDOW_NEW: 'window:new',
  // Private windows (ephemeral, non-persisted partition per window)
  WINDOW_NEW_PRIVATE: 'window:new-private',
  // A Tor window (#473): a private window whose traffic goes through Arti.
  WINDOW_NEW_TOR: 'window:new-tor',
  // Sync, from the tab preload when its boot switch is missing: is this a Tor
  // window's tab? (the PRIVATE_IS_PRIVATE fallback's sibling)
  PRIVATE_IS_TOR: 'private:is-tor',
  // Sync (sendSync) — webview preloads ask whether they run inside a
  // private window before injecting the wallet providers.
  PRIVATE_IS_PRIVATE: 'private:is-private',
  WINDOW_GET_PLATFORM: 'window:get-platform',
  // chrome → main: whether two-finger swipes go back/forward (#980).
  WINDOW_GET_SWIPE_NAVIGATION: 'window:get-swipe-navigation',
  WINDOW_AWAIT_SWIPE_SCROLL_END: 'window:await-swipe-scroll-end',
  WINDOW_GET_BUTTON_LAYOUT: 'window:get-button-layout',

  // App
  APP_SHOW_ABOUT: 'app:show-about',
  APP_RELAUNCH: 'app:relaunch',

  // Profiles
  PROFILE_GET_ACTIVE: 'profile:get-active',
  PROFILE_LIST: 'profile:list',
  PROFILE_CREATE: 'profile:create',
  PROFILE_IMPORT: 'profile:import',
  PROFILE_RENAME: 'profile:rename',
  PROFILE_OPEN: 'profile:open',
  PROFILE_DELETE: 'profile:delete',
  PROFILE_UPDATE_NODE_CONFIG: 'profile:update-node-config',
  PROFILE_EXTERNAL_CANDIDATES: 'profile:external-candidates',
  PROFILE_EXTERNAL_CANDIDATES_DECISION: 'profile:external-candidates-decision',
  PROFILE_UPDATED: 'profile:updated',
  // Create-modal round trip: a page/menu requests the chrome's create modal
  // (renderer→main), main relays a show command to the owning/focused window
  // (main→renderer) which opens the shared #profile-create-modal.
  PROFILE_REQUEST_CREATE_MODAL: 'profile:request-create-modal',
  PROFILE_SHOW_CREATE_MODAL: 'profile:show-create-modal',

  // History
  HISTORY_GET: 'history:get',
  // Bounded queries, answered off the main thread (#503): address-bar
  // suggestion candidates, and one page of the History page's list.
  HISTORY_AUTOCOMPLETE: 'history:autocomplete',
  HISTORY_PAGE: 'history:page',
  HISTORY_ADD: 'history:add',
  HISTORY_REMOVE: 'history:remove',
  HISTORY_CLEAR: 'history:clear',

  // Downloads
  DOWNLOADS_GET: 'downloads:get',
  DOWNLOADS_PAUSE: 'downloads:pause',
  DOWNLOADS_RESUME: 'downloads:resume',
  DOWNLOADS_CANCEL: 'downloads:cancel',
  DOWNLOADS_OPEN_FILE: 'downloads:open-file',
  DOWNLOADS_SHOW_IN_FOLDER: 'downloads:show-in-folder',
  DOWNLOADS_OPEN_ARTIFACT: 'downloads:open-artifact',
  DOWNLOADS_SHOW_ARTIFACT_IN_FOLDER: 'downloads:show-artifact-in-folder',
  DOWNLOADS_REMOVE: 'downloads:remove',
  DOWNLOADS_CLEAR: 'downloads:clear',
  // Main→renderer, sent to the download's owning window only — drives the
  // shelf card in that window's chrome (a download started in window A must
  // not pop a card in window B).
  DOWNLOADS_UPDATED: 'downloads:updated',
  // Main→renderer broadcast to all webContents on every item mutation.
  // The freedom://downloads page subscribes; the row is already written
  // by the time it fires, so receivers just re-query.
  DOWNLOADS_CHANGED: 'downloads:changed',

  // Internal
  GET_WEBVIEW_PRELOAD_PATH: 'internal:get-webview-preload-path',
  GET_INTERNAL_PAGES: 'internal:get-pages',
  // Sync read of the Appearance theme ('system' | 'light' | 'dark') by the
  // webview preload, so internal pages can stamp the resolved scheme on
  // <html> before their first paint (see src/main/webview-preload.js).
  GET_THEME: 'internal:get-theme',
  GET_ETHEREUM_INJECT_SOURCE: 'internal:get-ethereum-inject-source',
  // The scripts and theme a tab needs to render a Markdown document, asked
  // for by the webview preload only on one (src/main/markdown-view.js).
  MARKDOWN_GET_VIEW: 'markdown:get-view',
  OPEN_URL_IN_NEW_TAB: 'internal:open-url-in-new-tab',
  SIDEBAR_OPEN_PUBLISH_SETUP: 'sidebar:open-publish-setup',

  // Automation IPC is restricted to the trusted browser chrome renderer.
  AUTOMATION_BIND_TAB: 'automation:bind-tab',
  // Main → trusted browser chrome renderer, with a renderer → main result.
  // The request targets an already-bound numeric renderer tab; page content
  // never receives either channel.
  AUTOMATION_NAVIGATE: 'automation:navigate',
  AUTOMATION_NAVIGATE_RESULT: 'automation:navigate-result',
  AUTOMATION_STOP_LOADING: 'automation:stop-loading',
  AUTOMATION_CREATE_TAB: 'automation:create-tab',
  AUTOMATION_CREATE_TAB_RESULT: 'automation:create-tab-result',
  AUTOMATION_CLOSE_TAB: 'automation:close-tab',
  AUTOMATION_CLOSE_TAB_RESULT: 'automation:close-tab-result',
  AUTOMATION_FOCUS_TAB: 'automation:focus-tab',
  AUTOMATION_FOCUS_TAB_RESULT: 'automation:focus-tab-result',

  // Embedded agent IPC is available only through the trusted chrome preload.
  AGENT_OPEN: 'agent:open',
  AGENT_SETUP_STATE: 'agent:setup-state',
  AGENT_PROVIDER_CHANGED_EVENT: 'agent:provider:changed',
  AGENT_START: 'agent:start',
  AGENT_STEER: 'agent:steer',
  AGENT_PAUSE: 'agent:pause',
  AGENT_RESUME: 'agent:resume',
  AGENT_STOP: 'agent:stop',
  AGENT_APPROVAL_DECIDE: 'agent:approval:decide',
  AGENT_GET_STATE: 'agent:get-state',
  AGENT_PAGE_ACTIONS: 'agent:page-actions',
  AGENT_CLEAR_CONVERSATION: 'agent:clear-conversation',
  AGENT_HELPER_REPORTS: 'agent:helper-reports',
  AGENT_HISTORY_LIST: 'agent:history:list',
  AGENT_HISTORY_OPEN: 'agent:history:open',
  AGENT_HISTORY_RENAME: 'agent:history:rename',
  AGENT_HISTORY_DELETE: 'agent:history:delete',
  AGENT_ATTACHMENTS_PICK_FILES: 'agent:attachments:pick-files',
  AGENT_ATTACHMENTS_DROP_FILES: 'agent:attachments:drop-files',
  AGENT_ATTACHMENTS_PICK_FOLDER: 'agent:attachments:pick-folder',
  AGENT_ATTACHMENTS_REMOVE: 'agent:attachments:remove',
  AGENT_ATTACHMENTS_REVOKE: 'agent:attachments:revoke',
  AGENT_ATTACHMENTS_PREVIEW: 'agent:attachments:preview',
  AGENT_PRIVACY_SETTINGS_SET: 'agent:privacy-settings:set',
  AGENT_APPROVAL_MODE_SET: 'agent:approval-mode:set',
  AGENT_TAB_CLAIM: 'agent:tab:claim',
  AGENT_WORKSPACE_HISTORY: 'agent:workspace:history',
  AGENT_WORKSPACE_INSPECT: 'agent:workspace:inspect',
  AGENT_PROJECT_ACCESS: 'agent:project:access',
  AGENT_PROCESS_STOP: 'agent:process:stop',
  AGENT_PROCESS_PREVIEW_OPEN: 'agent:process:preview-open',
  AGENT_PUBLICATION_OPEN: 'agent:publication:open',
  AGENT_EVENT: 'agent:event',
  AGENT_DICTATION_STATE: 'agent:dictation:state',
  AGENT_DICTATION_CHOOSE: 'agent:dictation:choose',
  AGENT_DICTATION_INSTALL: 'agent:dictation:install',
  AGENT_DICTATION_BEGIN: 'agent:dictation:begin',
  AGENT_DICTATION_APPEND: 'agent:dictation:append',
  AGENT_DICTATION_FINISH: 'agent:dictation:finish',
  AGENT_DICTATION_CANCEL: 'agent:dictation:cancel',
  AGENT_DICTATION_EVENT: 'agent:dictation:event',
  AGENT_MCP_CONNECTIONS: 'agent:mcp:connections',
  // Not AGENT_-prefixed on purpose: when Agent storage cannot open,
  // registerUnavailableAgentIpc claims every AGENT_* request channel, but this
  // one belongs to main/index.js and answers whether storage opened or not.
  // Under an AGENT_ key the second registration threw during bootstrap and the
  // browser never opened (#803).
  WEBMCP_LAUNCH_STATE: 'agent:webmcp:launch-state',
  // Whether this launch blocks third-party cookies (third-party-cookies.js):
  // Settings offers a restart when the stored choice differs (#474).
  THIRD_PARTY_COOKIES_LAUNCH_STATE: 'cookies:third-party:launch-state',
  AGENT_PROVIDER_GET_STATUS: 'agent:provider:get-status',
  AGENT_PROVIDER_GET_CATALOG: 'agent:provider:get-catalog',
  AGENT_PROVIDER_REFRESH_MODELS: 'agent:provider:refresh-models',
  AGENT_PROVIDER_SET_PREFERENCES: 'agent:provider:set-preferences',
  AGENT_PROVIDER_TEST_CONNECTION: 'agent:provider:test-connection',
  AGENT_PROVIDER_CONFIGURE_HOSTED: 'agent:provider:configure-hosted',
  AGENT_PROVIDER_CONFIGURE_OLLAMA: 'agent:provider:configure-ollama',
  AGENT_PROVIDER_LOGIN_SUBSCRIPTION: 'agent:provider:login-subscription',
  AGENT_PROVIDER_CANCEL_LOGIN: 'agent:provider:cancel-login',
  AGENT_PROVIDER_SUBMIT_LOGIN: 'agent:provider:submit-login',
  AGENT_PROVIDER_AUTH_EVENT: 'agent:provider:auth-event',
  AGENT_PROVIDER_SELECT_MODEL: 'agent:provider:select-model',
  AGENT_PROVIDER_REMOVE: 'agent:provider:remove',
  AGENT_PROVIDER_CLEAR: 'agent:provider:clear',

  // Favicons
  FAVICON_GET: 'favicon:get',
  FAVICON_GET_CACHED: 'favicon:get-cached',
  FAVICON_FETCH: 'favicon:fetch',
  FAVICON_FETCH_WITH_KEY: 'favicon:fetch-with-key',

  // Service Registry
  SERVICE_REGISTRY_UPDATE: 'service-registry:update',
  SERVICE_REGISTRY_GET: 'service-registry:get',

  // Context Menu
  CONTEXT_MENU_SAVE_IMAGE: 'context-menu:save-image',

  // Window with URL
  WINDOW_NEW_WITH_URL: 'window:new-with-url',

  // Find in page (main → renderer: Edit menu / accelerator opens the bar)
  FIND_IN_PAGE_OPEN: 'find:open',

  // Tab navigation
  TAB_NEXT: 'tab:next',
  TAB_PREV: 'tab:prev',
  // Select a tab by position (Cmd/Ctrl+1…8) or the last tab (Cmd/Ctrl+9);
  // payload is the 1-based position or 'last' (#717).
  TAB_SELECT: 'tab:select',
  TAB_MOVE_LEFT: 'tab:move-left',
  TAB_MOVE_RIGHT: 'tab:move-right',
  TAB_REOPEN_CLOSED: 'tab:reopen-closed',

  // Bookmarks bar
  BOOKMARKS_TOGGLE_BAR: 'bookmarks:toggle-bar',

  // GitHub Bridge
  GITHUB_BRIDGE_IMPORT: 'github-bridge:import',
  GITHUB_BRIDGE_PROGRESS: 'github-bridge:progress',
  GITHUB_BRIDGE_CHECK_GIT: 'github-bridge:check-git',
  GITHUB_BRIDGE_CHECK_PREREQUISITES: 'github-bridge:check-prerequisites',
  GITHUB_BRIDGE_VALIDATE_URL: 'github-bridge:validate-url',
  GITHUB_BRIDGE_CHECK_EXISTING: 'github-bridge:check-existing',

  // Identity Management
  IDENTITY_GENERATE_MNEMONIC: 'identity:generate-mnemonic',
  IDENTITY_CREATE_VAULT: 'identity:create-vault',
  IDENTITY_IMPORT_MNEMONIC: 'identity:import-mnemonic',
  IDENTITY_UNLOCK: 'identity:unlock',
  IDENTITY_LOCK: 'identity:lock',
  IDENTITY_GET_STATUS: 'identity:get-status',
  IDENTITY_INJECT_ALL: 'identity:inject-all',
  IDENTITY_EXPORT_MNEMONIC: 'identity:export-mnemonic',
  IDENTITY_EXPORT_PRIVATE_KEY: 'identity:export-private-key',
  IDENTITY_CHANGE_PASSWORD: 'identity:change-password',
  IDENTITY_DELETE_VAULT: 'identity:delete-vault',
  IDENTITY_VALIDATE_MNEMONIC: 'identity:validate-mnemonic',
  IDENTITY_PREVIEW_IMPORT: 'identity:preview-import',

  // Chains — served by the network registry
  NETWORKS_GET_CHAINS: 'networks:get-chains',
  NETWORKS_GET_CHAIN: 'networks:get-chain',
  NETWORKS_GET_AVAILABLE_CHAINS: 'networks:get-available-chains',
  NETWORKS_IS_CHAIN_AVAILABLE: 'networks:is-chain-available',
  NETWORKS_ADD_CHAIN: 'networks:add-chain',
  NETWORKS_REMOVE_CHAIN: 'networks:remove-chain',

  // Tokens
  TOKENS_GET_TOKENS: 'tokens:get-tokens',
  TOKENS_GET_TOKEN: 'tokens:get-token',
  TOKENS_ADD_TOKEN: 'tokens:add-token',
  TOKENS_REMOVE_TOKEN: 'tokens:remove-token',

  // Wallet Transactions
  WALLET_ESTIMATE_GAS: 'wallet:estimate-gas',
  WALLET_GET_GAS_PRICE: 'wallet:get-gas-price',
  WALLET_FEE_CHECK: 'wallet:fee-check',
  WALLET_BUILD_ERC20_DATA: 'wallet:build-erc20-data',
  WALLET_PARSE_AMOUNT: 'wallet:parse-amount',
  WALLET_SEND_TRANSACTION: 'wallet:send-transaction',
  WALLET_GET_TRANSACTION_STATUS: 'wallet:get-transaction-status',
  WALLET_WAIT_FOR_TRANSACTION: 'wallet:wait-for-transaction',
  // Main→chrome broadcast: a stored wallet record changed outside a
  // renderer-driven call (a Ledger sign turned a record `matched`,
  // #1065). Receivers just re-query the wallet list.
  WALLET_RECORDS_CHANGED: 'wallet:records-changed',

  // x402 — payment interstitial (renderer ↔ main)
  X402_GET_DETAILS: 'x402:get-details',
  X402_APPROVE: 'x402:approve',
  // Subresource approval-card reject (Option α — sign-on-click path).
  // Settles the detector's awaited approval Promise so it returns null
  // and the original 402 propagates to the page. Distinct from
  // X402_CANCEL: cancel navigates the webview away from a mainFrame
  // paywall page; reject just declines a subresource charge.
  X402_REJECT: 'x402:reject',
  // Dedicated resume channel for the locked-vault auto-pay flow. The
  // renderer's `handleAutoPayUnlock` is the only caller. Manual approve
  // clicks go through X402_APPROVE and must not consume an unlock-resume
  // token meant for a different charge.
  X402_RESUME_UNLOCK: 'x402:resume-unlock',
  X402_CANCEL: 'x402:cancel',
  // User-initiated balance refresh from the insufficient-funds card.
  // No automatic RPC at Pay click — this is the explicit escape hatch
  // when the user knows the cached balance is stale.
  X402_REFRESH_BALANCES: 'x402:refresh-balances',
  X402_GET_ALL_PERMISSIONS: 'x402:get-all-permissions',
  X402_READ_PERMISSIONS: 'x402:read-permissions',
  X402_REVOKE_PERMISSION: 'x402:revoke-permission',
  X402_REVOKE_ALL_FOR_ORIGIN: 'x402:revoke-all-for-origin',
  X402_UPDATE_PERMISSION: 'x402:update-permission',
  X402_GET_RECEIPTS: 'x402:get-receipts',

  // Sign-In with Ethereum over HTTP auth (#1152) — sign-in card (renderer ↔ main)
  SIWE_CHALLENGE: 'siwe:challenge',
  SIWE_CHALLENGE_CLOSED: 'siwe:challenge-closed',
  SIWE_GET_CHALLENGE: 'siwe:get-challenge',
  SIWE_PREPARE: 'siwe:prepare',
  SIWE_COMPLETE: 'siwe:complete',
  SIWE_CANCEL: 'siwe:cancel',

  // Unified payment history (x402 + wallet sends + dapp sends)
  PAYMENTS_GET_RECENT: 'payments:get-recent',
  PAYMENTS_GET_BY_ID: 'payments:get-by-id',
  PAYMENTS_GET_COUNT: 'payments:get-count',
  PAYMENTS_CLEAR: 'payments:clear',
  // Main→renderer broadcast on every row mutation (append / mark-
  // confirmed / mark-failed). Recent-payments mini-section + the
  // freedom://payments page subscribe; the row is already written by
  // the time it fires, so receivers just re-query.
  PAYMENTS_TX_RECORDED: 'payments:tx-recorded',

  // Site Permissions (web permission prompts: camera, mic, notifications, …)
  // Prompt round-trip: main asks the requesting window's renderer to show
  // the anchored prompt (main→renderer), the renderer answers with the
  // user's decision (renderer→main).
  PERMISSIONS_PROMPT_REQUEST: 'permissions:prompt-request',
  PERMISSIONS_PROMPT_RESPONSE: 'permissions:prompt-response',
  // Main withdraws a previously sent prompt (main→renderer): the
  // requesting document navigated away or its webContents was destroyed,
  // so the request was invalidated (denied once) on the main side.
  PERMISSIONS_PROMPT_CANCEL: 'permissions:prompt-cancel',
  // macOS only: the user allowed a site's camera/mic but the OS-level
  // privacy setting blocks Freedom itself (main→renderer notice).
  PERMISSIONS_OS_DENIED: 'permissions:os-denied',
  PERMISSIONS_GET_ALL: 'permissions:get-all',
  PERMISSIONS_GET_FOR_ORIGIN: 'permissions:get-for-origin',
  PERMISSIONS_REVOKE: 'permissions:revoke',
  PERMISSIONS_REVOKE_ORIGIN: 'permissions:revoke-origin',
  PERMISSIONS_REVOKE_ALL: 'permissions:revoke-all',
  // Main→renderer broadcast after any decision is recorded or revoked, so
  // the address-bar indicator and the settings page can re-query.
  PERMISSIONS_CHANGED: 'permissions:changed',
  // Passkey chooser (#5), src/main/passkeys.js. Main asks the window hosting
  // the requesting tab to choose among several passkeys
  // ({id, relyingPartyId, accounts, guestId}, main→renderer), withdraws it
  // when the tab navigates or closes ({id}, main→renderer), and the renderer
  // answers ({id, credentialId|null}, renderer→main). Chrome-only.
  PASSKEYS_CHOOSER_REQUEST: 'passkeys:chooser-request',
  PASSKEYS_CHOOSER_CANCEL: 'passkeys:chooser-cancel',
  PASSKEYS_CHOOSER_RESPONSE: 'passkeys:chooser-response',
  // Screen sharing (#951), src/main/permissions/screen-share.js. Main opens
  // the picker in the requesting tab's window (main→renderer) and closes it
  // when the request ends without a pick; the chrome lists one pane's
  // sources and answers with the pick or null (renderer→main). BLOCKED tells
  // the window a page that asked through getUserMedia's chromeMediaSource was
  // stopped; TAB_SHARED and TAB_UNSHARED tell a shared tab's window when its
  // share starts and ends (main→renderer).
  SCREEN_SHARE_PICKER_OPEN: 'screen-share:picker-open',
  SCREEN_SHARE_PICKER_CLOSE: 'screen-share:picker-close',
  SCREEN_SHARE_LIST_SOURCES: 'screen-share:list-sources',
  SCREEN_SHARE_RESPOND: 'screen-share:respond',
  SCREEN_SHARE_OPEN_SYSTEM_SETTINGS: 'screen-share:open-system-settings',
  SCREEN_SHARE_BLOCKED: 'screen-share:blocked',
  SCREEN_SHARE_TAB_SHARED: 'screen-share:tab-shared',
  SCREEN_SHARE_TAB_UNSHARED: 'screen-share:tab-unshared',
  // Popup blocker for tab webviews (#442), src/main/popup-blocker.js.
  // Webview preload → main: may this guest open a new tab for the dweb link
  // it intercepted (gesture consumed if so)? Answers a boolean.
  POPUPS_CLAIM: 'popups:claim',
  // Main → the owning window: a popup was blocked
  // ({guestId, url, targetName, reuseOnly, origin}).
  POPUPS_BLOCKED: 'popups:blocked',
  // Chrome → main: "Always allow pop-ups on this site" (origin). Recorded as
  // the `popups` site permission in the asking window's scope.
  POPUPS_ALLOW_SITE: 'popups:allow-site',
  // Address bar → main: open a typed external-protocol URL (magnet:, mailto:,
  // …) in its OS handler. Answers {opened, reason?}; see
  // src/main/external-protocol.js (#406).
  EXTERNAL_PROTOCOL_OPEN_FROM_ADDRESS_BAR: 'external-protocol:open-from-address-bar',

  // dApp Permissions
  DAPP_GET_PERMISSION: 'dapp:get-permission',
  DAPP_READ_PERMISSION: 'dapp:read-permission',
  DAPP_GRANT_PERMISSION: 'dapp:grant-permission',
  DAPP_REVOKE_PERMISSION: 'dapp:revoke-permission',
  DAPP_GET_ALL_PERMISSIONS: 'dapp:get-all-permissions',
  DAPP_GET_SIGNING_AUTO_APPROVE: 'dapp:get-signing-auto-approve',
  DAPP_SET_SIGNING_AUTO_APPROVE: 'dapp:set-signing-auto-approve',
  DAPP_REMOVE_TX_AUTO_APPROVE: 'dapp:remove-tx-auto-approve',

  // Swarm Provider Permissions
  SWARM_GET_PERMISSION: 'swarm:get-permission',
  SWARM_READ_PERMISSION: 'swarm:read-permission',
  SWARM_GRANT_PERMISSION: 'swarm:grant-permission',
  SWARM_REVOKE_PERMISSION: 'swarm:revoke-permission',
  SWARM_GET_ALL_PERMISSIONS: 'swarm:get-all-permissions',
  SWARM_SET_AUTO_APPROVE: 'swarm:set-auto-approve',
  SWARM_GRANT_MESSAGING: 'swarm:grant-messaging',
  SWARM_REVOKE_MESSAGING: 'swarm:revoke-messaging',
  SWARM_HAS_MESSAGING_GRANT: 'swarm:has-messaging-grant',
  SWARM_GRANT_STORAGE: 'swarm:grant-storage',
  SWARM_HAS_STORAGE_GRANT: 'swarm:has-storage-grant',
  SWARM_REVOKE_STORAGE: 'swarm:revoke-storage',
  SWARM_GRANT_ACT: 'swarm:grant-act',
  SWARM_REVOKE_ACT: 'swarm:revoke-act',
  SWARM_GET_ACT_GRANTS: 'swarm:get-act-grants',

  // Swarm permission manifests
  SWARM_MANIFEST_GET: 'swarm:manifest-get',
  SWARM_MANIFEST_USE_INDIVIDUAL: 'swarm:manifest-use-individual',
  SWARM_MANIFEST_DISCONNECT: 'swarm:manifest-disconnect',

  // Swarm Provider (main-process authority). Every window.swarm method goes
  // to main on page:request (freedom-core design 0011, PRQ-7d).
  // main -> chrome: a page's Swarm write failed because publishing isn't set
  // up ({ origin, reason }); the chrome shows its setup screen (PRQ-7c).
  SWARM_PUBLISH_SETUP_NEEDED: 'swarm:publish-setup-needed',
  // Question 4's surfaces (freedom-core design 0015, Messaging;
  // src/main/swarm/subscription-route-notices.js): the Nodes panel's and
  // Settings > Nodes' words while live messages to the Swarm node in use
  // are off ({ panel, settings }, each a string or null), read by the chrome
  // and by Settings, and pushed to the chrome when they change; and main ->
  // chrome, a site's live messages refused or ended, once per site per
  // session ({ site, text }).
  SWARM_MESSAGES_ROUTE_GET: 'swarm:messages-route-get',
  SWARM_MESSAGES_ROUTE: 'swarm:messages-route',
  SWARM_MESSAGES_NOTICE: 'swarm:messages-notice',

  // Swarm publish setup (src/main/swarm/publish-setup-service.js). Chrome
  // only, except the state read and push, which the internal pages also use.
  SWARM_SETUP_GET_STATE: 'swarm:setup-get-state',
  SWARM_SETUP_STATE: 'swarm:setup-state',
  SWARM_SETUP_WATCH: 'swarm:setup-watch',
  SWARM_SETUP_GET_PLANS: 'swarm:setup-get-plans',
  SWARM_SETUP_GET_EXTEND_OPTIONS: 'swarm:setup-get-extend-options',
  SWARM_SETUP_QUOTE: 'swarm:setup-quote',
  SWARM_SETUP_ARM: 'swarm:setup-arm',
  SWARM_SETUP_CANCEL: 'swarm:setup-cancel',
  // Dismiss a note of a payment that may still land, past its day (#1571).
  SWARM_SETUP_DISMISS_PAYMENT_NOTE: 'swarm:setup-dismiss-payment-note',
  SWARM_SETUP_DISMISS_UNRESOLVED: 'swarm:setup-dismiss-unresolved',
  SWARM_SETUP_RESTART_NODE: 'swarm:setup-restart-node',
  SWARM_CREDIT_SET_REFILL_CAP: 'swarm:credit-set-refill-cap',

  // The node's chequebook as browsing credit, and its swap-enable switch
  // (src/main/swarm/browsing-credit-service.js, #488). Chrome only.
  SWARM_CREDIT_GET_STATE: 'swarm:credit-get-state',
  SWARM_CREDIT_SET_SWAP_ENABLE: 'swarm:credit-set-swap-enable',

  // Swarm Feed Store
  SWARM_GET_ALL_ORIGINS: 'swarm:get-all-origins',
  SWARM_HAS_FEED_IDENTITY: 'swarm:has-feed-identity',
  SWARM_SET_FEED_IDENTITY: 'swarm:set-feed-identity',
  SWARM_GET_IDENTITY_MODE: 'swarm:get-identity-mode',
  SWARM_GET_ORIGIN_IDENTITIES: 'swarm:get-origin-identities',
  SWARM_CREATE_APP_SCOPED_IDENTITY: 'swarm:create-app-scoped-identity',
  SWARM_ENSURE_ANT_WALLET_IDENTITY: 'swarm:ensure-ant-wallet-identity',
  SWARM_ACTIVATE_FEED_IDENTITY: 'swarm:activate-feed-identity',
  SWARM_REVOKE_FEED_ACCESS: 'swarm:revoke-feed-access',

  // Radicle Provider Permissions
  RADICLE_GET_PERMISSION: 'radicle:get-permission',
  RADICLE_READ_PERMISSION: 'radicle:read-permission',
  RADICLE_GRANT_PERMISSION: 'radicle:grant-permission',
  RADICLE_REVOKE_PERMISSION: 'radicle:revoke-permission',
  RADICLE_GET_ALL_PERMISSIONS: 'radicle:get-all-permissions',
  RADICLE_GRANT_SIGNING: 'radicle:grant-signing',
  RADICLE_SET_AUTO_APPROVE: 'radicle:set-auto-approve',

  // Radicle node alias (chrome UI: sidebar Nodes tab)
  RADICLE_GET_ALIAS: 'radicle:get-alias',
  RADICLE_SET_ALIAS: 'radicle:set-alias',
};
