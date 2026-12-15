import path from 'path';

export function computeTrayPresentation(state) {
  if (state.isCapturingAudio) {
    return {
      iconKey: 'mic',
      statusLabel: 'Microphone: Capturing',
      tooltip: 'F.R.I.D.A.Y. — Microphone Capturing'
    };
  }
  if (state.isConnected || state.isContinuousModeActive) {
    return {
      iconKey: 'active',
      statusLabel: `Voice Session: Active (${state.voiceState || 'IDLE'})`,
      tooltip: `F.R.I.D.A.Y. — Voice Session Active (${state.voiceState || 'IDLE'})`
    };
  }
  return {
    iconKey: 'idle',
    statusLabel: 'Status: App Running (Voice Idle)',
    tooltip: 'F.R.I.D.A.Y. — Running'
  };
}

/**
 * Manages the native Windows System Tray icon, status indicators, and context menu.
 * Explicitly distinguishes App Running, Voice Session Active, and Microphone Capturing.
 * Never claims the microphone is listening when it is not, and never shows wake-word monitoring.
 */
export class TrayManager {
  constructor({
    TrayClass,
    MenuClass,
    nativeImageApi = null,
    iconsDir,
    onShow = () => {},
    onHide = () => {},
    onStartVoice = () => {},
    onStopVoice = () => {},
    onTogglePttMode = () => {},
    onQuit = () => {}
  }) {
    this.TrayClass = TrayClass;
    this.MenuClass = MenuClass;
    this.nativeImageApi = nativeImageApi;
    this.iconsDir = iconsDir;
    this.onShow = onShow;
    this.onHide = onHide;
    this.onStartVoice = onStartVoice;
    this.onStopVoice = onStopVoice;
    this.onTogglePttMode = onTogglePttMode;
    this.onQuit = onQuit;

    this.tray = null;
    this.icons = {};
    this.state = {
      voiceState: 'IDLE',
      isConnected: false,
      isCapturingAudio: false,
      isContinuousModeActive: false,
      pttMode: 'hold',
      windowVisible: true
    };
  }

  _loadIcon(filename) {
    const fullPath = path.join(this.iconsDir, filename);
    if (this.nativeImageApi && typeof this.nativeImageApi.createFromPath === 'function') {
      return this.nativeImageApi.createFromPath(fullPath);
    }
    return fullPath;
  }

  init() {
    if (this.tray) return this.tray;

    this.icons = {
      idle: this._loadIcon('tray-idle.png'),
      active: this._loadIcon('tray-active.png'),
      mic: this._loadIcon('tray-mic.png')
    };

    this.tray = new this.TrayClass(this.icons.idle);
    this.tray.on?.('double-click', () => this.onShow());
    this.tray.on?.('click', () => this.onShow());
    this.refresh();
    return this.tray;
  }

  updateState(partialState = {}) {
    this.state = { ...this.state, ...partialState };
    this.refresh();
  }

  buildMenuTemplate() {
    const presentation = computeTrayPresentation(this.state);
    const voiceActive = Boolean(this.state.isConnected || this.state.isContinuousModeActive || this.state.isCapturingAudio);
    const pttLabel = this.state.pttMode === 'toggle' ? 'PTT Mode: Toggle (Switch to Hold)' : 'PTT Mode: Hold (Switch to Toggle)';

    return [
      { label: presentation.statusLabel, enabled: false },
      { type: 'separator' },
      { label: 'Open / Show Friday', click: () => this.onShow() },
      { label: 'Hide Friday', click: () => this.onHide(), enabled: Boolean(this.state.windowVisible) },
      { type: 'separator' },
      {
        label: voiceActive ? 'Stop Voice Session' : 'Start Voice Session',
        click: () => (voiceActive ? this.onStopVoice() : this.onStartVoice())
      },
      {
        label: pttLabel,
        click: () => this.onTogglePttMode()
      },
      { type: 'separator' },
      { label: 'Quit Friday', click: () => this.onQuit() }
    ];
  }

  refresh() {
    if (!this.tray) return;
    const presentation = computeTrayPresentation(this.state);
    this.tray.setImage?.(this.icons[presentation.iconKey] || this.icons.idle);
    this.tray.setToolTip?.(presentation.tooltip);
    const menu = this.MenuClass.buildFromTemplate(this.buildMenuTemplate());
    this.tray.setContextMenu?.(menu);
  }

  destroy() {
    if (this.tray) {
      this.tray.destroy?.();
      this.tray = null;
    }
  }
}
