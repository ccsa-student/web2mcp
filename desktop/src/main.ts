import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  clipboard,
  dialog,
  nativeImage,
  shell,
} from 'electron';
import electronUpdater from 'electron-updater';

const { autoUpdater } = electronUpdater;

const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAIklEQVR42mP8//8/AyWAiYFCwKhBgwYNGjRo0KBBg4YAAP1CAwN2N/6mAAAAAElFTkSuQmCC';

interface RunningBackend {
  port: number;
  preferredPort: number;
  url: string;
  dataDir: string;
  close(): Promise<void>;
}

interface WaitingRequest {
  siteName: string;
  toolName: string;
  origin: string;
}

interface ServerAppModule {
  createApp(options: {
    store: unknown;
    baseUrl: string;
    bindHost: string;
    startWatchdog: boolean;
    webDistDir: string;
    onRequestWaiting(request: WaitingRequest): void;
  }): {
    app: http.RequestListener;
    watchdog: { start(): Promise<void> };
    requests: { idle(): Promise<void> };
    close(): Promise<void>;
  };
}

interface BlueprintStoreModule {
  createBlueprintStore(dataDir: string): unknown;
}

interface DataDirModule {
  resolveDefaultDataDir?: () => string;
  getDefaultDataDir?: () => string;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let backend: RunningBackend | null = null;
let isQuitting = false;
let shutdownPromise: Promise<void> | null = null;
let isBackendClosed = false;
const notifications = new Set<Notification>();
let manualUpdateCheck = false;
let updateCheckInFlight = false;
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function resolveBundleRoot(): string {
  const packagedPath = path.resolve(currentDir, '..', 'app-dist');
  if (fs.existsSync(path.join(packagedPath, 'server', 'app.js'))) {
    return packagedPath;
  }
  return path.resolve(currentDir, '..', '..', 'dist');
}

function listenOnPreferredPort(
  server: http.Server,
  preferredPort: number,
  host: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = (port: number) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        if (err.code === 'EADDRINUSE' && port !== 0) {
          attempt(0);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          resolve(addr.port);
        } else {
          resolve(port);
        }
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    };
    attempt(preferredPort);
  });
}

async function startBackend(): Promise<RunningBackend> {
  const bundleRoot = resolveBundleRoot();
  const appModuleUrl = pathToFileURL(path.join(bundleRoot, 'server', 'app.js')).href;
  const storeModuleUrl = pathToFileURL(
    path.join(bundleRoot, 'server', 'store', 'blueprintStore.js'),
  ).href;
  const dataDirModuleUrl = pathToFileURL(
    path.join(bundleRoot, 'server', 'store', 'dataDir.js'),
  ).href;
  const webDistDir = path.join(bundleRoot, 'web');
  const envLoaderUrl = pathToFileURL(path.join(bundleRoot, 'server', 'store', 'envLoader.js')).href;
  const { adoptFormerEnv } = (await import(envLoaderUrl)) as { adoptFormerEnv: () => void };
  adoptFormerEnv();
  const dataDirModule = (await import(dataDirModuleUrl)) as DataDirModule;
  const resolveUnifiedDataDir =
    dataDirModule.resolveDefaultDataDir ?? dataDirModule.getDefaultDataDir;
  const dataDir = resolveUnifiedDataDir
    ? resolveUnifiedDataDir()
    : process.env.UNLATCH_DATA_DIR?.trim()
      ? path.resolve(process.env.UNLATCH_DATA_DIR.trim())
      : path.join(app.getPath('appData'), 'unlatch');
  await fs.promises.mkdir(dataDir, { recursive: true });

  const serverModule = (await import(appModuleUrl)) as ServerAppModule;
  const storeModule = (await import(storeModuleUrl)) as BlueprintStoreModule;
  const store = storeModule.createBlueprintStore(dataDir);
  const host = '127.0.0.1';
  const preferredPort = Number.parseInt(process.env.PORT ?? '4321', 10) || 4321;

  const placeholderUrl = `http://${host}:${preferredPort}`;
  const unlatchApp = serverModule.createApp({
    store,
    baseUrl: placeholderUrl,
    bindHost: host,
    startWatchdog: false,
    webDistDir,
    onRequestWaiting: notifyWaiting,
  });

  const server = http.createServer(unlatchApp.app);
  const port = await listenOnPreferredPort(server, preferredPort, host);
  await unlatchApp.watchdog.start();
  if (port !== preferredPort) {
    console.warn(
      `Port ${preferredPort} is in use; unlatch started on http://${host}:${port}. Update HTTP MCP clients to use http://${host}:${port}/mcp/<slug>.`,
    );
  }

  return {
    port,
    preferredPort,
    url: `http://${host}:${port}`,
    dataDir,
    async close() {
      server.close();
      const closed = unlatchApp
        .close()
        .catch(() => undefined)
        .then(() => new Promise<void>((resolve) => server.close(() => resolve())));
      await Promise.race([closed, unlatchApp.requests.idle().then(() => delay(5000))]);
    },
  };
}

function notifyWaiting({ siteName, toolName, origin }: WaitingRequest): void {
  if (origin === 'Studio' || mainWindow?.isFocused()) return;
  const notification = new Notification({
    title: `${siteName} is waiting for your answer`,
    body: toolName,
  });
  notifications.add(notification);
  notification.on('click', openRequests);
  notification.show();
}

function openRequests(): void {
  showWindow();
  const contents = mainWindow?.webContents;
  const send = () => contents?.send('open-requests');
  if (contents?.isLoadingMainFrame()) contents.once('did-finish-load', send);
  else send();
}

