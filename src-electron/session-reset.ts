export interface SessionResetWindowLike {
  destroy(): void;
}

export interface SessionInvalidationCauseLike {
  readonly reasonCode?: string;
  readonly retryable?: boolean;
}

export interface CreateSessionInvalidationResetterOptions {
  readonly isQuitting: () => boolean;
  readonly stopBackend: () => void;
  readonly startBackend: () => void;
  readonly getWindows: () => readonly SessionResetWindowLike[];
  readonly clearSessionData: () => Promise<void>;
  readonly createMainWindow: () => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export interface SessionInvalidationResetter {
  readonly isResettingRenderer: () => boolean;
  readonly handleSessionInvalidated: (cause?: SessionInvalidationCauseLike) => Promise<void>;
}

/**
 * Coordinates unconditional Host teardown and clean session reset whenever the
 * Nimi protected session is invalidated. Intentionally performs full teardown
 * regardless of `cause.retryable`: stops the Go companion backend (closing all
 * database connection pools, aborting proxied requests, and retiring the host
 * key), destroys open renderer windows, clears Electron session storage, and
 * recreates a clean window + backend only if the app is not quitting and had an
 * active window.
 */
export function createSessionInvalidationResetter(
  options: CreateSessionInvalidationResetterOptions,
): SessionInvalidationResetter {
  let resettingRenderer = false;
  let pendingWindowRecreation = false;
  let generation = 0;

  async function handleSessionInvalidated(_cause?: SessionInvalidationCauseLike): Promise<void> {
    const currentGeneration = ++generation;

    // Unconditionally stop the companion backend first — even if quitting or
    // no renderer windows are currently open — with zero `cause.retryable` retention.
    options.stopBackend();

    if (options.isQuitting()) {
      pendingWindowRecreation = false;
      return;
    }

    const windows = [...options.getWindows()];
    const shouldRecreateWindow = windows.length > 0 || pendingWindowRecreation;
    if (shouldRecreateWindow) {
      pendingWindowRecreation = true;
    }

    resettingRenderer = true;
    try {
      for (const win of windows) {
        win.destroy();
      }

      try {
        await options.clearSessionData();
      } catch (error) {
        options.onError?.(error);
      }

      if (options.isQuitting()) {
        pendingWindowRecreation = false;
        return;
      }
      if (currentGeneration !== generation || !shouldRecreateWindow) {
        return;
      }

      pendingWindowRecreation = false;
      options.startBackend();
      await options.createMainWindow();
    } catch (error) {
      options.onError?.(error);
    } finally {
      if (currentGeneration === generation) {
        resettingRenderer = false;
      }
    }
  }

  return {
    isResettingRenderer: () => resettingRenderer,
    handleSessionInvalidated,
  };
}
