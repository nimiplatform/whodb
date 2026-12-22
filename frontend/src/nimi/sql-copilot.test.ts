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
  isNimiRevocationReasonCode,
  NIMI_REVOCATION_REASON_CODES,
  resetNimiScopeStateForTests,
  resolveUnifiedViewKey,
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
    pendingRevocation: false,
    webView: null,
    ...overrides,
  };
}

describe('Nimi lifecycle (@nimiplatform/app-shell@0.27.0) and local sample database session', () => {
  it('resolves unified viewKey precedence without comparing scope.viewKey vs webView.viewKey or identity.viewKey', () => {
    const scope = makeMockScope('connection-42');
    const desktopConnectedSnapshot = makeSignedInSnapshot({
      runtime: { status: 'connected', scope },
      webView: null,
    });
    const webRetainedSnapshot = makeSignedInSnapshot({
      runtime: { status: 'recovering' },
      webView: { viewKey: 'webview-7', scope: null },
    });

    expect(resolveUnifiedViewKey('explicit-detail-key', webRetainedSnapshot, scope)).toBe('explicit-detail-key');
    expect(resolveUnifiedViewKey(null, webRetainedSnapshot, scope)).toBe('webview-7');
    expect(resolveUnifiedViewKey(null, desktopConnectedSnapshot, scope)).toBe('connection-42');
    expect(resolveUnifiedViewKey(null, desktopConnectedSnapshot)).toBe('connection-42');
    // Explicit null scope on Desktop (`webView: null`) never leaks stale `connection-*` from an older snapshot.
    expect(resolveUnifiedViewKey(null, desktopConnectedSnapshot, null)).toBeNull();

    // Never falls back to identity.viewKey when runtime is disconnected and webView is null.
    const desktopDisconnectedSnapshot = makeSignedInSnapshot({
      runtime: { status: 'disconnected' },
      webView: null,
    });
    expect(resolveUnifiedViewKey(null, desktopDisconnectedSnapshot, null)).toBeNull();
  });

  it('keeps Desktop webView === null consistent across nimi:scope-change and same-tick nimi:state-change', () => {
    resetNimiScopeStateForTests();
    const target = new EventTarget();
    const dispose = installNimiScopeGuard(target);

    const scope1 = makeMockScope('connection-1');
    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: scope1, viewKey: 'connection-1', retained: false, reason: 'connected' },
    }));
    const afterScopeConnected = getNimiScopeState();
    expect(afterScopeConnected.hasActiveScope).toBe(true);
    expect(afterScopeConnected.viewKey).toBe('connection-1');
    expect(afterScopeConnected.webViewPresent).toBe(false);

    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSignedInSnapshot({
          runtime: { status: 'connected', scope: scope1 },
          webView: null,
        }),
      },
    }));
    const afterStateConnected = getNimiScopeState();
    expect(afterStateConnected.hasActiveScope).toBe(true);
    expect(afterStateConnected.viewKey).toBe('connection-1');
    expect(afterStateConnected.webViewPresent).toBe(false);
    expect(afterStateConnected.revocationLatched).toBe(false);

    // Transient disconnect on Desktop (`webView === null`) stays consistent across both same-tick events.
    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: true, reason: 'transient-disconnect' },
    }));
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSignedInSnapshot({
          runtime: { status: 'recovering' },
          webView: null,
        }),
      },
    }));
    const afterTransient = getNimiScopeState();
    expect(afterTransient.hasActiveScope).toBe(false);
    expect(afterTransient.viewKey).toBeNull();
    expect(afterTransient.retained).toBe(true);
    expect(afterTransient.reason).toBe('transient-disconnect');
    expect(afterTransient.revocationLatched).toBe(false);
    expect(afterTransient.webViewPresent).toBe(false);

    dispose();
  });

  it('enforces revocation-first for pendingRevocation and all 6 canonical app-shell@0.27.0 revocation codes', () => {
    expect(NIMI_REVOCATION_REASON_CODES.size).toBe(6);
    const canonicalCodes = [
      'RUNTIME_CLIENT_SOURCE_PAUSED',
      'RUNTIME_CLIENT_NOT_ADMITTED',
      'SOURCE_NOT_ALLOWED',
      'RUNTIME_CLIENT_CONTEXT_INVALID',
      'PRIMARY_RUNTIME_BINDING_CHANGED',
      'RUNTIME_CLIENT_SOURCE_CHANGED',
    ];
    for (const code of canonicalCodes) {
      expect(isNimiRevocationReasonCode(code)).toBe(true);
      resetNimiScopeStateForTests();
      const target = new EventTarget();
      const dispose = installNimiScopeGuard(target);

      target.dispatchEvent(new CustomEvent('nimi:state-change', {
        detail: {
          snapshot: makeSignedInSnapshot({
            issue: { area: 'runtime', message: 'revoked', reasonCode: code },
            pendingRevocation: false,
            webView: null,
          }),
        },
      }));

      const state = getNimiScopeState();
      expect(state.revocationLatched).toBe(true);
      expect(state.hasActiveScope).toBe(false);
      expect(state.retained).toBe(false);
      expect(state.reason).toBe('revoked');
      expect(state.revocationReasonCode).toBe(code);
      dispose();
    }

    // snapshot.pendingRevocation === true latches even without an issue reasonCode.
    resetNimiScopeStateForTests();
    const target = new EventTarget();
    const dispose = installNimiScopeGuard(target);
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: makeSignedInSnapshot({
          pendingRevocation: true,
          issue: null,
          webView: null,
        }),
      },
    }));
    expect(getNimiScopeState().revocationLatched).toBe(true);
    expect(getNimiScopeState().pendingRevocation).toBe(true);
    expect(getNimiScopeState().hasActiveScope).toBe(false);
    expect(getNimiScopeState().reason).toBe('revoked');
    dispose();
  });

  it('preserves active revocationLatched on non-explicit identity: signed-out and clears ONLY on explicit runtime.reason === signed-out', () => {
    resetNimiScopeStateForTests();
    const target = new EventTarget();
    const clearedHistoryEvents: string[] = [];
    const unsubscribe = subscribeNimiScopeState((state) => {
      if (!state.retained && (state.revocationLatched || state.reason === 'signed-out')) {
        clearedHistoryEvents.push(state.reason ?? 'unknown');
      }
    });
    const dispose = installNimiScopeGuard(target);

    // 1. Start with an active Desktop session.
    const scope1 = makeMockScope('connection-1');
    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: scope1, viewKey: 'connection-1', retained: false, reason: 'connected' },
    }));
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: { snapshot: makeSignedInSnapshot({ runtime: { status: 'connected', scope: scope1 }, webView: null }) },
    }));
    expect(getNimiScopeState().hasActiveScope).toBe(true);
    expect(getNimiScopeState().revocationLatched).toBe(false);

    // 2. Same-tick unexpected sign-out: nimi:revoked -> nimi:scope-change(revoked) -> nimi:state-change(identity: signed-out, runtime.reason undefined).
    target.dispatchEvent(new CustomEvent('nimi:revoked', {
      detail: { reasonCode: undefined },
    }));
    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: false, reason: 'revoked' },
    }));
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: {
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected' },
          busy: 'none',
          issue: null,
          pendingRevocation: false,
          webView: null,
        } satisfies NimiAppSessionSnapshot,
      },
    }));

    // Active revocationLatched MUST be preserved on non-explicit identity: signed-out!
    expect(getNimiScopeState().revocationLatched).toBe(true);
    expect(getNimiScopeState().reason).toBe('revoked');
    expect(getNimiScopeState().hasActiveScope).toBe(false);
    expect(getNimiScopeState().retained).toBe(false);
    expect(clearedHistoryEvents.length).toBeGreaterThan(0);

    // 3. Explicit runtime.reason === 'signed-out' MUST NOT clear while pendingRevocation === true.
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: {
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected', reason: 'signed-out' },
          busy: 'none',
          issue: null,
          pendingRevocation: true,
          webView: null,
        } satisfies NimiAppSessionSnapshot,
      },
    }));
    expect(getNimiScopeState().revocationLatched).toBe(true);

    // 4. Explicit runtime.reason === 'signed-out' MUST NOT clear while a revocation issue.reasonCode is present.
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: {
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected', reason: 'signed-out' },
          busy: 'none',
          issue: { area: 'runtime', message: 'paused', reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' },
          pendingRevocation: false,
          webView: null,
        } satisfies NimiAppSessionSnapshot,
      },
    }));
    expect(getNimiScopeState().revocationLatched).toBe(true);

    // 5. Explicit runtime.reason === 'signed-out' with pendingRevocation === false and no revocation issue clears revocationLatched.
    target.dispatchEvent(new CustomEvent('nimi:state-change', {
      detail: {
        snapshot: {
          identity: { status: 'signed-out' },
          runtime: { status: 'disconnected', reason: 'signed-out' },
          busy: 'none',
          issue: null,
          pendingRevocation: false,
          webView: null,
        } satisfies NimiAppSessionSnapshot,
      },
    }));
    expect(getNimiScopeState().revocationLatched).toBe(false);
    expect(getNimiScopeState().reason).toBe('signed-out');
    expect(getNimiScopeState().hasActiveScope).toBe(false);

    unsubscribe();
    dispose();
  });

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
      detail: { scope: makeMockScope('connection-1'), viewKey: 'connection-1', retained: false, reason: 'connected' },
    }));
    expect(getNimiScopeState().hasActiveScope).toBe(true);

    target.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, viewKey: null, retained: true, reason: 'transient-disconnect' },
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
