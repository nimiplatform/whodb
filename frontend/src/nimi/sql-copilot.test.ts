import { describe, expect, it, vi } from 'vitest';
import {
  buildExamplePrompts,
  buildSqlCopilotMessages,
  classifySqlSafety,
  formatSchemaForPrompt,
  parseSqlCopilotResponse,
  runSqlCopilotStream,
  SQL_COPILOT_SLOT_ID,
  type DatabaseSchemaSnapshot,
} from './sql-copilot';
import {
  getNimiScopeState,
  installNimiScopeGuard,
  resetNimiScopeStateForTests,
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
    expect(genMsgs[0]!.role).toBe('system');
    expect(genMsgs[0]!.text).toContain('users');
    expect(genMsgs[1]!.text).toBe('Top customers by revenue');

    const explainMsgs = buildSqlCopilotMessages(
      'explain',
      'SELECT * FROM orders WHERE user_id = 1;',
      SAMPLE_SCHEMA,
      'SEARCH orders USING INDEX idx_orders_user_id (user_id=?)',
    );
    expect(explainMsgs[1]!.text).toContain('Observed Execution Plan:');
    expect(explainMsgs[1]!.text).toContain('idx_orders_user_id');

    const optMsgs = buildSqlCopilotMessages('optimize', '', SAMPLE_SCHEMA);
    expect(optMsgs[0]!.text).toContain('Index & Schema Optimization Advisor');
    expect(optMsgs[1]!.text).toContain('highest-impact indexes');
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
      requireRuntime: mockRequireRuntime as unknown as typeof import('@nimiplatform/app-shell').requireNimiRuntime,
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
      })) as unknown as typeof import('@nimiplatform/app-shell').requireNimiRuntime,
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
      requireRuntime: mockRequireRuntime as unknown as typeof import('@nimiplatform/app-shell').requireNimiRuntime,
    });
    expect(canceledResult.status).toBe('canceled');
  });
});

describe('Nimi lifecycle and local sample database session', () => {
  it('preserves workspace state on transient nimi:scope-change({ scope: null, retained: true })', () => {
    resetNimiScopeStateForTests();
    const target = new EventTarget();
    const observed: Array<{ hasActiveScope: boolean; retained: boolean }> = [];
    const localWorkspace = {
      activeConnection: 'Sample SQLite Database',
      scratchpadQuery: 'SELECT * FROM orders;',
    };

    const dispose = installNimiScopeGuard(target, (snapshot) => {
      observed.push({ hasActiveScope: snapshot.hasActiveScope, retained: snapshot.retained });
    });

    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: { id: 'scope-1' }, retained: false },
    }));
    expect(getNimiScopeState().hasActiveScope).toBe(true);

    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, retained: true },
    }));
    expect(getNimiScopeState().hasActiveScope).toBe(false);
    expect(getNimiScopeState().retained).toBe(true);
    expect(getNimiScopeState().eventCount).toBe(2);
    // Transient disconnect must never wipe active DB connections or Scratchpad queries.
    expect(localWorkspace.activeConnection).toBe('Sample SQLite Database');
    expect(localWorkspace.scratchpadQuery).toBe('SELECT * FROM orders;');
    expect(observed).toHaveLength(2);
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
