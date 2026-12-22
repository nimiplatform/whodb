import {
  isNimiConnectionRequiredResult,
  requireNimiRuntime,
  type NimiRequireRuntimeBlockedResult,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppTextMessage } from '@nimiplatform/sdk';

export const SQL_COPILOT_SLOT_ID = 'sql_copilot';

export type SqlCopilotMode = 'generate' | 'explain' | 'optimize';

export interface SchemaColumnSnapshot {
  readonly name: string;
  readonly type: string;
  readonly isPrimary?: boolean;
  readonly isForeignKey?: boolean;
  readonly referencedTable?: string | null;
  readonly referencedColumn?: string | null;
}

export interface SchemaTableSnapshot {
  readonly name: string;
  readonly kind?: string;
  readonly columns: readonly SchemaColumnSnapshot[];
}

export interface DatabaseSchemaSnapshot {
  readonly databaseType: string;
  readonly databaseName: string;
  readonly schemaName?: string;
  readonly tables: readonly SchemaTableSnapshot[];
}

export interface SqlSafetyAssessment {
  readonly isReadOnly: boolean;
  readonly isMutating: boolean;
  readonly statementKind: string;
}

export interface StagedSqlReviewPayload {
  readonly sql: string;
  readonly autoExecute: false;
  readonly requiresHumanReview: true;
  readonly safety: SqlSafetyAssessment;
}

export interface ParsedSqlCopilotResponse {
  readonly sql: string | null;
  readonly explanation: string;
  readonly indexSuggestions: readonly string[];
  readonly warnings: readonly string[];
  readonly safety: SqlSafetyAssessment | null;
}

export type SqlCopilotStreamRunResult =
  | {
      readonly status: 'completed';
      readonly text: string;
      readonly parsed: ParsedSqlCopilotResponse;
    }
  | {
      readonly status: 'canceled';
      readonly text: string;
    }
  | {
      readonly status: 'connection-required';
      readonly blocked: NimiRequireRuntimeBlockedResult;
    }
  | {
      readonly status: 'failed';
      readonly message: string;
      readonly text: string;
    };

export interface RunSqlCopilotStreamOptions {
  readonly mode: SqlCopilotMode;
  readonly promptText: string;
  readonly schema: DatabaseSchemaSnapshot;
  readonly queryPlanOutput?: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (accumulatedText: string) => void;
  readonly requireRuntime?: typeof requireNimiRuntime;
}

const READ_ONLY_LEADING_KEYWORDS = new Set([
  'SELECT',
  'WITH',
  'EXPLAIN',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'VALUES',
]);

const MUTATING_KEYWORDS_REGEX = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|MERGE|ATTACH|DETACH|VACUUM|REINDEX|GRANT|REVOKE)\b/iu;

function stripLeadingSqlComments(sql: string): string {
  let remaining = sql.trim();
  while (remaining.length > 0) {
    if (remaining.startsWith('--')) {
      const nl = remaining.indexOf('\n');
      remaining = nl === -1 ? '' : remaining.slice(nl + 1).trimStart();
    } else if (remaining.startsWith('/*')) {
      const end = remaining.indexOf('*/');
      remaining = end === -1 ? '' : remaining.slice(end + 2).trimStart();
    } else {
      break;
    }
  }
  return remaining;
}

function stripSqlStringsAndComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/gu, ' ')
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/'(?:''|[^'])*'/gu, "''")
    .replace(/"(?:""|[^"])*"/gu, '""');
}

export function stageSqlForHumanReview(rawSql: string): StagedSqlReviewPayload | null {
  const sql = rawSql.trim();
  if (!sql) {
    return null;
  }
  return Object.freeze({
    sql,
    autoExecute: false as const,
    requiresHumanReview: true as const,
    safety: classifySqlSafety(sql),
  });
}

export function classifySqlSafety(rawSql: string): SqlSafetyAssessment {
  const cleaned = stripLeadingSqlComments(rawSql);
  const firstTokenMatch = cleaned.match(/^([A-Za-z_]+)/u);
  const statementKind = firstTokenMatch?.[1]?.toUpperCase() ?? 'UNKNOWN';

  const sanitized = stripSqlStringsAndComments(cleaned);

  if (statementKind === 'PRAGMA') {
    const isMutatingPragma = sanitized.includes('=');
    return {
      isReadOnly: !isMutatingPragma,
      isMutating: isMutatingPragma,
      statementKind,
    };
  }

  // Multi-statement scripts or CTEs wrapping INSERT/UPDATE/DELETE must be classified as mutating.
  const statements = sanitized
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (statements.length > 1) {
    return {
      isReadOnly: false,
      isMutating: true,
      statementKind,
    };
  }

  if (MUTATING_KEYWORDS_REGEX.test(sanitized)) {
    return {
      isReadOnly: false,
      isMutating: true,
      statementKind,
    };
  }

  const isReadOnly = READ_ONLY_LEADING_KEYWORDS.has(statementKind);
  return {
    isReadOnly,
    isMutating: !isReadOnly,
    statementKind,
  };
}

