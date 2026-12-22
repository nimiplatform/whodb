import { useQuery } from '@apollo/client/react';
import {
  Badge,
  Button,
  Card,
  CopyButton,
  Tabs,
  TabsList,
  TabsTrigger,
  toast,
  IconAi as SparklesIcon,
  IconXCircle as StopIcon,
  IconTable as TableIcon,
  IconTerminal as TerminalIcon,
} from '@clidey/ux';
import {
  GetColumnsBatchDocument,
  GetStorageUnitsDocument,
} from '@graphql';
import { type FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { InternalRoutes } from '../config/routes';
import { useSourceContract } from '../hooks/useSourceContract';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import { ScratchpadActions } from '../store/scratchpad';
import { buildSourceParentRef } from '../utils/source-refs';
import { subscribeNimiScopeState } from './scope-guard';
import {
  buildExamplePrompts,
  type DatabaseSchemaSnapshot,
  type ParsedSqlCopilotResponse,
  runSqlCopilotStream,
  SQL_COPILOT_SLOT_ID,
  type SqlCopilotMode,
  stageSqlForHumanReview,
} from './sql-copilot';

export interface NimiSqlCopilotPanelProps {
  /** Optional active SQL from Scratchpad to seed Explain / Optimize modes. */
  readonly activeSql?: string;
  /**
   * Optional handler invoked when staging AI-generated SQL inside an already-open
   * Scratchpad for explicit human review. Must never auto-execute the SQL.
   */
  readonly onStageInScratchpad?: (sql: string) => void;
  /** Compact drawer layout when embedded inside a Scratchpad Sheet. */
  readonly compact?: boolean;
}

interface CopilotHistoryEntry {
  readonly id: string;
  readonly mode: SqlCopilotMode;
  readonly prompt: string;
  readonly rawText: string;
  readonly parsed: ParsedSqlCopilotResponse;
}

export const NimiSqlCopilotPanel: FC<NimiSqlCopilotPanelProps> = ({
  activeSql,
  onStageInScratchpad,
  compact = false,
}) => {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const current = useAppSelector((state) => state.auth.current);
  const schemaName = useAppSelector((state) => state.database.schema);
  const { item } = useSourceContract(current?.Type);
  const parentRef = useMemo(
    () => buildSourceParentRef(item, current, schemaName),
    [item, current, schemaName],
  );

  const { data: sourceObjects, loading: objectsLoading } = useQuery(GetStorageUnitsDocument, {
    variables: { parent: parentRef },
    skip: !item || !current,
  });

  const tableUnits = useMemo(
    () => (sourceObjects?.StorageUnit ?? []).slice(0, 50),
    [sourceObjects],
  );

  const { data: columnsBatch } = useQuery(GetColumnsBatchDocument, {
    variables: { refs: tableUnits.map((u) => u.Ref) },
    skip: tableUnits.length === 0,
  });

  const schemaSnapshot = useMemo<DatabaseSchemaSnapshot>(() => {
    const batch = columnsBatch?.ColumnsBatch ?? [];
    const tables = tableUnits.map((unit) => {
      const unitKey = unit.Ref.Path.join('.');
      const matched = batch.find((entry) => entry.StorageUnit.Path.join('.') === unitKey);
      return {
        name: unit.Name,
        kind: unit.Kind,
        columns: (matched?.Columns ?? []).map((col) => ({
          name: col.Name,
          type: col.Type,
          isPrimary: col.IsPrimary,
          isForeignKey: col.IsForeignKey,
          referencedTable: col.ReferencedTable,
          referencedColumn: col.ReferencedColumn,
        })),
      };
    });

    const databaseType = current?.Type && current.Type.length > 0 ? current.Type : 'Sqlite3';
    const databaseName = (current?.Database && current.Database.length > 0 ? current.Database : null)
      ?? (current?.DisplayName && current.DisplayName.length > 0 ? current.DisplayName : null)
      ?? 'whodb-sample';
    return {
      databaseType,
      databaseName,
      schemaName: schemaName || undefined,
      tables,
    };
  }, [columnsBatch, current?.Database, current?.DisplayName, current?.Type, schemaName, tableUnits]);

  const [mode, setMode] = useState<SqlCopilotMode>('generate');
  const [prompt, setPrompt] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [connectionHint, setConnectionHint] = useState('');
  const [showSchemaPreview, setShowSchemaPreview] = useState(false);
  const [history, setHistory] = useState<CopilotHistoryEntry[]>([]);

  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    abortControllerRef.current?.abort();
  }, []);

  // Clear Nimi-account-scoped AI responses on non-retained sign-out / revocation,
  // while preserving local prompt drafts and database connections on transient disconnects.
  useEffect(() => {
    return subscribeNimiScopeState((scopeState) => {
      if (!scopeState.retained && (scopeState.revocationLatched || scopeState.reason === 'signed-out')) {
        abortControllerRef.current?.abort();
        abortControllerRef.current = null;
        setStreaming(false);
        setStreamText('');
        setHistory([]);
      }
    });
  }, []);

  const examples = useMemo(
    () => buildExamplePrompts(mode, schemaSnapshot),
    [mode, schemaSnapshot],
  );

  const handleModeChange = useCallback((nextMode: string) => {
    if (streaming) return;
    const typed = nextMode as SqlCopilotMode;
    setMode(typed);
    setErrorMessage('');
    setConnectionHint('');
    if (typed === 'explain' && activeSql?.trim() && !prompt.trim()) {
      setPrompt(activeSql.trim());
    }
  }, [activeSql, prompt, streaming]);

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);

  const handleStageInScratchpad = useCallback((rawSql: string) => {
    const staged = stageSqlForHumanReview(rawSql);
    if (!staged) return;

    if (onStageInScratchpad) {
      onStageInScratchpad(staged.sql);
      return;
    }

    dispatch(ScratchpadActions.addPage({
      name: 'AI Query (Review)',
      initialQuery: staged.sql,
    }));
    void navigate(InternalRoutes.RawExecute.path, {
      state: {
        initialQuery: staged.sql,
        targetPage: 'new',
      },
    });
  }, [dispatch, navigate, onStageInScratchpad]);

  const handleGenerate = useCallback(async (overridePrompt?: string) => {
    if (streaming) return;
    const effectivePrompt = (overridePrompt ?? prompt).trim()
      || (mode === 'optimize' ? examples[0] ?? '' : '');

    if (!effectivePrompt) {
      setErrorMessage(
        mode === 'explain'
          ? 'Paste a SQL query to explain.'
          : 'Enter a natural-language question about your database.',
      );
      return;
    }

    setErrorMessage('');
    setConnectionHint('');
    setStreamText('');
    setStreaming(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const result = await runSqlCopilotStream({
      mode,
      promptText: effectivePrompt,
      schema: schemaSnapshot,
      signal: controller.signal,
      onDelta: (accumulated) => {
        setStreamText(accumulated);
      },
    });

    abortControllerRef.current = null;
    setStreaming(false);

    if (result.status === 'connection-required') {
      setConnectionHint(
        'Connect or select a model in Nimi to run AI SQL & Schema Copilot. Your prompt and database connection are preserved.',
      );
      return;
    }

    if (result.status === 'failed') {
      setErrorMessage(result.message);
      return;
    }

    if (result.status === 'canceled') {
      return;
    }

    const entry: CopilotHistoryEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      mode,
      prompt: effectivePrompt,
      rawText: result.text,
      parsed: result.parsed,
    };

    setHistory((prev) => [entry, ...prev]);
    setStreamText('');
    if (overridePrompt) {
      setPrompt(overridePrompt);
    }
  }, [examples, mode, prompt, schemaSnapshot, streaming]);

  return (
    <div
      className={compact ? 'flex flex-col h-full gap-4 p-1' : 'flex flex-col w-full max-w-4xl mx-auto gap-5 py-2'}
      data-testid="nimi-sql-copilot-panel"
    >
      {/* Header with on-demand <nimi-model-pill> */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <SparklesIcon className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-semibold tracking-tight leading-tight">
              AI SQL &amp; Schema Copilot
            </h2>
            <p className="text-xs text-muted-foreground truncate">
              {schemaSnapshot.databaseType} · {schemaSnapshot.databaseName}
              {' · '}
              {objectsLoading ? 'Loading schema…' : `${schemaSnapshot.tables.length} objects`}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2" data-testid="nimi-copilot-model-slot">
          <nimi-model-pill slot-id={SQL_COPILOT_SLOT_ID} />
        </div>
      </div>

      {/* Mode Tabs + Schema Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs value={mode} onValueChange={handleModeChange}>
          <TabsList data-testid="nimi-copilot-mode-tabs">
            <TabsTrigger value="generate" data-testid="nimi-copilot-tab-generate">
              Natural Language → SQL
            </TabsTrigger>
            <TabsTrigger value="explain" data-testid="nimi-copilot-tab-explain">
              Explain Query
            </TabsTrigger>
            <TabsTrigger value="optimize" data-testid="nimi-copilot-tab-optimize">
              Index Advisor
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => { setShowSchemaPreview((prev) => !prev); }}
          data-testid="nimi-copilot-toggle-schema"
        >
          <TableIcon className="h-4 w-4 mr-1.5" />
          {showSchemaPreview ? 'Hide Schema' : `Schema (${schemaSnapshot.tables.length})`}
        </Button>
      </div>

      {/* Optional live schema context preview */}
      {showSchemaPreview && (
        <Card className="p-3 bg-muted/40" data-testid="nimi-copilot-schema-preview">
          <div className="flex flex-wrap gap-2">
            {schemaSnapshot.tables.length === 0 ? (
              <span className="text-xs text-muted-foreground">No tables detected in the current connection.</span>
            ) : (
              schemaSnapshot.tables.map((table) => (
                <div
                  key={table.name}
                  className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                >
                  <div className="font-semibold text-foreground">{table.name}</div>
                  {table.columns.length > 0 && (
                    <div className="text-[11px] text-muted-foreground mt-0.5">
                      {table.columns.slice(0, 6).map((c) => c.name).join(', ')}
                      {table.columns.length > 6 ? ` +${table.columns.length - 6}` : ''}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </Card>
      )}

      {/* Prompt Input Card */}
      <Card className="p-4 flex flex-col gap-3">
        <label htmlFor="nimi-copilot-prompt" className="text-xs font-medium text-muted-foreground">
          {mode === 'generate'
            ? 'Ask a question in plain language — Copilot drafts schema-aware SQL for your explicit review'
            : mode === 'explain'
              ? 'Paste a SQL query to explain its logic, joins, and query plan'
              : 'Describe a workload or leave blank to audit indexes across the connected schema'}
        </label>
        <textarea
          id="nimi-copilot-prompt"
          data-testid="nimi-copilot-prompt-input"
          value={prompt}
          onChange={(event) => { setPrompt(event.target.value); }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              void handleGenerate();
            }
          }}
          rows={mode === 'explain' ? 4 : 3}
          placeholder={examples[0] ?? 'Ask about your connected database...'}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-ring resize-y"
          disabled={streaming}
        />

        {/* Example quick-prompt chips */}
        <div className="flex flex-wrap gap-1.5" data-testid="nimi-copilot-examples">
          {examples.map((example, index) => (
            <button
              key={example}
              type="button"
              disabled={streaming}
              onClick={() => { setPrompt(example); }}
              data-testid={`nimi-copilot-example-${index}`}
              className="rounded-full border border-border bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors text-left truncate max-w-full cursor-pointer"
            >
              {example}
            </button>
          ))}
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-muted-foreground">
            Powered by Nimi Runtime · AI SQL is staged for explicit human review only and is never executed automatically
          </span>
          <div className="flex items-center gap-2">
            {mode === 'explain' && activeSql?.trim() && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={streaming}
                onClick={() => { setPrompt(activeSql.trim()); }}
                data-testid="nimi-copilot-use-active-sql"
              >
                Use Scratchpad SQL
              </Button>
            )}
            {streaming ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={handleStop}
                data-testid="nimi-copilot-stop"
              >
                <StopIcon className="h-4 w-4 mr-1.5" />
                Stop
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={() => { void handleGenerate(); }}
                data-testid="nimi-copilot-submit"
              >
                <SparklesIcon className="h-4 w-4 mr-1.5" />
                {mode === 'generate'
                  ? 'Generate SQL'
                  : mode === 'explain'
                    ? 'Explain Query'
                    : 'Analyze Schema'}
              </Button>
            )}
          </div>
        </div>
      </Card>

      {/* Notices & Errors */}
      {connectionHint && (
        <div
          className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-sm text-foreground"
          role="status"
          data-testid="nimi-copilot-connection-hint"
        >
          {connectionHint}
        </div>
      )}

      {errorMessage && (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          role="alert"
          data-testid="nimi-copilot-error"
        >
          {errorMessage}
        </div>
      )}

      {/* Live streaming preview */}
      {streaming && (
        <Card className="p-4 border-primary/30" data-testid="nimi-copilot-streaming">
          <div className="flex items-center gap-2 text-xs font-medium text-primary mb-2">
            <SparklesIcon className="h-3.5 w-3.5 animate-pulse" />
            Generating response…
          </div>
          <pre className="text-xs font-mono whitespace-pre-wrap break-words text-foreground/90">
            {streamText || 'Waiting for model tokens…'}
          </pre>
        </Card>
      )}

      {/* Completed results */}
      <div className="flex flex-col gap-4" data-testid="nimi-copilot-results">
        {history.map((entry) => {
          const generatedSql = entry.parsed.sql;
          return (
          <Card key={entry.id} className="p-4 flex flex-col gap-3" data-testid="nimi-copilot-result-card">
            <div className="flex items-start justify-between gap-2">
              <div className="text-xs font-medium text-muted-foreground">
                {entry.prompt}
              </div>
              <Badge variant="secondary" className="shrink-0">
                {entry.mode === 'generate'
                  ? 'SQL'
                  : entry.mode === 'explain'
                    ? 'Explain'
                    : 'Index Advisor'}
              </Badge>
            </div>

            {generatedSql && (
              <div className="rounded-md border border-border bg-muted/40 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-border bg-muted/60">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      SQL Draft
                    </span>
                    {entry.parsed.safety && (
                      <Badge
                        variant={entry.parsed.safety.isReadOnly ? 'secondary' : 'destructive'}
                        data-testid="nimi-copilot-sql-safety-badge"
                      >
                        {entry.parsed.safety.isReadOnly
                          ? 'Read-only · review before running'
                          : 'Mutating · review before running'}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <CopyButton text={generatedSql} />
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        handleStageInScratchpad(generatedSql);
                        toast.success('Staged SQL in Scratchpad for explicit review');
                      }}
                      data-testid="nimi-copilot-stage-in-scratchpad"
                    >
                      <TerminalIcon className="h-3.5 w-3.5 mr-1.5" />
                      Stage in Scratchpad
                    </Button>
                  </div>
                </div>
                <pre
                  className="p-3 text-xs font-mono overflow-x-auto whitespace-pre-wrap"
                  data-testid="nimi-copilot-sql-output"
                >
                  <code>{generatedSql}</code>
                </pre>
                <div
                  className="px-3 py-1.5 border-t border-border/70 bg-muted/30 text-[11px] text-muted-foreground"
                  data-testid="nimi-copilot-review-notice"
                >
                  Review only: AI-generated SQL is never executed automatically. Inspect and run manually in Scratchpad.
                </div>
              </div>
            )}

            {entry.parsed.warnings.length > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
                {entry.parsed.warnings.join(' ')}
              </div>
            )}

            {entry.parsed.explanation && (
              <div
                className="text-sm leading-relaxed whitespace-pre-wrap text-foreground/90"
                data-testid="nimi-copilot-explanation"
              >
                {entry.parsed.explanation}
              </div>
            )}
          </Card>
          );
        })}
      </div>
    </div>
  );
};
