import { isTrustedAppUrl } from '../shared/channels.js';

export function buildDesktopCsp(appOrigin) {
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${appOrigin}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    `connect-src 'self' ${appOrigin} ws://127.0.0.1:* ws://localhost:* wss://* https://fonts.googleapis.com https://fonts.gstatic.com`,
    "worker-src 'self' blob:",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'"
  ].join('; ');
}

export function buildWindowPreferences(preloadPath) {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    spellcheck: true
  };
}

/**
 * Manages the primary Friday BrowserWindow, navigation/window-open lockdown,
 * Content Security Policy enforcement, and close-to-tray behavior.
 */
export class WindowManager {
  constructor({
    BrowserWindowClass,
    preloadPath,
    iconPath = null,
    getTrustedOrigins,
    getSettings,
    isQuitting = () => false,
    onVisibilityChange = () => {},
    onRendererCrash = () => {}
  }) {
    this.BrowserWindowClass = BrowserWindowClass;
    this.preloadPath = preloadPath;
    this.iconPath = iconPath;
    this.getTrustedOrigins = getTrustedOrigins;
    this.getSettings = getSettings;
    this.isQuitting = isQuitting;
    this.onVisibilityChange = onVisibilityChange;
    this.onRendererCrash = onRendererCrash;
    this.window = null;
  }

  createWindow({ startUrl }) {
    const settings = this.getSettings();
    const startMinimized = Boolean(settings.startMinimized);

    const win = new this.BrowserWindowClass({
      width: 1280,
      height: 820,
      minWidth: 1024,
      minHeight: 680,
      show: !startMinimized,
      title: 'F.R.I.D.A.Y.',
      backgroundColor: '#070a12',
      autoHideMenuBar: true,
      ...(this.iconPath ? { icon: this.iconPath } : {}),
      webPreferences: buildWindowPreferences(this.preloadPath)
    });

    this.window = win;

    // Enforce strict navigation allowlist and block all popups/new windows
    if (win.webContents) {
      win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));

      win.webContents.on?.('will-navigate', (event, targetUrl) => {
        if (!isTrustedAppUrl(targetUrl, this.getTrustedOrigins())) {
          event.preventDefault();
        }
      });

      win.webContents.on?.('will-attach-webview', (event) => {
        event.preventDefault();
      });

      win.webContents.on?.('render-process-gone', (_event, details) => {
        this.onRendererCrash(details);
      });
    }

    win.on?.('show', () => this.onVisibilityChange(true));
    win.on?.('hide', () => this.onVisibilityChange(false));
    win.on?.('minimize', () => {
      // Standard taskbar minimize leaves window minimized; close-to-tray hides on close
      this.onVisibilityChange(false);
    });
    win.on?.('restore', () => this.onVisibilityChange(true));

    win.on?.('close', (event) => {
      const currentSettings = this.getSettings();
      if (!this.isQuitting() && currentSettings.closeToTray) {
        event.preventDefault();
        win.hide();
        this.onVisibilityChange(false);
      }
    });

    win.on?.('closed', () => {
      if (this.window === win) {
        this.window = null;
      }
    });

    if (startUrl && typeof win.loadURL === 'function') {
      win.loadURL(startUrl);
    }

    return win;
  }

  showAndFocus() {
    if (!this.window) return false;
    if (typeof this.window.isMinimized === 'function' && this.window.isMinimized()) {
      this.window.restore();
    }
    if (typeof this.window.show === 'function') this.window.show();
    if (typeof this.window.focus === 'function') this.window.focus();
    this.onVisibilityChange(true);
    return true;
  }

  hide() {
    if (!this.window) return false;
    if (typeof this.window.hide === 'function') this.window.hide();
    this.onVisibilityChange(false);
    return true;
  }

  minimize() {
    if (!this.window) return false;
    if (typeof this.window.minimize === 'function') this.window.minimize();
    return true;
  }

  isVisible() {
    if (!this.window || typeof this.window.isVisible !== 'function') return false;
    return Boolean(this.window.isVisible());
  }

  sendToRenderer(channel, payload) {
    if (!this.window || this.window.isDestroyed?.()) return false;
    this.window.webContents?.send?.(channel, payload);
    return true;
  }

  destroy() {
    if (this.window && !this.window.isDestroyed?.()) {
      this.window.destroy?.();
    }
    this.window = null;
  }
}
