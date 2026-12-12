'use strict';

const crypto = require('crypto');
const { AutomationController } = require('./automation-controller');
const { createInitialAutomationPolicy } = require('./policy-controller');
const { WebContentsPageAdapter } = require('./adapters/web-contents-page-adapter');
const { AutomationError, ERROR_CODES } = require('./contract/errors');
const IPC = require('../../shared/ipc-channels');
const { setPageCustodyUndecided } = require('../wallet/agent-tab-custody');

const DEFAULT_DESKTOP_NAVIGATION_TIMEOUT_MS = 330_000;
const DEFAULT_DESKTOP_TAB_CONTROL_TIMEOUT_MS = 10_000;
// Chromium's net::ERR_ABORTED: a load cancelled by a newer navigation or Stop.
const NET_ERR_ABORTED = -3;

// Compare navigation URLs by their parsed form, so `https://a.example` and
// the `https://a.example/` Chromium reports for it are the same URL.
function normalizeNavigationUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}

function defaultNavigationRequestIdFactory() {
  return `nav_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

function defaultIsPrivateWebContents(webContents) {
  return require('../private/private-windows').isPrivateWebContents(webContents);
}

function createAutomationRuntime(options = {}) {
  const controller =
    options.controller ||
    new AutomationController({
      policyController: options.policyController || createInitialAutomationPolicy(),
      ...options.controllerOptions,
    });
  const adapters = new WeakMap();
  const desktopBindingsByHost = new WeakMap();
  const desktopControlsByHost = new WeakMap();
  const desktopBindingsByAutomationTab = new Map();
  const desktopLifecycleCreatedTabs = new Set();
  const tabLifecycleListeners = new Set();
  const isPrivateWebContents = options.isPrivateWebContents || defaultIsPrivateWebContents;
  const navigationRequestIdFactory =
    options.navigationRequestIdFactory || defaultNavigationRequestIdFactory;
  const desktopNavigationTimeoutMs =
    options.desktopNavigationTimeoutMs || DEFAULT_DESKTOP_NAVIGATION_TIMEOUT_MS;
  const desktopTabControlTimeoutMs =
    options.desktopTabControlTimeoutMs || DEFAULT_DESKTOP_TAB_CONTROL_TIMEOUT_MS;

  function emitTabLifecycle(event) {
    const normalized = Object.freeze({ ...event });
    for (const listener of tabLifecycleListeners) {
      try {
        listener(normalized);
      } catch {
        // One internal observer cannot break automation registry cleanup.
      }
    }
  }

  function subscribeTabLifecycle(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('Automation tab lifecycle listener must be a function');
    }
    tabLifecycleListeners.add(listener);
    return () => tabLifecycleListeners.delete(listener);
  }

  async function navigateDesktopTab(tabId, url) {
    const binding = desktopBindingsByAutomationTab.get(tabId);
    if (!binding) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'The desktop tab is not ready for controlled navigation',
        { retryable: true, suggestedAction: 'Wait for the tab to finish attaching and retry' }
      );
    }
    await binding.requestNavigation(url);
  }

  async function stopDesktopTab(tabId, webContents) {
    const binding = desktopBindingsByAutomationTab.get(tabId);
    if (binding) {
      binding.stopLoading();
    } else {
      webContents.stop?.();
    }
  }

  function registerWebContents(webContents, metadata = {}) {
    try {
      if (isPrivateWebContents(webContents)) return null;
    } catch {
      // Privacy classification is an eligibility gate. If it cannot be
      // evaluated reliably, keep the page outside the automation context.
      return null;
    }
    const existing = adapters.get(webContents);
    if (existing) return existing.tabId;

    let tabId;
    const adapter = new WebContentsPageAdapter(webContents, {
      kind: metadata.kind,
      ...(metadata.kind === 'desktop' && {
        navigate: (url) => navigateDesktopTab(tabId, url),
        stopLoading: () => stopDesktopTab(tabId, webContents),
      }),
    });
    tabId = controller.registerPage(adapter, metadata);
    const registration = { adapter, tabId };
    adapters.set(webContents, registration);
    const onCreatedWindow = (...args) => {
      const childWindow = args.find((value) => value?.webContents);
      if (childWindow?.webContents) {
        registerWebContents(childWindow.webContents, { kind: 'popup', openerTabId: tabId });
      }
    };
    webContents.on?.('did-create-window', onCreatedWindow);
    adapter.once('destroyed', () => {
      webContents.off?.('did-create-window', onCreatedWindow);
      const desktopBinding = desktopBindingsByAutomationTab.get(tabId);
      if (desktopBinding) {
        desktopBinding.bindingsByRendererTab.delete(desktopBinding.rendererTabId);
      }
      desktopBindingsByAutomationTab.delete(tabId);
      desktopLifecycleCreatedTabs.delete(tabId);
      controller.unregisterPage(tabId);
      adapters.delete(webContents);
      emitTabLifecycle({ type: 'tab_closed', tabId, kind: metadata.kind || 'unknown' });
    });
    return tabId;
  }

  function attachToHostWebContents(hostWebContents, { ipcMain } = {}) {
    if (!hostWebContents || typeof hostWebContents.on !== 'function') {
      throw new TypeError('attachToHostWebContents requires host WebContents');
    }
    const guestsById = new Map();
    const bindingsByRendererTab = new Map();
    const pendingNavigationRequests = new Map();
    const pendingTabControlRequests = new Map();
    desktopBindingsByHost.set(hostWebContents, bindingsByRendererTab);

    const settleNavigationRequest = (request, error = null) => {
      if (!pendingNavigationRequests.delete(request.requestId)) return;
      clearTimeout(request.timeout);
      request.cleanup();
      if (error) request.reject(error);
      else request.resolve();
    };

    const requestNavigation = (guestWebContents, rendererTabId, url) =>
      new Promise((resolve, reject) => {
        const requestId = navigationRequestIdFactory();
        let acknowledged = false;
        let navigationStarted = false;
        let navigationCompleted = false;
        // A tab still loading something else (a URL the user just typed, a
        // page held by the first ad-block engine) has that load cancelled by
        // this navigation, and Chromium reports the cancellation as one
        // main-frame ERR_ABORTED for the *superseded* URL after this
        // navigation has started. That failure belongs to the superseded
        // load, not to this request (#815). Three things keep the exemption
        // narrow (probed under Electron 44):
        // - An abort naming a URL only this request can own (one it
        //   redirected to, or one a later main-frame start named) is always
        //   this request's, even while armed: superseding a provisional load
        //   emits no abort at all, so the flag can stay armed.
        // - The URL asked for (and the one its own start named — the chrome
        //   can rewrite dweb names) can't decide it: the superseded load is
        //   often the very same URL, typed and held by the ad-block engine,
        //   then browser_navigate'd to (automation-kernel.spec.js "preserve
        //   HTTPS"). Such an abort is absorbed only while nothing else of
        //   this request has happened yet: one main-frame start, no redirect,
        //   no commit.
        // - Once an abort was absorbed, a did-stop-loading only completes the
        //   request if a main-frame commit happened. Stop on the new
        //   navigation emits no failure of its own, and an absorbed abort
        //   that was really this request's own is followed by a stop with no
        //   commit, so both still fail rather than resolve ok with the tab
        //   on the old page.
        let supersededAbortPending = guestWebContents.isLoading?.() === true;
        let supersededAbortConsumed = false;
        let navigationCommitted = false;
        const ownUrls = new Set([normalizeNavigationUrl(url)]);
        let mainFrameStarts = 0;
        let navigationRedirected = false;
        const request = {
          requestId,
          guestWebContents,
          resolve,
          reject,
          timeout: null,
          cleanup: () => {},
        };
        const completeWhenReady = () => {
          if (acknowledged && navigationCompleted) settleNavigationRequest(request);
        };
        const onStarted = (_event, startedUrl, isInPlace, isMainFrame) => {
          if (isMainFrame === false || isInPlace === true) return;
          navigationStarted = true;
          mainFrameStarts += 1;
          ownUrls.add(normalizeNavigationUrl(startedUrl));
        };
        const onRedirected = (_event, redirectedUrl, isInPlace, isMainFrame) => {
          if (!navigationStarted || isMainFrame === false || isInPlace === true) return;
          navigationRedirected = true;
          ownUrls.add(normalizeNavigationUrl(redirectedUrl));
        };
        const onCommitted = () => {
          if (navigationStarted) navigationCommitted = true;
        };
        const onStopped = () => {
          if (!navigationStarted) return;
          if (supersededAbortConsumed && !navigationCommitted) {
            settleNavigationRequest(
              request,
              new AutomationError(
                ERROR_CODES.NAVIGATION_FAILED,
                'The desktop tab stopped loading before the navigation committed',
                { retryable: true }
              )
            );
            return;
          }
          navigationCompleted = true;
          completeWhenReady();
        };
        const onInPage = (_event, _url, isMainFrame) => {
          if (isMainFrame === false) return;
          navigationCompleted = true;
          completeWhenReady();
        };
        // Until this request has done anything past its one start, its own
        // URLs are only the one asked for and the one that start named.
        const isSupersededAbort = (failedUrl) =>
          !ownUrls.has(normalizeNavigationUrl(failedUrl)) ||
          (mainFrameStarts <= 1 && !navigationRedirected && !navigationCommitted);
        const onFailed = (_event, code, description, failedUrl, isMainFrame) => {
          if (isMainFrame === false) return;
          if (code === NET_ERR_ABORTED && supersededAbortPending && isSupersededAbort(failedUrl)) {
            supersededAbortPending = false;
            supersededAbortConsumed = true;
            return;
          }
          if (!navigationStarted) return;
          settleNavigationRequest(
            request,
            new AutomationError(
              ERROR_CODES.NAVIGATION_FAILED,
              description || 'The desktop tab failed to navigate',
              { retryable: true }
            )
          );
        };
        const onDestroyed = () => {
          settleNavigationRequest(
            request,
            new AutomationError(ERROR_CODES.TAB_NOT_FOUND, 'The desktop tab was closed')
          );
        };
        request.cleanup = () => {
          guestWebContents.off?.('did-start-navigation', onStarted);
          guestWebContents.off?.('did-stop-loading', onStopped);
          guestWebContents.off?.('did-navigate', onCommitted);
          guestWebContents.off?.('did-redirect-navigation', onRedirected);
          guestWebContents.off?.('did-navigate-in-page', onInPage);
          guestWebContents.off?.('did-fail-load', onFailed);
          guestWebContents.off?.('destroyed', onDestroyed);
        };
        request.acknowledge = (ok) => {
          if (!ok) {
            settleNavigationRequest(
              request,
              new AutomationError(
                ERROR_CODES.NAVIGATION_FAILED,
                'The browser chrome rejected controlled navigation',
                { retryable: true }
              )
            );
            return;
          }
          acknowledged = true;
          completeWhenReady();
        };
        guestWebContents.on?.('did-start-navigation', onStarted);
        guestWebContents.on?.('did-stop-loading', onStopped);
        guestWebContents.on?.('did-navigate', onCommitted);
        guestWebContents.on?.('did-redirect-navigation', onRedirected);
        guestWebContents.on?.('did-navigate-in-page', onInPage);
        guestWebContents.on?.('did-fail-load', onFailed);
        guestWebContents.on?.('destroyed', onDestroyed);
        request.timeout = setTimeout(() => {
          try {
            hostWebContents.send(IPC.AUTOMATION_STOP_LOADING, { rendererTabId });
          } catch {
            guestWebContents.stop?.();
          }
          settleNavigationRequest(
            request,
            new AutomationError(
              ERROR_CODES.NAVIGATION_FAILED,
              'Timed out waiting for desktop navigation',
              { retryable: true }
            )
          );
        }, desktopNavigationTimeoutMs);
        pendingNavigationRequests.set(requestId, request);

        try {
          hostWebContents.send(IPC.AUTOMATION_NAVIGATE, { requestId, rendererTabId, url });
        } catch (error) {
          settleNavigationRequest(
            request,
            new AutomationError(
              ERROR_CODES.NAVIGATION_FAILED,
              'The browser chrome could not receive controlled navigation',
              { retryable: true, cause: error }
            )
          );
        }
      });
    const stopNavigation = (guestWebContents, rendererTabId) => {
      try {
        hostWebContents.send(IPC.AUTOMATION_STOP_LOADING, { rendererTabId });
      } catch {
        guestWebContents.stop?.();
      }
      for (const request of [...pendingNavigationRequests.values()]) {
        if (request.guestWebContents !== guestWebContents) continue;
        settleNavigationRequest(
          request,
          new AutomationError(ERROR_CODES.USER_CANCELLED, 'Desktop navigation was cancelled', {
            retryable: true,
          })
        );
      }
    };
    // Custody of the guests that attach while a creation has not named its
    // guest, kept apart from the creation's promise: a creation can fail
    // after the chrome opened its tab, and that tab is still the Agent's.
    const creationCustodies = new Set();
    // Guests a creation named as its own; another creation never releases them.
    const createdGuests = new WeakSet();
    // The renderer tab each guest bound to (the chrome binds at dom-ready).
    const boundRendererTabs = new WeakMap();
    const releaseHeldGuest = (guest) => {
      if (createdGuests.has(guest)) return;
      const stillClaimed = [...creationCustodies].some((other) => other.attachedGuests.has(guest));
      if (!stillClaimed) setPageCustodyUndecided(guest, false);
    };
    // Names the created guest (or none): it stays undecided until the Agent
    // claims it (setAgentPageCustody); every other guest still held is
    // released unless another creation may still own it.
    const decideCreationCustody = (custody, createdGuest) => {
      if (custody.decided) return;
      custody.decided = true;
      clearTimeout(custody.graceTimer);
      creationCustodies.delete(custody);
      if (createdGuest) createdGuests.add(createdGuest);
      const held = [...custody.attachedGuests];
      custody.attachedGuests.clear();
      for (const guest of held) releaseHeldGuest(guest);
    };
    // Once both the creation's renderer tab and a held guest's binding are
    // known, the guest is decided by elimination: the created one is kept,
    // any other is released at its own bind, without waiting for the Agent
    // page's first navigation to commit.
    const settleHeldGuest = (custody, guest) => {
      if (custody.decided || !custody.rendererTabId || !custody.attachedGuests.has(guest)) return;
      const rendererTabId = boundRendererTabs.get(guest);
      if (rendererTabId === undefined) return;
      if (rendererTabId === custody.rendererTabId) {
        decideCreationCustody(custody, guest);
        return;
      }
      custody.attachedGuests.delete(guest);
      releaseHeldGuest(guest);
      releaseSpentFailedCreation(custody);
    };
    // A failed creation that has stopped collecting and holds no guest any
    // more has nothing left to decide.
    const releaseSpentFailedCreation = (custody) => {
      if (custody.failed && !custody.collecting && custody.attachedGuests.size === 0) {
        decideCreationCustody(custody, null);
      }
    };
    const learnCreatedRendererTab = (custody, rendererTabId) => {
      custody.rendererTabId = rendererTabId;
      for (const guest of [...custody.attachedGuests]) settleHeldGuest(custody, guest);
    };
    // A creation that failed before naming its guest may still have opened a
    // tab, and that tab's guest may not have attached yet (the chrome can
    // answer, or the creation time out, before did-attach-webview). For a
    // short grace it keeps collecting guests like a pending creation; each
    // one is decided at its own bind once the chrome's answer names the tab
    // (the named one stays held, any other is released). When the grace ends
    // it stops collecting: with no answer from the chrome every held guest is
    // released, otherwise the guests still held wait for their own bind.
    // The created tab itself stays undecided for its whole life: the Agent
    // never got a tab id to claim it with, so it never pays from a cap or
    // auto-approves a Swarm/Radicle action until it is closed.
    const holdFailedCreation = (custody) => {
      custody.failed = true;
      custody.collecting = true;
      custody.graceTimer = setTimeout(() => {
        custody.collecting = false;
        if (!custody.rendererTabId) decideCreationCustody(custody, null);
        else releaseSpentFailedCreation(custody);
      }, desktopTabControlTimeoutMs);
    };
    const settleTabControlRequest = (request, result, error = null) => {
      if (!pendingTabControlRequests.delete(request.requestId)) return;
      clearTimeout(request.timeout);
      request.cleanup();
      if (request.custody && !request.custody.decided) {
        if (!error || request.custody.noTab) decideCreationCustody(request.custody, null);
        else holdFailedCreation(request.custody);
      }
      if (error) request.reject(error);
      else request.resolve(result);
    };
    const tabControlError = (message) =>
      new AutomationError(ERROR_CODES.CAPABILITY_UNAVAILABLE, message, {
        retryable: true,
      });
    const requestTabControl = (channel, type, payload = {}) =>
      new Promise((resolve, reject) => {
        const requestId = navigationRequestIdFactory();
        const request = {
          requestId,
          type,
          rendererTabId: null,
          // A created tab's first navigation starts when its guest attaches,
          // before main can tell which guest it is. See onAttached.
          custody:
            type === 'creation'
              ? { requestId, rendererTabId: null, attachedGuests: new Set(), decided: false }
              : null,
          resolve,
          reject,
          cleanup: () => {},
          timeout: setTimeout(
            () => {
              settleTabControlRequest(
                request,
                null,
                tabControlError(`Timed out waiting for desktop tab ${type}`)
              );
            },
            type === 'creation' ? desktopNavigationTimeoutMs : desktopTabControlTimeoutMs
          ),
        };
        pendingTabControlRequests.set(requestId, request);
        if (request.custody) creationCustodies.add(request.custody);
        try {
          hostWebContents.send(channel, { requestId, ...payload });
        } catch (error) {
          if (request.custody) request.custody.noTab = true;
          settleTabControlRequest(
            request,
            null,
            new AutomationError(
              ERROR_CODES.CAPABILITY_UNAVAILABLE,
              `The browser chrome could not receive desktop tab ${type}`,
              { retryable: true, cause: error }
            )
          );
        }
      });
    desktopControlsByHost.set(hostWebContents, {
      createPage: (url) => requestTabControl(IPC.AUTOMATION_CREATE_TAB, 'creation', { url }),
    });
    const completeCreatedTabWhenBound = (request) => {
      if (!request.rendererTabId) return;
      const createdTabId = bindingsByRendererTab.get(request.rendererTabId);
      const binding = createdTabId && desktopBindingsByAutomationTab.get(createdTabId);
      if (!binding) return;
      if (request.custody) decideCreationCustody(request.custody, binding.guestWebContents);
      const committedUrl = () => {
        try {
          return binding.guestWebContents.getURL?.() || '';
        } catch {
          return '';
        }
      };
      const isCommittedTarget = (url) => Boolean(url && url !== 'about:blank');
      if (isCommittedTarget(committedUrl())) {
        settleTabControlRequest(request, createdTabId);
        return;
      }
      if (request.waitingForCreatedNavigation) return;
      request.waitingForCreatedNavigation = true;
      const onCommitted = (_event, url) => {
        if (!isCommittedTarget(url || committedUrl())) return;
        settleTabControlRequest(request, createdTabId);
      };
      const onDestroyed = () => {
        settleTabControlRequest(
          request,
          null,
          new AutomationError(ERROR_CODES.TAB_NOT_FOUND, 'The created desktop tab was closed')
        );
      };
      request.cleanup = () => {
        binding.guestWebContents.off?.('did-navigate', onCommitted);
        binding.guestWebContents.off?.('destroyed', onDestroyed);
      };
      binding.guestWebContents.on?.('did-navigate', onCommitted);
      binding.guestWebContents.on?.('destroyed', onDestroyed);
      if (isCommittedTarget(committedUrl())) settleTabControlRequest(request, createdTabId);
    };
    const onAttached = (_event, guestWebContents) => {
      // Any guest attaching while an automation creation has not named its
      // guest may be the Agent's new tab: hold it out of user custody (no
      // x402 cap payment, no Swarm/Radicle auto-approve rule). A guest that
      // is not the created one is released when it binds to its own renderer
      // tab (its first dom-ready), not when the Agent page's navigation
      // commits. See settleHeldGuest. A failed creation keeps collecting
      // for its grace (see holdFailedCreation).
      for (const custody of creationCustodies) {
        if ((custody.failed && !custody.collecting) || !guestWebContents) continue;
        custody.attachedGuests.add(guestWebContents);
        setPageCustodyUndecided(guestWebContents, true);
      }
      guestWebContents?.once?.('destroyed', () => {
        for (const custody of [...creationCustodies]) {
          if (custody.attachedGuests.delete(guestWebContents)) releaseSpentFailedCreation(custody);
        }
      });
      const tabId = registerWebContents(guestWebContents, { kind: 'desktop' });
      if (!tabId) return;
      if (Number.isInteger(guestWebContents.id)) {
        const guestWebContentsId = guestWebContents.id;
        guestsById.set(guestWebContentsId, guestWebContents);
        guestWebContents.once?.('destroyed', () => guestsById.delete(guestWebContentsId));
      }
    };
    const onBindTab = (event, payload = {}) => {
      if (event?.sender !== hostWebContents) return;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const { rendererTabId, guestWebContentsId } = payload;
      if (!Number.isSafeInteger(rendererTabId) || rendererTabId < 1) return;
      if (!Number.isSafeInteger(guestWebContentsId) || guestWebContentsId < 1) return;
      const guestWebContents = guestsById.get(guestWebContentsId);
      if (!guestWebContents) return;
      try {
        if (guestWebContents.hostWebContents !== hostWebContents) return;
      } catch {
        return;
      }
      const registration = adapters.get(guestWebContents);
      if (!registration) return;

      const previousBinding = desktopBindingsByAutomationTab.get(registration.tabId);
      if (previousBinding) {
        previousBinding.bindingsByRendererTab.delete(previousBinding.rendererTabId);
      }
      const replacedTabId = bindingsByRendererTab.get(rendererTabId);
      if (replacedTabId && replacedTabId !== registration.tabId) {
        desktopBindingsByAutomationTab.delete(replacedTabId);
      }
      bindingsByRendererTab.set(rendererTabId, registration.tabId);
      desktopBindingsByAutomationTab.set(registration.tabId, {
        hostWebContents,
        guestWebContents,
        rendererTabId,
        bindingsByRendererTab,
        requestNavigation: (url) => requestNavigation(guestWebContents, rendererTabId, url),
        stopLoading: () => stopNavigation(guestWebContents, rendererTabId),
        createPage: (url) =>
          requestTabControl(IPC.AUTOMATION_CREATE_TAB, 'creation', { url }),
        closePage: () =>
          requestTabControl(IPC.AUTOMATION_CLOSE_TAB, 'closure', { rendererTabId }),
        focusPage: () =>
          requestTabControl(IPC.AUTOMATION_FOCUS_TAB, 'focus', { rendererTabId }),
      });
      for (const request of pendingTabControlRequests.values()) {
        if (request.type === 'creation' && request.rendererTabId === rendererTabId) {
          completeCreatedTabWhenBound(request);
        }
      }
      boundRendererTabs.set(guestWebContents, rendererTabId);
      for (const custody of [...creationCustodies]) settleHeldGuest(custody, guestWebContents);
    };
    const onNavigationResult = (event, payload = {}) => {
      if (event?.sender !== hostWebContents) return;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const request = pendingNavigationRequests.get(payload.requestId);
      if (!request || typeof payload.ok !== 'boolean') return;
      request.acknowledge(payload.ok);
    };
    const onCreateTabResult = (event, payload = {}) => {
      if (event?.sender !== hostWebContents) return;
      const tabOpened =
        payload?.ok === true &&
        Number.isSafeInteger(payload.rendererTabId) &&
        payload.rendererTabId > 0;
      const request = pendingTabControlRequests.get(payload?.requestId);
      if (!request) {
        // A late answer for a creation that already failed: its custody may
        // still be waiting to learn which guest the chrome opened.
        const custody = [...creationCustodies].find(
          (held) => held.requestId === payload?.requestId
        );
        if (!custody || typeof payload.ok !== 'boolean') return;
        if (!tabOpened) decideCreationCustody(custody, null);
        else learnCreatedRendererTab(custody, payload.rendererTabId);
        return;
      }
      if (request.type !== 'creation' || typeof payload.ok !== 'boolean') return;
      if (!tabOpened) {
        request.custody.noTab = true;
        settleTabControlRequest(
          request,
          null,
          tabControlError('The browser chrome rejected desktop tab creation')
        );
        return;
      }
      request.rendererTabId = payload.rendererTabId;
      learnCreatedRendererTab(request.custody, payload.rendererTabId);
      completeCreatedTabWhenBound(request);
    };
    const handleBooleanTabResult = (event, payload, type, failureMessage) => {
      if (event?.sender !== hostWebContents) return;
      const request = pendingTabControlRequests.get(payload?.requestId);
      if (!request || request.type !== type || typeof payload.ok !== 'boolean') return;
      if (!payload.ok) {
        settleTabControlRequest(request, null, tabControlError(failureMessage));
        return;
      }
      settleTabControlRequest(request, true);
    };
    const onCloseTabResult = (event, payload = {}) =>
      handleBooleanTabResult(
        event,
        payload,
        'closure',
        'The browser chrome rejected desktop tab closure'
      );
    const onFocusTabResult = (event, payload = {}) =>
      handleBooleanTabResult(
        event,
        payload,
        'focus',
        'The browser chrome rejected desktop tab focus'
      );
    hostWebContents.on('did-attach-webview', onAttached);
    ipcMain?.on?.(IPC.AUTOMATION_BIND_TAB, onBindTab);
    ipcMain?.on?.(IPC.AUTOMATION_NAVIGATE_RESULT, onNavigationResult);
    ipcMain?.on?.(IPC.AUTOMATION_CREATE_TAB_RESULT, onCreateTabResult);
    ipcMain?.on?.(IPC.AUTOMATION_CLOSE_TAB_RESULT, onCloseTabResult);
    ipcMain?.on?.(IPC.AUTOMATION_FOCUS_TAB_RESULT, onFocusTabResult);
    return () => {
      hostWebContents.off?.('did-attach-webview', onAttached);
      ipcMain?.off?.(IPC.AUTOMATION_BIND_TAB, onBindTab);
      ipcMain?.off?.(IPC.AUTOMATION_NAVIGATE_RESULT, onNavigationResult);
      ipcMain?.off?.(IPC.AUTOMATION_CREATE_TAB_RESULT, onCreateTabResult);
      ipcMain?.off?.(IPC.AUTOMATION_CLOSE_TAB_RESULT, onCloseTabResult);
      ipcMain?.off?.(IPC.AUTOMATION_FOCUS_TAB_RESULT, onFocusTabResult);
      for (const request of [...pendingNavigationRequests.values()]) {
        settleNavigationRequest(
          request,
          new AutomationError(ERROR_CODES.TAB_NOT_FOUND, 'The browser window was closed')
        );
      }
      for (const automationTabId of bindingsByRendererTab.values()) {
        desktopBindingsByAutomationTab.delete(automationTabId);
      }
      for (const request of [...pendingTabControlRequests.values()]) {
        if (request.custody) request.custody.noTab = true;
        settleTabControlRequest(
          request,
          null,
          new AutomationError(ERROR_CODES.TAB_NOT_FOUND, 'The browser window was closed')
        );
      }
      for (const custody of [...creationCustodies]) decideCreationCustody(custody, null);
      desktopBindingsByHost.delete(hostWebContents);
      desktopControlsByHost.delete(hostWebContents);
    };
  }

  function automationTabIdForRenderer(hostWebContents, rendererTabId) {
    return desktopBindingsByHost.get(hostWebContents)?.get(rendererTabId) || null;
  }

  // The automation tab bound to a desktop guest, by its webContents id: how
  // main finds the agent's tab for a page request it attested (freedom-core
  // design 0011, "Agent custody"), with no word from the chrome.
  function automationTabIdForGuest(guestWebContentsId) {
    if (!Number.isSafeInteger(guestWebContentsId)) return null;
    for (const [tabId, binding] of desktopBindingsByAutomationTab) {
      try {
        if (binding.guestWebContents?.id === guestWebContentsId && !binding.guestWebContents.isDestroyed?.()) {
          return tabId;
        }
      } catch {
        // A guest torn down mid-read has no tab.
      }
    }
    return null;
  }

  function desktopBindingForAutomationTab(tabId) {
    const binding = desktopBindingsByAutomationTab.get(tabId);
    if (!binding) return null;
    return { hostWebContents: binding.hostWebContents, rendererTabId: binding.rendererTabId };
  }

  async function createDesktopPage(url, { openerTabId } = {}) {
    const binding = desktopBindingsByAutomationTab.get(openerTabId);
    if (!binding) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'A bound desktop opener tab is required to create a visible tab'
      );
    }
    const createdTabId = await binding.createPage(url);
    if (!desktopBindingsByAutomationTab.has(createdTabId)) {
      throw new AutomationError(ERROR_CODES.TAB_NOT_FOUND, 'The created desktop tab was closed');
    }
    desktopLifecycleCreatedTabs.add(createdTabId);
    return createdTabId;
  }

  async function createDesktopPageForHost(hostWebContents, url) {
    const controls = desktopControlsByHost.get(hostWebContents);
    if (!controls) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'The browser window is not ready to create a visible task tab'
      );
    }
    const createdTabId = await controls.createPage(url);
    if (!desktopBindingsByAutomationTab.has(createdTabId)) {
      throw new AutomationError(ERROR_CODES.TAB_NOT_FOUND, 'The created desktop tab was closed');
    }
    desktopLifecycleCreatedTabs.add(createdTabId);
    return createdTabId;
  }

  async function closeDesktopPage(tabId) {
    if (!desktopLifecycleCreatedTabs.has(tabId)) return false;
    const binding = desktopBindingsByAutomationTab.get(tabId);
    if (!binding) {
      desktopLifecycleCreatedTabs.delete(tabId);
      return false;
    }
    const closed = await binding.closePage();
    if (closed) desktopLifecycleCreatedTabs.delete(tabId);
    return closed;
  }

  async function focusDesktopPage(tabId) {
    const binding = desktopBindingsByAutomationTab.get(tabId);
    return binding ? binding.focusPage() : false;
  }

  return {
    controller,
    registerWebContents,
    attachToHostWebContents,
    automationTabIdForRenderer,
    automationTabIdForGuest,
    desktopBindingForAutomationTab,
    createDesktopPage,
    createDesktopPageForHost,
    closeDesktopPage,
    focusDesktopPage,
    subscribeTabLifecycle,
  };
}

const defaultRuntime = createAutomationRuntime();

module.exports = {
  createAutomationRuntime,
  automationController: defaultRuntime.controller,
  registerAutomationWebContents: defaultRuntime.registerWebContents,
  attachAutomationToHostWebContents: defaultRuntime.attachToHostWebContents,
  automationTabIdForRenderer: defaultRuntime.automationTabIdForRenderer,
  automationTabIdForGuest: defaultRuntime.automationTabIdForGuest,
  desktopBindingForAutomationTab: defaultRuntime.desktopBindingForAutomationTab,
  createDesktopAutomationPage: defaultRuntime.createDesktopPage,
  createDesktopAutomationPageForHost: defaultRuntime.createDesktopPageForHost,
  closeDesktopAutomationPage: defaultRuntime.closeDesktopPage,
  focusDesktopAutomationPage: defaultRuntime.focusDesktopPage,
  subscribeAutomationTabLifecycle: defaultRuntime.subscribeTabLifecycle,
};