export function formatSchemaForPrompt(snapshot: DatabaseSchemaSnapshot): string {
  const headerLines = [
    `Dialect: ${snapshot.databaseType || 'SQLite'}`,
    `Database: ${snapshot.databaseName || 'default'}`,
    ...(snapshot.schemaName ? [`Schema: ${snapshot.schemaName}`] : []),
  ];

  if (snapshot.tables.length === 0) {
    return `${headerLines.join('\n')}\nTables: (no tables discovered yet)`;
  }

  const tableLines = snapshot.tables.slice(0, 60).map((table) => {
    const cols = table.columns.slice(0, 40).map((col) => {
      const tags: string[] = [];
      if (col.isPrimary) tags.push('PK');
      if (col.isForeignKey && col.referencedTable) {
        tags.push(`FK->${col.referencedTable}${col.referencedColumn ? `.${col.referencedColumn}` : ''}`);
      } else if (col.isForeignKey) {
        tags.push('FK');
      }
      const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
      return `${col.name}: ${col.type || 'TEXT'}${suffix}`;
    });
    const kindLabel = table.kind && table.kind.toLowerCase() !== 'table' ? ` (${table.kind})` : '';
    return `- ${table.name}${kindLabel}: ${cols.length > 0 ? cols.join(', ') : '(columns not loaded)'}`;
  });

  return `${headerLines.join('\n')}\nTables:\n${tableLines.join('\n')}`;
}

export function buildSqlCopilotMessages(
  mode: SqlCopilotMode,
  promptText: string,
  schema: DatabaseSchemaSnapshot,
  queryPlanOutput?: string,
): NimiLocalAppTextMessage[] {
  const dialect = schema.databaseType || 'SQLite';
  const schemaContext = formatSchemaForPrompt(schema);

  if (mode === 'generate') {
    const systemText = [
      `You are the WhoDB AI SQL & Schema Copilot for ${dialect}.`,
      'Convert the user\'s question into a single accurate, runnable SQL query strictly grounded in the connected database schema below.',
      'Rules:',
      '- Use ONLY table and column names that exist in the provided schema.',
      `- Write valid ${dialect} SQL syntax.`,
      '- Prefer read-only SELECT queries unless the user explicitly asks to modify data or schema.',
      '- Return your response as a concise explanation followed by a fenced ```sql ... ``` code block containing ONLY the runnable query.',
      '',
      'Connected Database Schema:',
      schemaContext,
    ].join('\n');

    return [
      { role: 'system', text: systemText },
      { role: 'user', text: promptText.trim() },
    ];
  }

  if (mode === 'explain') {
    const systemText = [
      `You are the WhoDB AI SQL & Schema Copilot for ${dialect}.`,
      'Explain the user\'s SQL query clearly, interpret its execution plan and join/filter costs against the connected schema, and suggest an improved query if applicable.',
      '- Cover: (1) What the query returns, (2) Execution path & scan/join hotspots, (3) Practical optimization tips.',
      '- If you propose an improved SQL query or EXPLAIN statement, include it in a fenced ```sql ... ``` code block.',
      '',
      'Connected Database Schema:',
      schemaContext,
    ].join('\n');

    const userParts = [
      'SQL Query to explain:',
      promptText.trim(),
    ];
    if (queryPlanOutput && queryPlanOutput.trim().length > 0) {
      userParts.push('', 'Observed Execution Plan:', queryPlanOutput.trim());
    }

    return [
      { role: 'system', text: systemText },
      { role: 'user', text: userParts.join('\n') },
    ];
  }

  const systemText = [
    `You are the WhoDB AI SQL & Schema Copilot acting as an Index & Schema Optimization Advisor for ${dialect}.`,
    'Inspect the connected tables, columns, primary/foreign keys, and any query provided by the user.',
    '- Identify high-value missing indexes, composite index ordering opportunities, or schema improvements.',
    '- Include concrete `CREATE INDEX IF NOT EXISTS ...;` SQL statements inside a fenced ```sql ... ``` block when recommending indexes.',
    '- Explain the read speedup vs write overhead briefly.',
    '',
    'Connected Database Schema:',
    schemaContext,
  ].join('\n');

  return [
    { role: 'system', text: systemText },
    {
      role: 'user',
      text: promptText.trim() || 'Review the connected schema and recommend the highest-impact indexes and schema improvements.',
    },
  ];
}

