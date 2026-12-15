import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import {
  DESKTOP_CHANNELS,
  isTrustedAppUrl,
  validateDesktopSettingsUpdate,
  validateVoiceStateSync,
  validateWindowControlAction
} from '../src/shared/channels.js';
import { DesktopSettingsStore } from '../src/main/desktopSettingsStore.js';
import { startLocalDesktopServer } from '../src/main/localServer.js';
import {
  WindowManager,
  buildDesktopCsp,
  buildWindowPreferences
} from '../src/main/windowManager.js';
import { TrayManager, computeTrayPresentation } from '../src/main/trayManager.js';
import {
  ShortcutManager,
  parseAcceleratorToVkCodes
} from '../src/main/shortcutManager.js';
import { configureMediaPermissions } from '../src/main/audioDeviceManager.js';
import { registerIpcHandlers } from '../src/main/ipcHandlers.js';
import { LifecycleManager } from '../src/main/lifecycleManager.js';

function makeFakeBrowserWindowClass() {
  return class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.listeners = {};
      this.visible = Boolean(opts.show);
      this.minimized = false;
      this.destroyed = false;
      this.loadedUrl = null;
      this.windowOpenHandler = null;
      this.webContentsListeners = {};
      this.sentMessages = [];
      this.webContents = {
        setWindowOpenHandler: (fn) => { this.windowOpenHandler = fn; },
        on: (ev, fn) => { (this.webContentsListeners[ev] ||= []).push(fn); },
        send: (ch, payload) => { this.sentMessages.push({ ch, payload }); }
      };
    }
    on(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    emit(ev, ...args) { (this.listeners[ev] || []).forEach((fn) => fn(...args)); }
    emitWebContents(ev, ...args) { (this.webContentsListeners[ev] || []).forEach((fn) => fn(...args)); }
    loadURL(url) { this.loadedUrl = url; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    minimize() { this.minimized = true; }
    restore() { this.minimized = false; }
    isMinimized() { return this.minimized; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  };
}

describe('Phase 4.5 Electron Desktop Host, Tray, Global PTT, Audio Permissions & Security', () => {
  it('enforces Electron security settings, navigation lockdown, close-to-tray, and single-instance focus', () => {
    const FakeWindow = makeFakeBrowserWindowClass();
    let quitting = false;
    let visHistory = [];
    let crashCount = 0;

    const prefs = buildWindowPreferences('/app/preload.cjs');
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.webSecurity, true);
    assert.equal(prefs.webviewTag, false);

    const csp = buildDesktopCsp('http://127.0.0.1:4555');
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /'wasm-unsafe-eval'/);

    const wm = new WindowManager({
      BrowserWindowClass: FakeWindow,
      preloadPath: '/app/preload.cjs',
      getTrustedOrigins: () => ['http://127.0.0.1:4555'],
      getSettings: () => ({ closeToTray: true, startMinimized: false }),
      isQuitting: () => quitting,
      onVisibilityChange: (v) => visHistory.push(v),
      onRendererCrash: () => { crashCount += 1; }
    });

    const win = wm.createWindow({ startUrl: 'http://127.0.0.1:4555/friday' });
    assert.equal(win.loadedUrl, 'http://127.0.0.1:4555/friday');
    assert.equal(win.opts.minWidth, 1024);
    assert.equal(win.opts.minHeight, 680);

    // Block external navigation and popups
    assert.deepEqual(win.windowOpenHandler({ url: 'https://evil.example' }), { action: 'deny' });

    let externalPrevented = false;
    win.emitWebContents('will-navigate', { preventDefault: () => { externalPrevented = true; } }, 'https://evil.example');
    assert.equal(externalPrevented, true);

    let internalPrevented = false;
    win.emitWebContents('will-navigate', { preventDefault: () => { internalPrevented = true; } }, 'http://127.0.0.1:4555/login');
    assert.equal(internalPrevented, false);

    let webviewPrevented = false;
    win.emitWebContents('will-attach-webview', { preventDefault: () => { webviewPrevented = true; } });
    assert.equal(webviewPrevented, true);

    // Close-to-tray hides window instead of quitting
    let closePrevented = false;
    win.emit('close', { preventDefault: () => { closePrevented = true; } });
    assert.equal(closePrevented, true);
    assert.equal(win.isVisible(), false);

    // Restore from tray / single-instance
    wm.showAndFocus();
    assert.equal(win.isVisible(), true);

    win.emitWebContents('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(crashCount, 1);

    // Single-instance rejection quits secondary launch; primary focuses on second-instance
    const appListeners = {};
    let quitCalls = 0;
    const secondaryLifecycle = new LifecycleManager({
      appApi: {
        requestSingleInstanceLock: () => false,
        quit: () => { quitCalls += 1; }
      },
      windowManager: wm
    });
    assert.equal(secondaryLifecycle.acquireSingleInstanceLock(), false);
    assert.equal(quitCalls, 1);

    const primaryLifecycle = new LifecycleManager({
      appApi: {
        requestSingleInstanceLock: () => true,
        on: (ev, fn) => { appListeners[ev] = fn; },
        quit: () => {}
      },
      windowManager: wm
    });
    assert.equal(primaryLifecycle.acquireSingleInstanceLock(), true);
    wm.hide();
    assert.equal(wm.isVisible(), false);
    appListeners['second-instance']();
    assert.equal(wm.isVisible(), true);
    assert.ok(visHistory.includes(false) && visHistory.includes(true));
  });

  it('manages Windows System Tray states cleanly without misleading mic status or wake-word items', () => {
    const actions = [];
    let lastMenuTemplate = null;
    let trayInstance = null;

    class FakeTray {
      constructor(icon) {
        this.icon = icon;
        this.tooltip = '';
        this.listeners = {};
        trayInstance = this;
      }
      on(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
      setImage(img) { this.icon = img; }
      setToolTip(t) { this.tooltip = t; }
      setContextMenu(m) { this.menu = m; }
      destroy() { this.destroyed = true; }
    }

    const FakeMenu = {
      buildFromTemplate: (tpl) => {
        lastMenuTemplate = tpl;
        return tpl;
      }
    };

    const trayMgr = new TrayManager({
      TrayClass: FakeTray,
      MenuClass: FakeMenu,
      iconsDir: '/icons',
      onShow: () => actions.push('show'),
      onHide: () => actions.push('hide'),
      onStartVoice: () => actions.push('start-voice'),
      onStopVoice: () => actions.push('stop-voice'),
      onTogglePttMode: () => actions.push('toggle-ptt'),
      onQuit: () => actions.push('quit')
    });

    trayMgr.init();
    assert.match(lastMenuTemplate[0].label, /App Running/i);
    assert.equal(lastMenuTemplate.some((m) => /wake/i.test(m.label || '')), false);

    // Voice connected but mic not capturing must NOT claim mic is listening
    const activePres = computeTrayPresentation({ isConnected: true, isCapturingAudio: false, voiceState: 'THINKING' });
    assert.equal(activePres.iconKey, 'active');
    assert.match(activePres.statusLabel, /Voice Session: Active/);
    assert.doesNotMatch(activePres.statusLabel, /Microphone: Capturing/);

    trayMgr.updateState({ isConnected: true, isCapturingAudio: true, voiceState: 'LISTENING' });
    assert.match(trayInstance.tooltip, /Microphone Capturing/);
    assert.equal(lastMenuTemplate.find((m) => m.label === 'Stop Voice Session') !== undefined, true);

    lastMenuTemplate.find((m) => m.label === 'Stop Voice Session').click();
    lastMenuTemplate.find((m) => /PTT Mode:/.test(m.label || '')).click();
    lastMenuTemplate.find((m) => m.label === 'Open / Show Friday').click();
    lastMenuTemplate.find((m) => m.label === 'Hide Friday').click();
    lastMenuTemplate.find((m) => m.label === 'Quit Friday').click();
    assert.deepEqual(actions, ['stop-voice', 'toggle-ptt', 'show', 'hide', 'quit']);

    trayMgr.destroy();
    assert.equal(trayInstance.destroyed, true);
  });

  it('handles Global PTT shortcut registration, conflicts, hold/release, repeat-debounce, toggle, and cleanup', async () => {
    const vks = parseAcceleratorToVkCodes('CommandOrControl+Shift+Space');
    assert.deepEqual(vks, [0x11, 0x10, 0x20]);

    const registeredHandlers = new Map();
    let unregisteredAll = false;
    const events = [];
    const statuses = [];
    let keysDown = true;

    const fakeGlobalShortcut = {
      register: (acc, fn) => {
        if (acc === 'CommandOrControl+Shift+X') return false; // simulated OS conflict
        registeredHandlers.set(acc, fn);
        return true;
      },
      unregister: (acc) => { registeredHandlers.delete(acc); },
      unregisterAll: () => { unregisteredAll = true; registeredHandlers.clear(); }
    };

    const mgr = new ShortcutManager({
      globalShortcutApi: fakeGlobalShortcut,
      keyStateProbe: {
        areKeysDown: async () => keysDown,
        destroy: () => {}
      },
      pollIntervalMs: 10,
      repeatDebounceMs: 20,
      onPttEvent: (e) => events.push(e),
      onStatusChange: (s) => statuses.push(s)
    });

    // Conflict handling
    const conflictStatus = mgr.register('CommandOrControl+Shift+X', 'hold');
    assert.equal(conflictStatus.registered, false);
    assert.match(conflictStatus.error, /already in use/);

    // Valid hold-to-talk registration
    const okStatus = mgr.register('CommandOrControl+Shift+Space', 'hold');
    assert.equal(okStatus.registered, true);
    const trigger = registeredHandlers.get('CommandOrControl+Shift+Space');

    // Repeated key-down while held must NOT emit duplicate starts
    keysDown = true;
    trigger();
    trigger();
    trigger();
    assert.equal(events.filter((e) => e.action === 'start').length, 1);

    // Simulate key release -> emits stop
    keysDown = false;
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(events.filter((e) => e.action === 'stop').length, 1);

    // Toggle mode
    mgr.setPttMode('toggle');
    await new Promise((r) => setTimeout(r, 25));
    trigger();
    assert.equal(events.filter((e) => e.action === 'toggle').length, 1);

    mgr.destroy();
    assert.equal(unregisteredAll, true);
    assert.equal(registeredHandlers.size, 0);
  });

  it('enforces IPC channel allowlist, payload validation, sender origin checks, preload isolation, and quit cleanup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-desktop-test-'));
    try {
      const settingsStore = new DesktopSettingsStore({
        filePath: path.join(tmpDir, 'desktop-settings.json')
      });
      assert.equal(settingsStore.getAll().closeToTray, true);

      // Validate strict schemas
      assert.throws(() => validateDesktopSettingsUpdate({ unknownKey: 1 }));
      assert.throws(() => validateDesktopSettingsUpdate({ globalPttShortcut: 'Space' }));
      assert.throws(() => validateWindowControlAction('eval_js'));
      assert.equal(validateVoiceStateSync({ voiceState: 'INVALID', isCapturingAudio: 1 }).voiceState, 'IDLE');
      assert.equal(isTrustedAppUrl('https://evil.example', ['http://127.0.0.1:5173']), false);

      // Preload file must not expose raw ipcRenderer, fs, or child_process
      const preloadCode = fs.readFileSync(path.resolve(import.meta.dirname, '../src/preload/preload.cjs'), 'utf8');
      assert.match(preloadCode, /contextBridge\.exposeInMainWorld\('fridayDesktop'/);
      assert.doesNotMatch(preloadCode, /nodeIntegration|child_process|require\(['"]fs['"]\)/);

      const handlers = new Map();
      const listeners = new Map();
      const fakeIpcMain = {
        handle: (ch, fn) => handlers.set(ch, fn),
        removeHandler: (ch) => handlers.delete(ch),
        on: (ch, fn) => listeners.set(ch, fn),
        removeAllListeners: (ch) => listeners.delete(ch)
      };

      const FakeWindow = makeFakeBrowserWindowClass();
      const wm = new WindowManager({
        BrowserWindowClass: FakeWindow,
        preloadPath: '/app/preload.cjs',
        getTrustedOrigins: () => ['http://127.0.0.1:5173'],
        getSettings: () => settingsStore.getAll()
      });
      const win = wm.createWindow({ startUrl: 'http://127.0.0.1:5173/friday' });

      let trayState = null;
      let shortcutRegistered = null;
      const lifecycle = new LifecycleManager({
        appApi: { quit: () => {} },
        windowManager: wm,
        trayManager: { destroy: () => { trayState = 'destroyed'; } },
        shortcutManager: { destroy: () => { shortcutRegistered = 'destroyed'; } },
        cleanupTimeoutMs: 100
      });

      registerIpcHandlers({
        ipcMainApi: fakeIpcMain,
        getTrustedOrigins: () => ['http://127.0.0.1:5173'],
        settingsStore,
        windowManager: wm,
        trayManager: { updateState: (s) => { trayState = s; } },
        shortcutManager: {
          getStatus: () => ({ registered: true, accelerator: settingsStore.getAll().globalPttShortcut, error: null }),
          register: (acc) => { shortcutRegistered = acc; },
          setPttMode: () => {}
        },
        lifecycleManager: lifecycle
      });

      // Untrusted sender rejected
      await assert.rejects(
        () => handlers.get(DESKTOP_CHANNELS.GET_INFO)({ senderFrame: { url: 'https://attacker.site' } }),
        /Untrusted IPC sender/
      );

      // Trusted sender updates settings & persists safely
      const updated = await handlers.get(DESKTOP_CHANNELS.UPDATE_SETTINGS)(
        { senderFrame: { url: 'http://127.0.0.1:5173/friday' } },
        { globalPttShortcut: 'CommandOrControl+Alt+M', closeToTray: false }
      );
      assert.equal(updated.settings.globalPttShortcut, 'CommandOrControl+Alt+M');
      assert.equal(shortcutRegistered, 'CommandOrControl+Alt+M');

      // Voice state sync updates tray
      listeners.get(DESKTOP_CHANNELS.VOICE_STATE_SYNC)(
        { senderFrame: { url: 'http://127.0.0.1:5173/friday' } },
        { voiceState: 'LISTENING', isConnected: true, isCapturingAudio: true }
      );
      assert.equal(trayState.isCapturingAudio, true);

      // Media permissions allowed ONLY for trusted origin
      let permCheckHandler;
      let permRequestHandler;
      configureMediaPermissions({
        sessionApi: {
          setPermissionCheckHandler: (fn) => { permCheckHandler = fn; },
          setPermissionRequestHandler: (fn) => { permRequestHandler = fn; }
        },
        getTrustedOrigins: () => ['http://127.0.0.1:5173']
      });
      assert.equal(permCheckHandler(null, 'media', 'http://127.0.0.1:5173'), true);
      assert.equal(permCheckHandler(null, 'media', 'https://evil.example'), false);
      assert.equal(permCheckHandler(null, 'geolocation', 'http://127.0.0.1:5173'), false);

      let reqAllowed = null;
      permRequestHandler({ getURL: () => 'http://127.0.0.1:5173/friday' }, 'media', (v) => { reqAllowed = v; });
      assert.equal(reqAllowed, true);

      // Shutdown sends APP_BEFORE_QUIT and completes cleanly on ack
      const shutdownPromise = lifecycle.shutdown();
      assert.equal(win.sentMessages.some((m) => m.ch === DESKTOP_CHANNELS.APP_BEFORE_QUIT), true);
      listeners.get(DESKTOP_CHANNELS.CLEANUP_ACK)({ senderFrame: { url: 'http://127.0.0.1:5173/friday' } });
      await shutdownPromise;
      assert.equal(lifecycle.cleanupComplete, true);
      assert.equal(shortcutRegistered, 'destroyed');
      assert.equal(trayState, 'destroyed');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves packaged frontend + VAD assets from loopback localServer, blocks traversal, and proxies /v1 API', async () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-dist-'));
    fs.mkdirSync(path.join(tmpDist, 'vad'), { recursive: true });
    fs.writeFileSync(path.join(tmpDist, 'index.html'), '<html><body>Friday App</body></html>');
    fs.writeFileSync(path.join(tmpDist, 'vad', 'silero_vad_v5.onnx'), 'ONNX_BYTES');

    const mockApi = http.createServer((req, res) => {
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockApi.listen(0, '127.0.0.1', r));
    const apiPort = mockApi.address().port;

    const desktopServer = await startLocalDesktopServer({
      distDir: tmpDist,
      apiTargetUrl: `http://127.0.0.1:${apiPort}`
    });

    try {
      const htmlRes = await fetch(`${desktopServer.origin}/friday`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /Friday App/);

      const vadRes = await fetch(`${desktopServer.origin}/vad/silero_vad_v5.onnx`);
      assert.equal(vadRes.status, 200);
      assert.equal(await vadRes.text(), 'ONNX_BYTES');

      const apiRes = await fetch(`${desktopServer.origin}/v1/health`);
      assert.equal(apiRes.status, 200);
      assert.deepEqual(await apiRes.json(), { ok: true });

      const travRes = await fetch(`${desktopServer.origin}/..%2F..%2Fetc%2Fpasswd`);
      assert.equal(travRes.status, 403);
    } finally {
      await desktopServer.close();
      await new Promise((r) => mockApi.close(r));
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });
});