function showWindow(): void {
  if (!mainWindow) {
    if (backend) {
      createMainWindow(
        backend.url,
        backend.port !== backend.preferredPort ? String(backend.port) : undefined,
      );
    }
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow(url: string, portLabel?: string): BrowserWindow {
  const preloadPath = path.resolve(currentDir, 'preload.cjs');
  const win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#FFFFFF',
    title: portLabel ? `unlatch Studio (:${portLabel})` : 'unlatch Studio',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    void shell.openExternal(targetUrl);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const currentOrigin = new URL(url).origin;
      const targetOrigin = new URL(targetUrl).origin;
      if (targetOrigin !== currentOrigin) {
        event.preventDefault();
        void shell.openExternal(targetUrl);
      }
    } catch {
      event.preventDefault();
    }
  });

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  void win.loadURL(url);
  mainWindow = win;
  return win;
}

function createSystemTray(running: RunningBackend): Tray {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  const systemTray = new Tray(icon);
  systemTray.setToolTip(`unlatch Studio (${running.url})`);

  const menu = Menu.buildFromTemplate([
    {
      label: 'Open unlatch Studio',
      click: () => showWindow(),
    },
    {
      label: `Server: ${running.url}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Copy MCP Base URL',
      click: () => {
        clipboard.writeText(`${running.url}/mcp`);
      },
    },
    {
      label: 'Open Data Folder',
      click: () => {
        void shell.openPath(running.dataDir);
      },
    },
    {
      label: 'Check for Updates',
      click: () => {
        triggerUpdateCheck(true);
      },
    },
    { type: 'separator' },
    {
      label: 'Quit unlatch',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  systemTray.setContextMenu(menu);
  systemTray.on('click', () => showWindow());
  systemTray.on('double-click', () => showWindow());
  return systemTray;
}

function showMessageDialog(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return dialog.showMessageBox(mainWindow, options);
  }
  return dialog.showMessageBox(options);
}

function triggerUpdateCheck(manual: boolean): void {
  if (!app.isPackaged) {
    if (manual) {
      void showMessageDialog({
        type: 'info',
        title: 'Updates',
        message: `Running development build (v${app.getVersion()}).`,
        detail: 'Automatic updates are enabled in packaged releases from GitHub Releases.',
      });
    }
    return;
  }
  if (updateCheckInFlight) return;
  updateCheckInFlight = true;
  manualUpdateCheck = manual;
  void autoUpdater.checkForUpdates().catch(() => {
    updateCheckInFlight = false;
  });
}

function configureAutoUpdater(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', (info) => {
    updateCheckInFlight = false;
    manualUpdateCheck = false;
    void showMessageDialog({
      type: 'info',
      title: 'Update Available',
      message: `unlatch v${info.version} is available.`,
      detail: 'Would you like to download it now?',
      buttons: ['Download Update', 'Later'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) {
        void autoUpdater.downloadUpdate().catch((err) => {
          console.error('Failed to download update:', err);
        });
      }
    });
  });

  autoUpdater.on('update-not-available', () => {
    updateCheckInFlight = false;
    if (!manualUpdateCheck) return;
    manualUpdateCheck = false;
    void showMessageDialog({
      type: 'info',
      title: "You're up to date",
      message: `unlatch v${app.getVersion()} is the latest version.`,
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    void showMessageDialog({
      type: 'info',
      title: 'Update Ready',
      message: `unlatch v${info.version} is ready to install.`,
      detail: 'Restart unlatch now to apply the update?',
      buttons: ['Restart & Install', 'Later'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) {
        isQuitting = true;
        void cleanupBackend().finally(() => {
          autoUpdater.quitAndInstall(false, true);
        });
      }
    });
  });

  autoUpdater.on('error', (err) => {
    updateCheckInFlight = false;
    console.error('Auto-updater error:', err);
    if (!manualUpdateCheck) return;
    manualUpdateCheck = false;
    void showMessageDialog({
      type: 'warning',
      title: 'Update Check Failed',
      message: 'Could not check for updates.',
      detail: err instanceof Error ? err.message : String(err),
    });
  });

  setTimeout(() => {
    triggerUpdateCheck(false);
  }, 3000).unref();
  setInterval(() => {
    triggerUpdateCheck(false);
  }, UPDATE_CHECK_INTERVAL_MS).unref();
}

async function cleanupBackend(): Promise<void> {
  if (backend) {
    shutdownPromise = backend.close();
    backend = null;
    mainWindow?.hide();
  }
  await shutdownPromise;
  isBackendClosed = true;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showWindow();
  });

  app.on('before-quit', (event) => {
    isQuitting = true;
    if (!isBackendClosed) {
      event.preventDefault();
      void cleanupBackend().finally(() => {
        app.quit();
      });
    }
  });

  app.on('window-all-closed', () => {
    if (isQuitting) {
      app.quit();
    }
  });

  app.on('activate', () => {
    showWindow();
  });

  const handleSignal = () => {
    isQuitting = true;
    void cleanupBackend().finally(() => {
      app.quit();
    });
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  if (process.platform === 'win32') app.setAppUserModelId('com.ccsa.unlatch');

  void app
    .whenReady()
    .then(async () => {
      backend = await startBackend();
      createMainWindow(
        backend.url,
        backend.port !== backend.preferredPort ? String(backend.port) : undefined,
      );
      tray = createSystemTray(backend);
      configureAutoUpdater();
    })
    .catch((err) => {
      console.error('Failed to launch unlatch desktop:', err);
      isQuitting = true;
      void cleanupBackend().finally(() => {
        app.exit(1);
      });
    });
}
