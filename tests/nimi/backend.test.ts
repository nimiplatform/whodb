import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  WhoDBBackend,
  NIMI_READY_PREFIX,
  buildWhoDBBackendEnv,
  isSandboxProtectedBackendPath,
  parseReadyPortLine,
  shouldProxyToBackend,
} from '../../src-electron/backend.ts';
import {
  createSessionInvalidationResetter,
  type SessionResetWindowLike,
} from '../../src-electron/session-reset.ts';

describe('WhoDB Electron companion backend helpers', () => {
  it('builds isolated local-only env with persistent sample SQLite path and host key', () => {
    const env = buildWhoDBBackendEnv({
      dataDir: 'C:\\Users\\demo\\whodb-data',
      hostKey: 'a'.repeat(64),
      baseEnv: {},
    });

    expect(env.WHODB_DESKTOP).toBe('true');
    expect(env.WHODB_DATA_DIR).toBe('C:\\Users\\demo\\whodb-data');
    expect(env.WHODB_DISABLE_UPDATE_CHECK).toBe('true');
    expect(env.WHODB_NIMI_SAMPLE_DB_PATH).toContain('whodb-sample.db');
    expect(env.WHODB_NIMI_HOST_KEY).toBe('a'.repeat(64));
    expect(env.WHODB_NIMI_READY_STDOUT).toBe('1');
    expect(env.WHODB_NIMI_LISTEN_ADDR).toBe('127.0.0.1:0');
  });

  it('parses valid ready port lines and ignores log lines', () => {
    expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{"ready":51234}`)).toBe(51234);
    expect(parseReadyPortLine('Starting WhoDB 0.1.0')).toBeNull();
    expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{"ready":0}`)).toBeNull();
    expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{"ready":70000}`)).toBeNull();
    expect(parseReadyPortLine(`${NIMI_READY_PREFIX}{invalid}`)).toBeNull();
  });

  it('routes only explicit backend API paths and sandboxes API responses', () => {
    expect(shouldProxyToBackend('/api/query')).toBe(true);
    expect(shouldProxyToBackend('/api/nimi/bootstrap')).toBe(true);
    expect(shouldProxyToBackend('/api/export')).toBe(true);
    expect(shouldProxyToBackend('/health')).toBe(true);
    expect(shouldProxyToBackend('/storage-unit')).toBe(false);
    expect(shouldProxyToBackend('/scratchpad')).toBe(false);
    expect(shouldProxyToBackend('/assets/index.js')).toBe(false);

    expect(isSandboxProtectedBackendPath('/api/query')).toBe(true);
    expect(isSandboxProtectedBackendPath('/health')).toBe(false);
    expect(isSandboxProtectedBackendPath('/index.html')).toBe(false);
  });

  it('spawns compiled pure-Go whodb.exe, enforces host key, materializes sample SQLite DB, and executes live GraphQL SQL queries', async () => {
    const repoRoot = process.cwd();
    const exeName = process.platform === 'win32' ? 'whodb.exe' : 'whodb';
    const binaryPath = path.join(repoRoot, '.nimi', 'local', 'backend', exeName);
    if (!existsSync(binaryPath)) {
      throw new Error(`Expected compiled Go companion binary at ${binaryPath}`);
    }

    const tempProfile = mkdtempSync(path.join(os.tmpdir(), 'whodb-vitest-'));
    const backend = new WhoDBBackend(repoRoot, tempProfile, false);
    try {
      const port = await backend.waitForPort();
      expect(port).toBeGreaterThan(0);

      // Direct unauthenticated localhost access without X-Nimi-Host-Key must fail closed (403).
      const directHealthRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(directHealthRes.status).toBe(403);

      const directBootstrapRes = await fetch(`http://127.0.0.1:${port}/api/nimi/bootstrap`);
      expect(directBootstrapRes.status).toBe(403);

      // Proxied /health succeeds with host key.
      const proxiedHealth = await backend.proxyRequest(
        '/health',
        '',
        new Request('http://127.0.0.1:4447/health'),
      );
      expect(proxiedHealth.status).toBe(200);
      expect(await proxiedHealth.text()).toBe('ok');

      // Proxied /api/nimi/bootstrap materializes whodb-sample.db in userData.
      const bootstrapRes = await backend.proxyRequest(
        '/api/nimi/bootstrap',
        '',
        new Request('http://127.0.0.1:4447/api/nimi/bootstrap'),
      );
      expect(bootstrapRes.status).toBe(200);
      expect(bootstrapRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(bootstrapRes.headers.get('content-security-policy')).toContain('sandbox');
      expect(bootstrapRes.headers.get('set-cookie')).toBeNull();

      const bootstrapBody = (await bootstrapRes.json()) as {
        ready: boolean;
        sampleProfile: { id: string; sourceType: string; database: string };
      };
      expect(bootstrapBody.ready).toBe(true);
      expect(bootstrapBody.sampleProfile.id).toBe('Sample SQLite Database');
      expect(bootstrapBody.sampleProfile.sourceType).toBe('Sqlite3');
      expect(bootstrapBody.sampleProfile.database).toBe('whodb-sample');

      const expectedSampleDb = path.join(tempProfile, 'whodb-data', 'whodb-sample.db');
      expect(existsSync(expectedSampleDb)).toBe(true);

      // Authenticated GraphQL query via Authorization: Bearer <base64(saved-profile)>
      const bearerPayload = Buffer.from(JSON.stringify({
        Id: 'Sample SQLite Database',
        Values: {},
      })).toString('base64');

      const objectsRes = await backend.proxyRequest(
        '/api/query',
        '',
        new Request('http://127.0.0.1:4447/api/query', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bearerPayload}`,
          },
          body: JSON.stringify({
            query: '{ SourceObjects { Name Kind Ref { Kind Path } } }',
          }),
        }),
      );
      expect(objectsRes.status).toBe(200);
      const objectsBody = (await objectsRes.json()) as {
        data?: { SourceObjects?: Array<{ Name: string; Kind: string; Ref: { Kind: string; Path: string[] } }> };
        errors?: Array<{ message: string }>;
      };
      expect(objectsBody.errors).toBeUndefined();
      const sourceObjects = objectsBody.data?.SourceObjects ?? [];
      const names = sourceObjects.map((o) => o.Name);
      expect(names).toContain('users');
      expect(names).toContain('products');
      expect(names).toContain('orders');
      expect(names).toContain('order_items');
      expect(names).toContain('payments');

      const productsObject = sourceObjects.find((o) => o.Name === 'products');
      expect(productsObject?.Ref).toBeDefined();

      // Paginate synthetic SQLite products table via SourceRows (4 total rows, 2 per page).
      const page1Res = await backend.proxyRequest(
        '/api/query',
        '',
        new Request('http://127.0.0.1:4447/api/query', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bearerPayload}`,
          },
          body: JSON.stringify({
            query: 'query($ref: SourceObjectRefInput!, $pageSize: Int!, $pageOffset: Int!) { SourceRows(ref: $ref, sort: [{ Column: "id", Direction: ASC }], pageSize: $pageSize, pageOffset: $pageOffset) { Columns { Name Type } Rows TotalCount } }',
            variables: {
              ref: productsObject!.Ref,
              pageSize: 2,
              pageOffset: 0,
            },
          }),
        }),
      );
      expect(page1Res.status).toBe(200);
      const page1Body = (await page1Res.json()) as {
        data?: { SourceRows?: { Columns: Array<{ Name: string }>; Rows: string[][]; TotalCount: number } };
        errors?: Array<{ message: string }>;
      };
      expect(page1Body.errors).toBeUndefined();
      expect(page1Body.data?.SourceRows?.TotalCount).toBe(4);
      expect(page1Body.data?.SourceRows?.Rows).toHaveLength(2);
      const nameColIdx = (page1Body.data?.SourceRows?.Columns ?? []).findIndex((c) => c.Name === 'name');
      expect(nameColIdx).toBeGreaterThanOrEqual(0);
      expect(page1Body.data?.SourceRows?.Rows.map((r) => r[nameColIdx])).toEqual(['Laptop', 'Smartphone']);

      const page2Res = await backend.proxyRequest(
        '/api/query',
        '',
        new Request('http://127.0.0.1:4447/api/query', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bearerPayload}`,
          },
          body: JSON.stringify({
            query: 'query($ref: SourceObjectRefInput!, $pageSize: Int!, $pageOffset: Int!) { SourceRows(ref: $ref, sort: [{ Column: "id", Direction: ASC }], pageSize: $pageSize, pageOffset: $pageOffset) { Columns { Name Type } Rows TotalCount } }',
            variables: {
              ref: productsObject!.Ref,
              pageSize: 2,
              pageOffset: 2,
            },
          }),
        }),
      );
      expect(page2Res.status).toBe(200);
      const page2Body = (await page2Res.json()) as {
        data?: { SourceRows?: { Columns: Array<{ Name: string }>; Rows: string[][]; TotalCount: number } };
        errors?: Array<{ message: string }>;
      };
      expect(page2Body.errors).toBeUndefined();
      expect(page2Body.data?.SourceRows?.TotalCount).toBe(4);
      expect(page2Body.data?.SourceRows?.Rows).toHaveLength(2);
      expect(page2Body.data?.SourceRows?.Rows.map((r) => r[nameColIdx])).toEqual(['Headphones', 'Monitor']);

      // Verify CSV export endpoint on synthetic SQLite products table.
      const exportRes = await backend.proxyRequest(
        '/api/export',
        '',
        new Request('http://127.0.0.1:4447/api/export', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/csv',
            authorization: `Bearer ${bearerPayload}`,
          },
          body: JSON.stringify({
            ref: productsObject!.Ref,
            fileBaseName: 'products',
            delimiter: ',',
            format: 'csv',
          }),
        }),
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('content-type')).toContain('text/csv');
      const csvText = await exportRes.text();
      const csvLines = csvText.trim().split(/\r?\n/u);
      expect(csvLines.length).toBe(5);
      expect(csvLines[0]).toContain('name');
      expect(csvLines[0]).toContain('price');
      expect(csvText).toContain('Laptop');
      expect(csvText).toContain('Smartphone');
      expect(csvText).toContain('Headphones');
      expect(csvText).toContain('Monitor');

      // Execute a real read-only JOIN SQL query against the persistent SQLite sample database.
      const sqlRes = await backend.proxyRequest(
        '/api/query',
        '',
        new Request('http://127.0.0.1:4447/api/query', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bearerPayload}`,
          },
          body: JSON.stringify({
            query: 'query($q: String!) { RunSourceQuery(query: $q) { Columns { Name Type } Rows } }',
            variables: {
              q: 'SELECT u.username, o.status, o.total_amount FROM users u JOIN orders o ON o.user_id = u.id ORDER BY o.id;',
            },
          }),
        }),
      );
      expect(sqlRes.status).toBe(200);
      const sqlBody = (await sqlRes.json()) as {
        data?: {
          RunSourceQuery?: {
            Columns: Array<{ Name: string; Type: string }>;
            Rows: string[][];
          };
        };
        errors?: Array<{ message: string }>;
      };
      expect(sqlBody.errors).toBeUndefined();
      expect(sqlBody.data?.RunSourceQuery?.Rows.length).toBeGreaterThanOrEqual(2);
      expect(sqlBody.data?.RunSourceQuery?.Rows[0]?.[0]).toBe('john_doe');
      expect(sqlBody.data?.RunSourceQuery?.Rows[0]?.[1]).toBe('completed');
    } finally {
      backend.stop();
      // Allow Windows brief handle release before removing temp dir
      await new Promise((resolve) => setTimeout(resolve, 150));
      rmSync(tempProfile, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('Desktop onSessionInvalidated unconditional teardown', () => {
  it('unconditionally stops backend, clears session data, and resets windows even when cause.retryable is true', async () => {
    const events: string[] = [];
    const windows: SessionResetWindowLike[] = [
      {
        destroy: () => {
          events.push('destroy-window-1');
          windows.length = 0;
        },
      },
    ];

    const resetter = createSessionInvalidationResetter({
      isQuitting: () => false,
      stopBackend: () => { events.push('stop-backend'); },
      startBackend: () => { events.push('start-backend'); },
      getWindows: () => windows,
      clearSessionData: async () => {
        expect(resetter.isResettingRenderer()).toBe(true);
        events.push('clear-session-data');
      },
      createMainWindow: async () => {
        expect(resetter.isResettingRenderer()).toBe(true);
        events.push('create-main-window');
      },
    });

    await resetter.handleSessionInvalidated({ reasonCode: 'runtime-restarted', retryable: true });

    expect(resetter.isResettingRenderer()).toBe(false);
    expect(events).toEqual([
      'stop-backend',
      'destroy-window-1',
      'clear-session-data',
      'start-backend',
      'create-main-window',
    ]);
  });

  it('unconditionally stops backend and clears session data even when zero windows are open', async () => {
    const events: string[] = [];
    const resetter = createSessionInvalidationResetter({
      isQuitting: () => false,
      stopBackend: () => { events.push('stop-backend'); },
      startBackend: () => { events.push('start-backend'); },
      getWindows: () => [],
      clearSessionData: async () => { events.push('clear-session-data'); },
      createMainWindow: async () => { events.push('create-main-window'); },
    });

    await resetter.handleSessionInvalidated({ reasonCode: 'revoked', retryable: false });

    expect(resetter.isResettingRenderer()).toBe(false);
    expect(events).toEqual([
      'stop-backend',
      'clear-session-data',
    ]);
  });

  it('stops backend without recreating windows when quitting', async () => {
    const stopBackend = vi.fn();
    const startBackend = vi.fn();
    const clearSessionData = vi.fn(async () => undefined);
    const createMainWindow = vi.fn(async () => undefined);

    const resetter = createSessionInvalidationResetter({
      isQuitting: () => true,
      stopBackend,
      startBackend,
      getWindows: () => [{ destroy: vi.fn() }],
      clearSessionData,
      createMainWindow,
    });

    await resetter.handleSessionInvalidated({ reasonCode: 'session-invalid', retryable: false });

    expect(stopBackend).toHaveBeenCalledTimes(1);
    expect(startBackend).not.toHaveBeenCalled();
    expect(clearSessionData).not.toHaveBeenCalled();
    expect(createMainWindow).not.toHaveBeenCalled();
  });

  it('serializes overlapping invalidations via monotonic generation and recreates exactly one clean backend and window', async () => {
    let releaseFirstClear!: () => void;
    let clearCalls = 0;
    const stopBackend = vi.fn();
    const startBackend = vi.fn();
    const createMainWindow = vi.fn(async () => undefined);
    const windows: SessionResetWindowLike[] = [
      {
        destroy: () => {
          windows.length = 0;
        },
      },
    ];

    const resetter = createSessionInvalidationResetter({
      isQuitting: () => false,
      stopBackend,
      startBackend,
      getWindows: () => windows,
      clearSessionData: async () => {
        clearCalls += 1;
        if (clearCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstClear = resolve;
          });
        }
      },
      createMainWindow,
    });

    const first = resetter.handleSessionInvalidated({ reasonCode: 'runtime-restarted', retryable: true });
    const second = resetter.handleSessionInvalidated({ reasonCode: 'account-changed', retryable: false });
    await second;
    releaseFirstClear();
    await first;

    expect(stopBackend).toHaveBeenCalledTimes(2);
    expect(startBackend).toHaveBeenCalledTimes(1);
    expect(createMainWindow).toHaveBeenCalledTimes(1);
    expect(resetter.isResettingRenderer()).toBe(false);
  });
});
