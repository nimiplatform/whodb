import type { SourceLoginPayload } from '../store/auth';

export const DEFAULT_SAMPLE_PROFILE_ID = 'Sample SQLite Database';
export const DEFAULT_SAMPLE_DATABASE_NAME = 'whodb-sample';

const EXPLICIT_LOGOUT_STORAGE_KEY = 'whodb.nimi.explicitLogout';

export interface NimiBootstrapPayload {
  readonly ready?: boolean;
  readonly sampleProfile?: {
    readonly id?: string;
    readonly displayName?: string;
    readonly sourceType?: string;
    readonly database?: string;
    readonly source?: string;
  };
}

export interface EnsureSampleDatabaseSessionOptions {
  readonly fetchImpl?: typeof fetch;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}

export interface EnsureSampleDatabaseSessionResult {
  readonly ready: boolean;
  readonly profile?: SourceLoginPayload;
}

let inMemoryExplicitLogout = false;
let inFlightBootstrap: Promise<EnsureSampleDatabaseSessionResult> | null = null;

export function markExplicitLogout(): void {
  inMemoryExplicitLogout = true;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(EXPLICIT_LOGOUT_STORAGE_KEY, '1');
    }
  } catch {
    // Ignore storage unavailability; in-memory flag remains active.
  }
}

export function clearExplicitLogout(): void {
  inMemoryExplicitLogout = false;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(EXPLICIT_LOGOUT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage unavailability.
  }
}

export function hasExplicitlyLoggedOut(): boolean {
  if (inMemoryExplicitLogout) {
    return true;
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      return sessionStorage.getItem(EXPLICIT_LOGOUT_STORAGE_KEY) === '1';
    }
  } catch {
    // Ignore storage unavailability.
  }
  return false;
}

function nonEmptyOrFallback(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : fallback;
}

export function buildSampleDatabaseLoginPayload(
  sampleProfile?: NimiBootstrapPayload['sampleProfile'],
): SourceLoginPayload {
  const id = nonEmptyOrFallback(sampleProfile?.id, DEFAULT_SAMPLE_PROFILE_ID);
  const displayName = nonEmptyOrFallback(sampleProfile?.displayName, id);
  const sourceType = nonEmptyOrFallback(sampleProfile?.sourceType, 'Sqlite3');
  const database = nonEmptyOrFallback(sampleProfile?.database, DEFAULT_SAMPLE_DATABASE_NAME);
  const source = nonEmptyOrFallback(sampleProfile?.source, 'builtin');

  return {
    Id: id,
    DisplayName: displayName,
    SourceType: sourceType,
    Values: [{ Key: 'Database', Value: database }],
    Saved: true,
    Source: source,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits for the embedded Go WhoDB companion to finish initializing the sample
 * SQLite database inside Electron userData, then returns the ready-to-explore
 * profile payload so first launch opens directly into live tables with no login
 * dead-end.
 */
export async function ensureLocalSampleDatabaseSession(
  options: EnsureSampleDatabaseSessionOptions = {},
): Promise<EnsureSampleDatabaseSessionResult> {
  if (inFlightBootstrap && !options.fetchImpl) {
    return inFlightBootstrap;
  }

  const run = async (): Promise<EnsureSampleDatabaseSessionResult> => {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      return { ready: false };
    }

    const maxAttempts = options.maxAttempts ?? 20;
    const retryDelayMs = options.retryDelayMs ?? 300;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await fetchImpl('/api/nimi/bootstrap', {
          method: 'GET',
          headers: { Accept: 'application/json' },
        });

        if (response.ok) {
          const payload = (await response.json()) as NimiBootstrapPayload;
          if (payload.ready) {
            return {
              ready: true,
              profile: buildSampleDatabaseLoginPayload(payload.sampleProfile),
            };
          }
        }

        if ((response.status === 503 || response.status === 502) && attempt < maxAttempts) {
          await delay(retryDelayMs);
          continue;
        }

        return { ready: false };
      } catch {
        if (attempt < maxAttempts) {
          await delay(retryDelayMs);
          continue;
        }
        return { ready: false };
      }
    }

    return { ready: false };
  };

  if (options.fetchImpl) {
    return run();
  }

  inFlightBootstrap = run().finally(() => {
    inFlightBootstrap = null;
  });
  return inFlightBootstrap;
}