function tryParseJsonPayload(rawText: string): {
  sql?: string;
  explanation?: string;
  indexSuggestions?: string[];
  warnings?: string[];
} | null {
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/iu);
  const candidate = (fenceMatch?.[1] ?? trimmed).trim();
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) {
    return null;
  }
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const sql = typeof parsed.sql === 'string' && parsed.sql.trim() ? parsed.sql.trim() : undefined;
    const explanation = typeof parsed.explanation === 'string' ? parsed.explanation.trim() : undefined;
    const indexSuggestions = Array.isArray(parsed.indexSuggestions)
      ? parsed.indexSuggestions.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined;
    const warnings = Array.isArray(parsed.warnings)
      ? parsed.warnings.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined;
    if (!sql && !explanation) {
      return null;
    }
    return { sql, explanation, indexSuggestions, warnings };
  } catch {
    return null;
  }
}

export function extractSqlBlocks(rawText: string): string[] {
  const blocks: string[] = [];
  const fencedRegex = /```(?:sql|sqlite|postgresql|postgres|mysql)?\s*\n([\s\S]*?)```/giu;
  let match: RegExpExecArray | null;
  while ((match = fencedRegex.exec(rawText)) !== null) {
    const block = match[1]?.trim();
    if (block) {
      blocks.push(block);
    }
  }
  return blocks;
}

export function parseSqlCopilotResponse(
  rawText: string,
  mode: SqlCopilotMode,
): ParsedSqlCopilotResponse {
  const trimmed = rawText.trim();
  const jsonPayload = tryParseJsonPayload(trimmed);

  let sql: string | null = jsonPayload?.sql ?? null;
  let explanation = jsonPayload?.explanation ?? '';
  const indexSuggestions: string[] = [...(jsonPayload?.indexSuggestions ?? [])];
  const warnings: string[] = [...(jsonPayload?.warnings ?? [])];

  if (!sql) {
    const blocks = extractSqlBlocks(trimmed);
    if (blocks.length > 0) {
      sql = blocks[0] ?? null;
      for (const block of blocks) {
        const idxMatches = block.match(/CREATE\s+(?:UNIQUE\s+)?INDEX[\s\S]*?;/giu);
        if (idxMatches) {
          for (const stmt of idxMatches) {
            const clean = stmt.trim();
            if (clean && !indexSuggestions.includes(clean)) {
              indexSuggestions.push(clean);
            }
          }
        }
      }
      explanation = trimmed
        .replace(/```(?:sql|sqlite|postgresql|postgres|mysql)?\s*\n[\s\S]*?```/giu, '')
        .trim();
    } else if (/^(?:SELECT|WITH|EXPLAIN|PRAGMA|SHOW|DESCRIBE|CREATE|INSERT|UPDATE|DELETE|ALTER)\b/iu.test(trimmed)) {
      sql = trimmed;
      explanation = '';
    } else {
      explanation = trimmed;
    }
  }

  if (sql && indexSuggestions.length === 0 && mode === 'optimize') {
    const idxMatches = sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX[\s\S]*?(?:;|$)/giu);
    if (idxMatches) {
      for (const stmt of idxMatches) {
        const clean = stmt.trim();
        if (clean) {
          indexSuggestions.push(clean);
        }
      }
    }
  }

  const safety = sql ? classifySqlSafety(sql) : null;
  if (safety?.isMutating && !warnings.some((w) => w.toLowerCase().includes('modif'))) {
    warnings.push('This SQL modifies data or schema. Review it in Scratchpad before executing.');
  }

  return {
    sql,
    explanation,
    indexSuggestions,
    warnings,
    safety,
  };
}

