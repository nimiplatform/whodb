import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, Menu, net, protocol, session, webContents } from 'electron';
import { configureNimiElectronAppHostProfile } from '@nimiplatform/kit/shell/electron/host-profile';
import { WhoDBBackend, shouldProxyToBackend } from './backend.js';
import { createSessionInvalidationResetter } from './session-reset.js';

declare const __NIMI_ELECTRON_PRODUCTION__: boolean;

// Bind user data, session data and temp to the Nimi-assigned Host profile before
// any session, window, or companion process initializes.
try {
  configureNimiElectronAppHostProfile(app);
} catch (error) {
  process.stderr.write(`[nimi-app-host-profile] ${error instanceof Error ? error.message : String(error)}\n`);
  app.exit(78);
  throw error;
}

const {
  createNimiElectronAppChromeHost,
  isAllowedElectronRendererUrl,
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
  registerNimiElectronAppBridge,
} = await import('@nimiplatform/kit/shell/electron/main');

const APP_ID = 'io.github.nimiplatform.whodb';
const NATIVE_BUNDLE_IDENTIFIER = 'ai.nimi.apps.io.github.nimiplatform.whodb';
const IS_PRODUCTION_BUNDLE = typeof __NIMI_ELECTRON_PRODUCTION__ !== 'undefined'
  && __NIMI_ELECTRON_PRODUCTION__;
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const appIconPath = path.join(
  currentDir,
  process.platform === 'win32'
    ? 'app-icon.ico'
    : process.platform === 'darwin'
      ? 'app-icon-macos.png'
      : 'app-icon.png',
);
if (IS_PRODUCTION_BUNDLE && !existsSync(appIconPath)) {
  throw new Error('Packaged App icon is missing.');
}
const windowIcon = existsSync(appIconPath) ? appIconPath : undefined;
const preloadPath = path.join(currentDir, 'preload.cjs');
const productionRendererUrl = 'https://whodb.invalid/';
const developmentRendererUrl = readDevelopmentRendererUrl();
const rendererUrl = developmentRendererUrl || productionRendererUrl;
const allowedRendererUrls = [rendererUrl];

let quitting = false;
let backend: WhoDBBackend | undefined;

const sessionResetter = createSessionInvalidationResetter({
  isQuitting: () => quitting,
  stopBackend,
  startBackend: restartBackend,
  getWindows: () => BrowserWindow.getAllWindows(),
  clearSessionData: clearAccountScopedSessionData,
  createMainWindow,
  onError: (error: unknown) => {
    process.stderr.write(`[nimi-app-session-reset] ${error instanceof Error ? error.message : String(error)}\n`);
  },
});

app.setName('WhoDB');
if (process.platform === 'win32') {
  app.setAppUserModelId(IS_PRODUCTION_BUNDLE ? NATIVE_BUNDLE_IDENTIFIER : `ai.nimi.dev.apps.${APP_ID}`);
}

const chromeHost = createNimiElectronAppChromeHost({
  metadata: { name: 'WhoDB', version: '0.1.0' },
  allowedRendererUrls,
  app,
  titleBarStyle: 'native',
  menu: {
    buildFromTemplate: (template) => Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
    setApplicationMenu: (menu) => Menu.setApplicationMenu(menu as Electron.Menu | null),
  },
});

protocol.registerSchemesAsPrivileged([
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
]);

