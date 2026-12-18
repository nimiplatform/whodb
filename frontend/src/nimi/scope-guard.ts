export interface NimiScopeChangeDetail {
  readonly scope: unknown | null;
  readonly retained?: boolean;
}

export interface NimiScopeStateSnapshot {
  readonly hasActiveScope: boolean;
  readonly retained: boolean;
  readonly eventCount: number;
}

let scopeState: NimiScopeStateSnapshot = {
  hasActiveScope: false,
  retained: false,
  eventCount: 0,
};

/**
 * Installs a non-destructive listener for `nimi:scope-change` so transient
 * disconnects (`{ scope: null, retained: true }`) never wipe active database
 * connections, Scratchpad tabs, or AI SQL Copilot drafts.
 */
export function installNimiScopeGuard(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  onStateChange?: (state: NimiScopeStateSnapshot) => void,
): () => void {
  const handler = (event: Event): void => {
    const custom = event as CustomEvent<NimiScopeChangeDetail | undefined>;
    const detail = custom.detail;
    const hasActiveScope = detail?.scope != null;
    const retained = Boolean(detail?.retained);
    scopeState = {
      hasActiveScope,
      retained,
      eventCount: scopeState.eventCount + 1,
    };
    onStateChange?.(scopeState);
  };

  target.addEventListener('nimi:scope-change', handler);
  return () => {
    target.removeEventListener('nimi:scope-change', handler);
  };
}

export function getNimiScopeState(): NimiScopeStateSnapshot {
  return scopeState;
}

export function resetNimiScopeStateForTests(): void {
  scopeState = {
    hasActiveScope: false,
    retained: false,
    eventCount: 0,
  };
}
