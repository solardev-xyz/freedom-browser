/**
 * A stand-in for the app's phone panels (src/main/wallet/remote/phone-panel.js,
 * freedom-core design 0012, "The phone panel (PHN-3)") in main-side tests that
 * fake electron: the window's panel is a webContents of its own, the one the
 * bridge relays a job to and takes the job's messages from.
 *
 * `panelFor(win)` gives each window one panel: its contents are
 * `win.panelContents` when the test made one (to assert on its `send`), else
 * a new `{ id, send, isDestroyed }`. `senderOf(event)` finds the panel by the
 * sender's id, as the real one finds the exact view main made (it also checks
 * the frame and the file, which phone-panel.test.js covers). `gone(record)`
 * drops a panel and ends its jobs, as a window closing or a renderer going
 * does (bridge.js `endPanelJobs`).
 */

const PHONE_PANEL = '../../src/main/wallet/remote/phone-panel';

function createFakePhonePanels({ firstId = 900 } = {}) {
  const byWindow = new Map();
  const sent = [];
  let nextId = firstId;

  const recordOfSender = (id) => [...byWindow.values()].find((record) => record.contentsId === id && !record.gone) ?? null;

  const panels = {
    sent,
    panelFor(win) {
      if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null;
      if (byWindow.has(win)) return byWindow.get(win);
      const contents = win.panelContents ?? {
        id: nextId++,
        sent: [],
        isDestroyed: () => false,
        send(channel, payload) {
          this.sent.push({ channel, payload });
        },
      };
      // A test that makes a new window around the same panel contents means
      // the old window is gone: its panel is no longer the sender's.
      for (const [other, stale] of byWindow) {
        if (stale.contentsId === contents.id) {
          stale.gone = true;
          byWindow.delete(other);
        }
      }
      const record = {
        windowId: Number.isInteger(win.id) ? win.id : null,
        window: win,
        contents,
        contentsId: contents.id,
        shown: null,
        gone: false,
      };
      byWindow.set(win, record);
      return record;
    },
    recordOf(win) {
      return byWindow.get(win) ?? null;
    },
    senderOf(event) {
      const record = recordOfSender(event?.sender?.id);
      return record ? { record } : { reason: 'not-the-panel' };
    },
    send(record, channel, payload) {
      if (!record || record.gone) return;
      sent.push({ windowId: record.windowId, contentsId: record.contentsId, channel, payload });
      if (!record.contents.isDestroyed?.()) record.contents.send(channel, payload);
    },
    setShown(record, jobId) {
      if (!record || record.gone) return;
      record.shown = typeof jobId === 'string' ? jobId : null;
      panels.send(record, 'phone:show', { jobId: record.shown, theme: 'system' });
    },
    gone(record) {
      if (record.gone) return Promise.resolve();
      record.gone = true;
      byWindow.delete(record.window);
      return require('../../src/main/wallet/remote/bridge').endPanelJobs(record);
    },
    /** What went to `record`'s panel on `channel`, in order. */
    of(record, channel) {
      return sent
        .filter((one) => (!record || one.contentsId === record.contentsId) && one.channel === channel)
        .map((one) => one.payload);
    },
    /** The job `record`'s panel shows now. */
    shown(record) {
      return record?.shown ?? null;
    },
  };
  return panels;
}

/** Puts a fake in the app's place; returns it. */
function installFakePhonePanels(options) {
  const panels = createFakePhonePanels(options);
  require(PHONE_PANEL).setPhonePanelsForTests(panels);
  return panels;
}

module.exports = { createFakePhonePanels, installFakePhonePanels };