void app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !IS_PRODUCTION_BUNDLE && windowIcon) {
    app.dock?.setIcon(windowIcon);
  }

  ensureBackend();

  registerNimiElectronAppBridge({
    chromeHost,
    appId: APP_ID,
    allowedRendererUrls,
    assetMediaPlatform: { protocol, webRequest: session.defaultSession.webRequest, webContents },
    ipcMain,
    onSessionInvalidated: (cause) => {
      void sessionResetter.handleSessionInvalidated(cause);
    },
  });

  const renderer = new URL(rendererUrl);
  protocol.handle(renderer.protocol.slice(0, -1), async (request) => {
    const url = new URL(request.url);
    if (url.host !== renderer.host) {
      return new Response(null, { status: 403 });
    }

    if (shouldProxyToBackend(url.pathname)) {
      const origin = request.headers.get('origin');
      if ((origin && origin !== renderer.origin) || request.headers.get('sec-fetch-site') === 'cross-site') {
        return new Response(null, { status: 403 });
      }
      if (!backend) {
        return Response.json(
          { error: 'WhoDB local database service is not running.' },
          { status: 503 },
        );
      }
      try {
        return await backend.proxyRequest(url.pathname, url.search, request);
      } catch (error) {
        process.stderr.write(`[whodb-proxy] ${error instanceof Error ? error.message : String(error)}\n`);
        return Response.json(
          { error: 'WhoDB local database service is temporarily unavailable.' },
          { status: 503 },
        );
      }
    }

    if (developmentRendererUrl) {
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }

    const baseDir = path.join(appRoot, 'dist', 'renderer');
    const requestedPath = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const resolvedFile = path.resolve(baseDir, `.${requestedPath}`);
    if (
      resolvedFile.startsWith(baseDir + path.sep)
      && existsSync(resolvedFile)
      && statSync(resolvedFile).isFile()
    ) {
      return net.fetch(pathToFileURL(resolvedFile).href);
    }

    // SPA client-side route fallback (e.g., /storage-unit, /graph, /scratchpad, /chat)
    if (!path.extname(requestedPath)) {
      const indexFile = path.join(baseDir, 'index.html');
      if (existsSync(indexFile)) {
        return net.fetch(pathToFileURL(indexFile).href);
      }
    }

    return new Response(null, { status: 404 });
  });

  await createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !sessionResetter.isResettingRenderer() && BrowserWindow.getAllWindows().length === 0) {
    app.quit();
  }
});

app.on('before-quit', () => {
  quitting = true;
  stopBackend();
});

function ensureBackend(): WhoDBBackend {
  if (!backend) {
    backend = new WhoDBBackend(appRoot, app.getPath('userData'), IS_PRODUCTION_BUNDLE);
    void backend.waitForPort().catch((error: unknown) => {
      process.stderr.write(`[whodb-backend] ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }
  return backend;
}

function stopBackend(): void {
  const activeBackend = backend;
  backend = undefined;
  activeBackend?.stop();
}

function restartBackend(): void {
  stopBackend();
  if (!quitting) {
    ensureBackend();
  }
}

async function clearAccountScopedSessionData(): Promise<void> {
  await session.defaultSession.clearAuthCache();
  await session.defaultSession.clearStorageData({
    storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage', 'serviceworkers'],
  });
}

async function createMainWindow(): Promise<void> {
  if (!quitting && !backend) {
    ensureBackend();
  }
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 520,
    minHeight: 600,
    title: 'WhoDB',
    icon: windowIcon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  chromeHost.bindWindow(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedElectronRendererUrl(url, allowedRendererUrls) || shouldProxyToBackend(new URL(url).pathname)) {
      event.preventDefault();
    }
  });
  try {
    await win.loadURL(rendererUrl);
  } catch (error) {
    if (!win.isDestroyed()) {
      throw error;
    }
  }
}

function readDevelopmentRendererUrl(): string {
  const flag = '--nimi-dev-renderer-url';
  const prefix = '--nimi-dev-renderer-url=';
  const hasDevelopmentRendererArgument = process.argv.some((value) => value === flag || value.startsWith(prefix));
  if (IS_PRODUCTION_BUNDLE && hasDevelopmentRendererArgument) {
    throw new Error('The production Electron bundle rejects --nimi-dev-renderer-url.');
  }
  if (process.argv.includes(flag)) {
    throw new Error('Nimi development renderer URL is missing.');
  }
  const values = process.argv.filter((value) => value.startsWith(prefix));
  if (values.length === 0) {
    return '';
  }
  if (values.length !== 1) {
    throw new Error('Nimi development renderer URL must be singular.');
  }
  const selected = values[0];
  if (!selected) {
    throw new Error('Nimi development renderer URL is missing.');
  }
  const raw = selected.slice(prefix.length);
  const parsed = new URL(raw);
  if (
    parsed.protocol !== 'http:'
    || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase())
    || !parsed.port
    || parsed.username
    || parsed.password
    || (parsed.pathname !== '/' && parsed.pathname !== '')
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Nimi development renderer URL must be exact loopback.');
  }
  return parsed.origin;
}
