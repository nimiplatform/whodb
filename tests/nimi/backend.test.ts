import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WhoDBBackend,
  NIMI_READY_PREFIX,
  buildWhoDBBackendEnv,
  isSandboxProtectedBackendPath,
  parseReadyPortLine,
  shouldProxyToBackend,
} from '../../src-electron/backend.ts';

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
            query: '{ SourceObjects { Name Kind } }',
          }),
        }),
      );
      expect(objectsRes.status).toBe(200);
      const objectsBody = (await objectsRes.json()) as {
        data?: { SourceObjects?: Array<{ Name: string; Kind: string }> };
        errors?: Array<{ message: string }>;
      };
      expect(objectsBody.errors).toBeUndefined();
      const names = (objectsBody.data?.SourceObjects ?? []).map((o) => o.Name);
      expect(names).toContain('users');
      expect(names).toContain('products');
      expect(names).toContain('orders');
      expect(names).toContain('order_items');
      expect(names).toContain('payments');

      // Execute a real JOIN SQL query against the persistent SQLite sample database.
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
