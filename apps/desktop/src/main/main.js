import path from 'path';
import { fileURLToPath } from 'url';
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  session
} from 'electron';
import { DESKTOP_CHANNELS } from '../shared/channels.js';
import { DesktopSettingsStore } from './desktopSettingsStore.js';
import { startLocalDesktopServer } from './localServer.js';
import { buildDesktopCsp, WindowManager } from './windowManager.js';
import { TrayManager } from './trayManager.js';
import { createWindowsKeyStateProbe, ShortcutManager } from './shortcutManager.js';
import { configureMediaPermissions } from './audioDeviceManager.js';
import { registerIpcHandlers } from './ipcHandlers.js';
import { LifecycleManager } from './lifecycleManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, '../..');

function resolveDistDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'web-dist');
  }
  return path.resolve(DESKTOP_ROOT, '../web/dist');
}

function resolveAssetsIconsDir() {
  return path.join(DESKTOP_ROOT, 'assets', 'icons');
}

async function bootstrap() {
  const isDev = process.env.FRIDAY_DESKTOP_DEV === '1' || (!app.isPackaged && process.env.FRIDAY_DESKTOP_PROD !== '1');
  const devUrl = process.env.FRIDAY_WEB_DEV_URL || 'http://localhost:5173';
  const apiUrl = process.env.FRIDAY_API_URL || 'http://127.0.0.1:3000';

  const settingsStore = new DesktopSettingsStore({
    filePath: path.join(app.getPath('userData'), 'desktop-settings.json')
  });

  let localServer = null;
  let startUrl = devUrl;

  if (!isDev) {
    localServer = await startLocalDesktopServer({
      distDir: resolveDistDir(),
      apiTargetUrl: apiUrl
    });
    startUrl = localServer.origin;
  }

  const appOrigin = new URL(startUrl).origin;
  const getTrustedOrigins = () => [appOrigin];
  const iconsDir = resolveAssetsIconsDir();

  let lifecycleManager = null;
  let trayManager = null;
  let shortcutManager = null;

  const windowManager = new WindowManager({
    BrowserWindowClass: BrowserWindow,
    preloadPath: path.resolve(__dirname, '../preload/preload.cjs'),
    iconPath: path.join(iconsDir, 'friday.ico'),
    getTrustedOrigins,
    getSettings: () => settingsStore.getAll(),
    isQuitting: () => Boolean(lifecycleManager?.isQuitting()),
    onVisibilityChange: (visible) => {
      trayManager?.updateState({ windowVisible: visible });
    },
    onRendererCrash: () => {
      lifecycleManager?.handleRendererCrash();
      // Re-register global shortcut safely if window reloads
    }
  });

  lifecycleManager = new LifecycleManager({
    appApi: app,
    windowManager,
    trayManager: {
      updateState: (s) => trayManager?.updateState(s),
      destroy: () => trayManager?.destroy()
    },
    shortcutManager: {
      unregister: () => shortcutManager?.unregister(),
      destroy: () => shortcutManager?.destroy()
    },
    getLocalServer: () => localServer
  });

  if (!lifecycleManager.acquireSingleInstanceLock()) {
    await localServer?.close?.();
    return;
  }

  trayManager = new TrayManager({
    TrayClass: Tray,
    MenuClass: Menu,
    nativeImageApi: nativeImage,
    iconsDir,
    onShow: () => windowManager.showAndFocus(),
    onHide: () => windowManager.hide(),
    onStartVoice: () => {
      windowManager.sendToRenderer(DESKTOP_CHANNELS.TRAY_COMMAND, { action: 'start-voice' });
    },
    onStopVoice: () => {
      windowManager.sendToRenderer(DESKTOP_CHANNELS.TRAY_COMMAND, { action: 'stop-voice' });
    },
    onTogglePttMode: () => {
      const current = settingsStore.getAll();
      const nextMode = current.pttMode === 'toggle' ? 'hold' : 'toggle';
      settingsStore.update({ pttMode: nextMode });
      shortcutManager.setPttMode(nextMode);
      trayManager.updateState({ pttMode: nextMode });
      windowManager.sendToRenderer(DESKTOP_CHANNELS.TRAY_COMMAND, { action: 'toggle-ptt', pttMode: nextMode });
    },
    onQuit: () => lifecycleManager.requestQuit()
  });

  shortcutManager = new ShortcutManager({
    globalShortcutApi: globalShortcut,
    keyStateProbe: createWindowsKeyStateProbe(),
    onPttEvent: (evt) => {
      windowManager.sendToRenderer(DESKTOP_CHANNELS.PTT_EVENT, evt);
    },
    onStatusChange: (status) => {
      windowManager.sendToRenderer(DESKTOP_CHANNELS.SHORTCUT_STATUS, status);
    }
  });

  // Enforce strict CSP headers on the trusted app origin
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.url.startsWith(appOrigin)) {
      const headers = { ...details.responseHeaders };
      headers['Content-Security-Policy'] = [buildDesktopCsp(appOrigin)];
      callback({ responseHeaders: headers });
      return;
    }
    callback({ responseHeaders: details.responseHeaders });
  });

  configureMediaPermissions({
    sessionApi: session.defaultSession,
    getTrustedOrigins
  });

  registerIpcHandlers({
    ipcMainApi: ipcMain,
    getTrustedOrigins,
    settingsStore,
    windowManager,
    trayManager,
    shortcutManager,
    lifecycleManager,
    appVersion: app.getVersion()
  });

  const initialSettings = settingsStore.getAll();
  windowManager.createWindow({ startUrl });
  trayManager.init();
  trayManager.updateState({
    pttMode: initialSettings.pttMode,
    windowVisible: !initialSettings.startMinimized
  });
  shortcutManager.register(initialSettings.globalPttShortcut, initialSettings.pttMode);

  // Send shortcut status once renderer finishes loading
  windowManager.window?.webContents?.on('did-finish-load', () => {
    windowManager.sendToRenderer(DESKTOP_CHANNELS.SHORTCUT_STATUS, shortcutManager.getStatus());
  });

  // Keep desktop process alive in system tray when window is hidden/closed
  app.on('window-all-closed', (event) => {
    if (!lifecycleManager.isQuitting()) {
      event.preventDefault();
    }
  });

  app.on('before-quit', (event) => {
    if (!lifecycleManager.cleanupComplete) {
      event.preventDefault();
      lifecycleManager.shutdown().finally(() => {
        app.exit(0);
      });
    }
  });
}

app.whenReady().then(bootstrap).catch((err) => {
  console.error('Failed to start F.R.I.D.A.Y. desktop host:', err);
  app.exit(1);
});
