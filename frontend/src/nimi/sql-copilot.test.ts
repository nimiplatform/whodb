/// <reference types="node" />
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { NimiAppScope, NimiAppSessionSnapshot, requireNimiRuntime } from '@nimiplatform/app-shell';
import {
  buildExamplePrompts,
  buildSqlCopilotMessages,
  classifySqlSafety,
  formatSchemaForPrompt,
  parseSqlCopilotResponse,
  runSqlCopilotStream,
  SQL_COPILOT_SLOT_ID,
  stageSqlForHumanReview,
  type DatabaseSchemaSnapshot,
} from './sql-copilot';
import {
  getNimiScopeState,
  installNimiScopeGuard,
  resetNimiScopeStateForTests,
  subscribeNimiScopeState,
} from './scope-guard';
import {
  buildSampleDatabaseLoginPayload,
  clearExplicitLogout,
  ensureLocalSampleDatabaseSession,
  hasExplicitlyLoggedOut,
  markExplicitLogout,
} from './local-session';

const SAMPLE_SCHEMA: DatabaseSchemaSnapshot = {
  databaseType: 'Sqlite3',
  databaseName: 'whodb-sample',
  tables: [
    {
      name: 'users',
      kind: 'Table',
      columns: [
        { name: 'id', type: 'INTEGER', isPrimary: true },
        { name: 'username', type: 'TEXT' },
        { name: 'email', type: 'TEXT' },
      ],
    },
    {
      name: 'products',
      kind: 'Table',
      columns: [
        { name: 'id', type: 'INTEGER', isPrimary: true },
        { name: 'name', type: 'TEXT' },
        { name: 'price', type: 'REAL' },
        { name: 'stock_quantity', type: 'INTEGER' },
      ],
    },
    {
      name: 'orders',
      kind: 'Table',
      columns: [
        { name: 'id', type: 'INTEGER', isPrimary: true },
        { name: 'user_id', type: 'INTEGER', isForeignKey: true, referencedTable: 'users', referencedColumn: 'id' },
        { name: 'total_amount', type: 'REAL' },
        { name: 'status', type: 'TEXT' },
      ],
    },
  ],
};

