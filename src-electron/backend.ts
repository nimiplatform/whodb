import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

export const NIMI_READY_PREFIX = '__NIMI_WHODB_READY__=';

const BACKEND_PROXY_PREFIXES = [
  '/api/',
] as const;

const BACKEND_PROXY_EXACT_PATHS = new Set<string>([
  '/api',
  '/health',
]);

const FORWARDED_REQUEST_HEADERS = [
  'content-type',
  'accept',
  'accept-language',
  'authorization',
  'x-csrf-token',
  'cache-control',
  'last-event-id',
  'range',
  'if-none-match',
  'if-modified-since',
] as const;

export function shouldProxyToBackend(pathname: string): boolean {
  if (BACKEND_PROXY_EXACT_PATHS.has(pathname)) {
    return true;
  }
  return BACKEND_PROXY_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function isSandboxProtectedBackendPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

export function parseReadyPortLine(line: string): number | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(NIMI_READY_PREFIX)) {
    return null;
  }
  try {
    const payload = JSON.parse(trimmed.slice(NIMI_READY_PREFIX.length)) as { ready?: unknown };
    if (typeof payload.ready === 'number' && Number.isInteger(payload.ready) && payload.ready > 0 && payload.ready <= 65535) {
      return payload.ready;
    }
  } catch {
    return null;
  }
  return null;
}

export interface WhoDBBackendEnvOptions {
  readonly dataDir: string;
  readonly hostKey: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

export function buildWhoDBBackendEnv(options: WhoDBBackendEnvOptions): Record<string, string | undefined> {
  const baseEnv = options.baseEnv ?? process.env;
  const sampleDbPath = path.join(options.dataDir, 'whodb-sample.db');

  return {
    HOME: baseEnv.HOME,
    USERPROFILE: baseEnv.USERPROFILE,
    SYSTEMROOT: baseEnv.SYSTEMROOT,
    TEMP: baseEnv.TEMP,
    TMPDIR: baseEnv.TMPDIR,
    PATH: baseEnv.PATH,
    TZ: baseEnv.TZ || 'UTC',
    WHODB_DESKTOP: 'true',
    WHODB_DATA_DIR: options.dataDir,
    WHODB_DISABLE_UPDATE_CHECK: 'true',
    WHODB_LOG_LEVEL: 'warn',
    WHODB_NIMI_SAMPLE_DB_PATH: sampleDbPath,
    WHODB_NIMI_HOST_KEY: options.hostKey,
    WHODB_NIMI_READY_STDOUT: '1',
    WHODB_NIMI_LISTEN_ADDR: '127.0.0.1:0',
  };
}

export class WhoDBBackend {
  private child?: ChildProcessWithoutNullStreams;
  private readonly lifetime = new AbortController();
  private readonly hostKey = randomBytes(32).toString('hex');
  private readonly ready: Promise<number>;

  constructor(
    private readonly appRoot: string,
    private readonly userDataDir: string,
    private readonly packaged: boolean,
  ) {
    this.ready = this.start();
    this.ready.catch(() => this.stop());
  }

  private resolveBinaryPath(): string {
    const exeName = process.platform === 'win32' ? 'whodb.exe' : 'whodb';
    if (this.packaged) {
      return path.join(process.resourcesPath, 'whodb-backend', exeName);
    }
    return path.join(this.appRoot, '.nimi', 'local', 'backend', exeName);
  }

  private async start(): Promise<number> {
    const dataDir = path.join(this.userDataDir, 'whodb-data');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    this.lifetime.signal.throwIfAborted();

    const binaryPath = this.resolveBinaryPath();
    if (!existsSync(binaryPath)) {
      throw new Error(`WhoDB Go companion binary not found at ${binaryPath}. Run pnpm run build:backend first.`);
    }

    const env = buildWhoDBBackendEnv({
      dataDir,
      hostKey: this.hostKey,
    });

    const child = spawn(
      binaryPath,
      [],
      {
        cwd: dataDir,
        stdio: 'pipe',
        windowsHide: true,
        env,
      },
    );
    this.child = child;
    child.stderr.pipe(process.stderr, { end: false });

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
        this.stop();
      };

      const timeout = setTimeout(() => {
        fail(new Error('WhoDB companion backend startup timed out after 30s.'));
      }, 30_000);

      child.once('error', fail);
      child.once('exit', (code, signal) => {
        fail(new Error(`WhoDB companion backend exited unexpectedly (${signal || `code ${String(code)}`}).`));
      });

      let buffered = '';
      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        buffered += chunk.toString('utf8');
        let newlineIdx: number;
        while ((newlineIdx = buffered.indexOf('\n')) !== -1) {
          const line = buffered.slice(0, newlineIdx);
          buffered = buffered.slice(newlineIdx + 1);
          const port = parseReadyPortLine(line);
          if (port !== null) {
            settled = true;
            clearTimeout(timeout);
            resolve(port);
            return;
          }
        }
      });
    });
  }

  async waitForPort(): Promise<number> {
    return this.ready;
  }

  async proxyRequest(pathname: string, search: string, request: Request): Promise<Response> {
    const port = await this.ready;
    const signal = AbortSignal.any([request.signal, this.lifetime.signal]);
    signal.throwIfAborted();

    const targetUrl = new URL(`http://127.0.0.1:${port}`);
    targetUrl.pathname = pathname;
    targetUrl.search = search;

    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) {
        headers.set(name, value);
      }
    }
    headers.set('x-nimi-host-key', this.hostKey);

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
      signal,
      redirect: 'manual',
    } as RequestInit);

    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.delete('set-cookie');
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
    responseHeaders.delete('transfer-encoding');
    responseHeaders.set('x-content-type-options', 'nosniff');
    if (isSandboxProtectedBackendPath(pathname)) {
      responseHeaders.set('content-security-policy', "sandbox; default-src 'none'");
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  stop(): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    this.lifetime.abort();
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
  }
}