export function buildExamplePrompts(
  mode: SqlCopilotMode,
  schema: DatabaseSchemaSnapshot,
): readonly string[] {
  const tableNames = new Set(schema.tables.map((t) => t.name.toLowerCase()));
  const hasEcommerceSample = tableNames.has('users')
    && tableNames.has('orders')
    && tableNames.has('products');

  if (mode === 'generate') {
    if (hasEcommerceSample) {
      return [
        'Show top customers by total completed order revenue',
        'List products with their total quantity sold and remaining stock',
        'Find all pending orders with customer email and payment method',
      ];
    }
    const firstTable = schema.tables[0]?.name;
    return firstTable
      ? [
          `Show the 20 most recent rows from ${firstTable}`,
          `Count rows grouped by key columns in ${firstTable}`,
          'Summarize row counts across the main tables in this database',
        ]
      : [
          'List all tables and views in this database',
          'Show row counts for the largest tables',
        ];
  }

  if (mode === 'explain') {
    if (hasEcommerceSample) {
      return [
        'SELECT u.username, COUNT(o.id) AS order_count, SUM(o.total_amount) AS revenue FROM users u JOIN orders o ON o.user_id = u.id WHERE o.status = \'completed\' GROUP BY u.id ORDER BY revenue DESC;',
        'SELECT p.name, SUM(oi.quantity) AS units_sold FROM products p LEFT JOIN order_items oi ON oi.product_id = p.id GROUP BY p.id;',
      ];
    }
    return [
      'EXPLAIN QUERY PLAN SELECT * FROM ...',
    ];
  }

  if (hasEcommerceSample) {
    return [
      'Audit indexes across orders, order_items, products, and payments for reporting queries',
      'Suggest composite indexes to speed up filtering orders by status and order_date',
    ];
  }

  return [
    'Suggest the highest-impact indexes for foreign keys and frequent filter columns',
    'Review the connected schema for normalization and query performance improvements',
  ];
}

export async function runSqlCopilotStream(
  options: RunSqlCopilotStreamOptions,
): Promise<SqlCopilotStreamRunResult> {
  const requireRuntime = options.requireRuntime ?? requireNimiRuntime;
  const runtimeResult = await requireRuntime({
    feature: 'AI SQL & Schema Copilot',
    action: 'ai',
    slotId: SQL_COPILOT_SLOT_ID,
  });

  if (isNimiConnectionRequiredResult(runtimeResult)) {
    return {
      status: 'connection-required',
      blocked: runtimeResult,
    };
  }

  if (!runtimeResult.ok) {
    return {
      status: 'failed',
      message: 'Nimi Runtime is unavailable.',
      text: '',
    };
  }

  const { scope } = runtimeResult;
  const messages = buildSqlCopilotMessages(
    options.mode,
    options.promptText,
    options.schema,
    options.queryPlanOutput,
  );

  if (options.signal?.aborted || scope.signal.aborted) {
    return { status: 'canceled', text: '' };
  }

  const stream = await scope.client.ai.text.streamTurn({
    selection: { slotId: SQL_COPILOT_SLOT_ID },
    messages,
    temperature: options.mode === 'generate' ? 0.15 : 0.3,
    maxTokens: 1400,
  });

  let accumulated = '';
  let canceled = false;

  const cancelStream = (): void => {
    if (canceled) return;
    canceled = true;
    void Promise.resolve(stream.cancel()).catch(() => undefined);
  };

  options.signal?.addEventListener('abort', cancelStream, { once: true });
  scope.signal.addEventListener('abort', cancelStream, { once: true });

  try {
    for await (const event of stream) {
      if (canceled || options.signal?.aborted || scope.signal.aborted) {
        cancelStream();
        return { status: 'canceled', text: accumulated };
      }

      if (event.type === 'delta') {
        accumulated += event.text;
        options.onDelta?.(accumulated);
      } else if (event.type === 'failed') {
        return {
          status: 'failed',
          message: event.actionHint || event.reasonCode || 'AI generation failed.',
          text: accumulated,
        };
      } else if (event.type === 'completed') {
        break;
      }
    }

    if (canceled || options.signal?.aborted || scope.signal.aborted) {
      return { status: 'canceled', text: accumulated };
    }

    const parsed = parseSqlCopilotResponse(accumulated, options.mode);
    return {
      status: 'completed',
      text: accumulated,
      parsed,
    };
  } catch (error) {
    if (canceled || options.signal?.aborted || scope.signal.aborted) {
      return { status: 'canceled', text: accumulated };
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : 'AI request failed.',
      text: accumulated,
    };
  } finally {
    options.signal?.removeEventListener('abort', cancelStream);
    scope.signal.removeEventListener('abort', cancelStream);
  }
}