describe('Nimi AI SQL & Schema Copilot helpers', () => {
  it('formats connected schema with PK and FK annotations', () => {
    const text = formatSchemaForPrompt(SAMPLE_SCHEMA);
    expect(text).toContain('Dialect: Sqlite3');
    expect(text).toContain('Database: whodb-sample');
    expect(text).toContain('- users: id: INTEGER [PK], username: TEXT, email: TEXT');
    expect(text).toContain('user_id: INTEGER [FK->users.id]');
  });

  it('accurately classifies read-only vs mutating SQL statements', () => {
    expect(classifySqlSafety('SELECT * FROM users LIMIT 10;')).toEqual({
      isReadOnly: true,
      isMutating: false,
      statementKind: 'SELECT',
    });

    expect(classifySqlSafety('-- comment\nWITH totals AS (SELECT user_id, SUM(total_amount) FROM orders GROUP BY user_id) SELECT * FROM totals;')).toEqual({
      isReadOnly: true,
      isMutating: false,
      statementKind: 'WITH',
    });

    expect(classifySqlSafety('EXPLAIN QUERY PLAN SELECT * FROM orders WHERE user_id = 1;')).toEqual({
      isReadOnly: true,
      isMutating: false,
      statementKind: 'EXPLAIN',
    });

    expect(classifySqlSafety('PRAGMA table_info(orders);')).toEqual({
      isReadOnly: true,
      isMutating: false,
      statementKind: 'PRAGMA',
    });

    expect(classifySqlSafety('PRAGMA foreign_keys = OFF;')).toEqual({
      isReadOnly: false,
      isMutating: true,
      statementKind: 'PRAGMA',
    });

    // Mutating keyword inside string literal must not falsely flag a SELECT
    expect(classifySqlSafety("SELECT * FROM orders WHERE status = 'DELETE';")).toEqual({
      isReadOnly: true,
      isMutating: false,
      statementKind: 'SELECT',
    });

    expect(classifySqlSafety('DELETE FROM orders WHERE id = 1;')).toEqual({
      isReadOnly: false,
      isMutating: true,
      statementKind: 'DELETE',
    });

    expect(classifySqlSafety('CREATE INDEX idx_orders_status ON orders(status);')).toEqual({
      isReadOnly: false,
      isMutating: true,
      statementKind: 'CREATE',
    });

    // Multi-statement script containing a write must be mutating
    expect(classifySqlSafety('SELECT 1; DROP TABLE users;')).toEqual({
      isReadOnly: false,
      isMutating: true,
      statementKind: 'SELECT',
    });
  });

  it('builds grounded messages for generate, explain, and optimize modes', () => {
    const genMsgs = buildSqlCopilotMessages('generate', 'Top customers by revenue', SAMPLE_SCHEMA);
    expect(genMsgs).toHaveLength(2);
    expect(genMsgs[0]?.role).toBe('system');
    expect(genMsgs[0]?.text).toContain('users');
    expect(genMsgs[1]?.text).toBe('Top customers by revenue');

    const explainMsgs = buildSqlCopilotMessages(
      'explain',
      'SELECT * FROM orders WHERE user_id = 1;',
      SAMPLE_SCHEMA,
      'SEARCH orders USING INDEX idx_orders_user_id (user_id=?)',
    );
    expect(explainMsgs[1]?.text).toContain('Observed Execution Plan:');
    expect(explainMsgs[1]?.text).toContain('idx_orders_user_id');

    const optMsgs = buildSqlCopilotMessages('optimize', '', SAMPLE_SCHEMA);
    expect(optMsgs[0]?.text).toContain('Index & Schema Optimization Advisor');
    expect(optMsgs[1]?.text).toContain('highest-impact indexes');
  });

  it('parses fenced SQL blocks, index suggestions, and mutating warnings', () => {
    const parsedRead = parseSqlCopilotResponse(
      'Here are the top customers by completed orders:\n\n```sql\nSELECT u.username, SUM(o.total_amount) AS revenue\nFROM users u\nJOIN orders o ON o.user_id = u.id\nWHERE o.status = \'completed\'\nGROUP BY u.id\nORDER BY revenue DESC;\n```',
      'generate',
    );
    expect(parsedRead.sql).toContain('SELECT u.username');
    expect(parsedRead.safety?.isReadOnly).toBe(true);
    expect(parsedRead.warnings).toEqual([]);
    expect(parsedRead.explanation).toContain('top customers');

    const parsedOpt = parseSqlCopilotResponse(
      'Adding a composite index improves status filtering:\n```sql\nCREATE INDEX IF NOT EXISTS idx_orders_status_date ON orders(status, order_date);\n```',
      'optimize',
    );
    expect(parsedOpt.sql).toContain('CREATE INDEX IF NOT EXISTS');
    expect(parsedOpt.indexSuggestions).toHaveLength(1);
    expect(parsedOpt.safety?.isMutating).toBe(true);
    expect(parsedOpt.warnings.length).toBeGreaterThan(0);
  });

  it('generates sample-aware quick example prompts', () => {
    const examples = buildExamplePrompts('generate', SAMPLE_SCHEMA);
    expect(examples.some((item) => item.toLowerCase().includes('completed order revenue'))).toBe(true);
  });

  it('streams SQL via requireNimiRuntime with slot_id sql_copilot and handles cancellation & connection-required', async () => {
    const deltas: string[] = [];
    const scopeAbort = new AbortController();
    const cancelSpy = vi.fn();

    const mockRequireRuntime = vi.fn(async (req: { slotId?: string; feature?: string }) => {
      expect(req.slotId).toBe(SQL_COPILOT_SLOT_ID);
      return {
        ok: true as const,
        scope: {
          signal: scopeAbort.signal,
          client: {
            ai: {
              text: {
                streamTurn: async (args: { selection: { slotId: string } }) => {
                  expect(args.selection.slotId).toBe('sql_copilot');
                  return {
                    cancel: cancelSpy,
                    async *[Symbol.asyncIterator]() {
                      yield { type: 'delta' as const, text: 'Query:\n```sql\n' };
                      yield { type: 'delta' as const, text: 'SELECT name, price FROM products ORDER BY price DESC;\n```' };
                      yield { type: 'completed' as const };
                    },
                  };
                },
              },
            },
          },
        },
      };
    });

    const result = await runSqlCopilotStream({
      mode: 'generate',
      promptText: 'Most expensive products',
      schema: SAMPLE_SCHEMA,
      onDelta: (text) => deltas.push(text),
      requireRuntime: mockRequireRuntime as unknown as typeof requireNimiRuntime,
    });

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.parsed.sql).toBe('SELECT name, price FROM products ORDER BY price DESC;');
      expect(result.parsed.safety?.isReadOnly).toBe(true);
    }
    expect(deltas.length).toBe(2);

    // Connection-required result must surface cleanly without throwing
    const blockedResult = await runSqlCopilotStream({
      mode: 'generate',
      promptText: 'Show users',
      schema: SAMPLE_SCHEMA,
      requireRuntime: vi.fn(async () => ({
        ok: false as const,
        reason: 'slot-unconfigured' as const,
        reasonCode: 'NIMI_CONNECTION_REQUIRED' as const,
        prompted: true,
        slotId: 'sql_copilot',
      })) as unknown as typeof requireNimiRuntime,
    });
    expect(blockedResult.status).toBe('connection-required');

    // Explicit AbortSignal cancels immediately
    const aborted = new AbortController();
    aborted.abort();
    const canceledResult = await runSqlCopilotStream({
      mode: 'generate',
      promptText: 'Show users',
      schema: SAMPLE_SCHEMA,
      signal: aborted.signal,
      requireRuntime: mockRequireRuntime as unknown as typeof requireNimiRuntime,
    });
    expect(canceledResult.status).toBe('canceled');
  });

  it('enforces the AI SQL review-only safety boundary and never auto-executes generated SQL', () => {
    const readOnlyStage = stageSqlForHumanReview('  SELECT id, name FROM products ORDER BY id;  ');
    expect(readOnlyStage).toEqual({
      sql: 'SELECT id, name FROM products ORDER BY id;',
      autoExecute: false,
      requiresHumanReview: true,
      safety: {
        isReadOnly: true,
        isMutating: false,
        statementKind: 'SELECT',
      },
    });

    const mutatingStage = stageSqlForHumanReview('DELETE FROM orders WHERE id = 1;');
    expect(mutatingStage).toEqual({
      sql: 'DELETE FROM orders WHERE id = 1;',
      autoExecute: false,
      requiresHumanReview: true,
      safety: {
        isReadOnly: false,
        isMutating: true,
        statementKind: 'DELETE',
      },
    });

    expect(stageSqlForHumanReview('   ')).toBeNull();

    // Verify structurally that Copilot UI & Scratchpad wiring contain zero AI SQL auto-execution hooks.
    const copilotPanelSource = readFileSync(
      path.resolve(process.cwd(), 'frontend', 'src', 'nimi', 'NimiSqlCopilotPanel.tsx'),
      'utf8',
    );
    expect(copilotPanelSource).not.toContain('RawExecuteDocument');
    expect(copilotPanelSource).not.toContain('autoRun');
    expect(copilotPanelSource).not.toContain('handleRunInlinePreview');
    expect(copilotPanelSource).toContain('stageSqlForHumanReview');

    const scratchpadSource = readFileSync(
      path.resolve(process.cwd(), 'frontend', 'src', 'pages', 'raw-execute', 'raw-execute.tsx'),
      'utf8',
    );
    expect(scratchpadSource).not.toContain('autoRunRequest');
    expect(scratchpadSource).not.toContain('state.autoRun');
    expect(scratchpadSource).toContain('handleCopilotStageInScratchpad');
  });
});

function makeMockScope(viewKey: string): NimiAppScope {
  return {
    client: {} as NimiAppScope['client'],
    features: {} as NimiAppScope['features'],
    signal: new AbortController().signal,
    viewKey,
  };
}

function makeSignedInSnapshot(
  overrides: Partial<NimiAppSessionSnapshot> = {},
): NimiAppSessionSnapshot {
  const scope = makeMockScope('connection-1');
  return {
    webView: null,
    pendingRevocation: false,
    identity: {
      status: 'signed-in',
      user: { displayName: 'Test User', accountId: 'acct-1' },
      viewKey: 'identity-1',
      signal: new AbortController().signal,
    },
    runtime: {
      status: 'connected',
      scope,
    },
    busy: 'none',
    issue: null,
    revoked: false,
    view: { viewKey: scope.viewKey, scope },
    ...overrides,
  };
}

describe('Nimi lifecycle (@nimiplatform/app-shell@0.28.0) and local sample database session', () => {
  it('reads a connected Desktop snapshot before any event and stops observing on disposal', () => {
    resetNimiScopeStateForTests();
    const target = Object.assign(new EventTarget(), { snapshot: makeSignedInSnapshot() });
    const dispose = installNimiScopeGuard(target);
    const notify = vi.fn();
    const unsubscribe = subscribeNimiScopeState(notify);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      hasActiveScope: true, viewKey: 'connection-1', clearPrivateOutput: false,
    }));
    dispose();
    target.snapshot = makeSignedInSnapshot({ view: null, revoked: true });
    target.dispatchEvent(new Event('nimi:state-change'));
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('uses Shell revocation even after a cleared issue and allows confirmed sign-out', () => {
    resetNimiScopeStateForTests();
    const target = Object.assign(new EventTarget(), {
      snapshot: makeSignedInSnapshot({ revoked: true, view: null, issue: null }),
    });
    const dispose = installNimiScopeGuard(target);
    expect(getNimiScopeState()).toMatchObject({
      revocationLatched: true, hasActiveScope: false, clearPrivateOutput: true, reason: 'revoked',
    });
    const signedOut = makeSignedInSnapshot({
      identity: { status: 'signed-out' }, runtime: { status: 'disconnected', reason: 'signed-out' }, view: null,
    });
    target.snapshot = { ...signedOut, pendingRevocation: true, revoked: true };
    target.dispatchEvent(new Event('nimi:state-change'));
    expect(getNimiScopeState().reason).toBe('revoked');
    target.snapshot = signedOut;
    target.dispatchEvent(new Event('nimi:state-change'));
    expect(getNimiScopeState()).toMatchObject({
      revocationLatched: false, clearPrivateOutput: true, reason: 'signed-out',
    });
    dispose();
  });

  it('preserves copilot output during connection loss and clears it on identity replacement', () => {
    resetNimiScopeStateForTests();
    const initial = makeSignedInSnapshot();
    const target = Object.assign(new EventTarget(), { snapshot: initial });
    const dispose = installNimiScopeGuard(target);
    target.snapshot = { ...initial, view: null, runtime: { status: 'recovering' } };
    target.dispatchEvent(new Event('nimi:state-change'));
    expect(getNimiScopeState()).toMatchObject({
      hasActiveScope: false, viewKey: null, revocationLatched: false, clearPrivateOutput: false,
    });
    target.snapshot = { ...target.snapshot, view: { viewKey: 'web-1', scope: null } };
    target.dispatchEvent(new Event('nimi:state-change'));
    expect(getNimiScopeState()).toMatchObject({ retained: true, clearPrivateOutput: false });
    target.snapshot = makeSignedInSnapshot({
      identity: { status: 'signed-in', user: null, viewKey: 'identity-2', signal: new AbortController().signal },
    });
    target.dispatchEvent(new Event('nimi:state-change'));
    expect(getNimiScopeState()).toMatchObject({ hasActiveScope: true, clearPrivateOutput: true });
    target.snapshot = makeSignedInSnapshot({ identity: { status: 'signed-out' }, runtime: { status: 'disconnected' }, view: null });
    target.dispatchEvent(new Event('nimi:state-change'));
    expect(getNimiScopeState()).toMatchObject({ reason: 'signed-out', revocationLatched: false });
    dispose();
  });

  it('retries 503 during cold start and returns the Sample SQLite Database profile', async () => {
    let calls = 0;
    const mockFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: 'starting' }), { status: 503 });
      }
      return new Response(JSON.stringify({
        ready: true,
        sampleProfile: {
          id: 'Sample SQLite Database',
          displayName: 'Sample SQLite Database',
          sourceType: 'Sqlite3',
          database: 'whodb-sample',
          source: 'builtin',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const result = await ensureLocalSampleDatabaseSession({
      fetchImpl: mockFetch as unknown as typeof fetch,
      maxAttempts: 5,
      retryDelayMs: 1,
    });

    expect(calls).toBe(2);
    expect(result.ready).toBe(true);
    expect(result.profile).toEqual(buildSampleDatabaseLoginPayload());

    clearExplicitLogout();
    expect(hasExplicitlyLoggedOut()).toBe(false);
    markExplicitLogout();
    expect(hasExplicitlyLoggedOut()).toBe(true);
    clearExplicitLogout();
    expect(hasExplicitlyLoggedOut()).toBe(false);
  });
});
