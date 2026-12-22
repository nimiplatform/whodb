import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiScopeChangeReason,
} from '@nimiplatform/app-shell';

/**
 * Canonical revocation / pause reason codes from `@nimiplatform/app-shell@0.27.0`.
 */
export const NIMI_REVOCATION_REASON_CODES = new Set<string>([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

export function isNimiRevocationReasonCode(reasonCode?: string | null): boolean {
  return typeof reasonCode === 'string' && NIMI_REVOCATION_REASON_CODES.has(reasonCode);
}

export interface NimiScopeChangeDetail {
  readonly scope: NimiAppScope | null;
  readonly viewKey?: string | null;
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason;
}

export interface NimiStateChangeDetail {
  readonly snapshot: NimiAppSessionSnapshot;
}

export interface NimiRevokedDetail {
  readonly reasonCode?: string;
}

export interface NimiScopeStateSnapshot {
  readonly hasActiveScope: boolean;
  readonly viewKey: string | null;
  readonly retained: boolean;
  readonly reason: NimiScopeChangeReason | null;
  readonly revocationLatched: boolean;
  readonly pendingRevocation: boolean;
  readonly revocationReasonCode: string | null;
  readonly webViewPresent: boolean;
  readonly eventCount: number;
}

type ScopeStateListener = (state: NimiScopeStateSnapshot) => void;

const INITIAL_SCOPE_STATE: NimiScopeStateSnapshot = Object.freeze({
  hasActiveScope: false,
  viewKey: null,
  retained: false,
  reason: null,
  revocationLatched: false,
  pendingRevocation: false,
  revocationReasonCode: null,
  webViewPresent: false,
  eventCount: 0,
});

let scopeState: NimiScopeStateSnapshot = INITIAL_SCOPE_STATE;
let lastSnapshot: NimiAppSessionSnapshot | null = null;
let hadPrivateSession = false;
const subscribers = new Set<ScopeStateListener>();

/**
 * Resolves the unified view key using the `@nimiplatform/app-shell@0.27.0`
 * precedence (`ev.detail.viewKey ?? snapshot?.webView?.viewKey ?? scope?.viewKey ?? null`).
 * Never compares `scope.viewKey` (`connection-*`) against `webView.viewKey` or `identity.viewKey`.
 */
export function resolveUnifiedViewKey(
  detailViewKey?: string | null,
  snapshot?: NimiAppSessionSnapshot | null,
  scope?: NimiAppScope | null,
): string | null {
  const effectiveScope = scope === undefined
    ? (snapshot?.runtime.status === 'connected'
        ? snapshot.runtime.scope
        : snapshot?.webView?.scope ?? null)
    : scope;
  return detailViewKey
    ?? snapshot?.webView?.viewKey
    ?? effectiveScope?.viewKey
    ?? null;
}

function publishScopeState(
  next: Omit<NimiScopeStateSnapshot, 'eventCount'>,
  onStateChange?: ScopeStateListener,
): void {
  scopeState = Object.freeze({
    ...next,
    eventCount: scopeState.eventCount + 1,
  });
  onStateChange?.(scopeState);
  for (const listener of subscribers) {
    listener(scopeState);
  }
}

export function subscribeNimiScopeState(listener: ScopeStateListener): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/**
 * Installs a `@nimiplatform/app-shell@0.27.0`-compliant listener across
 * `nimi:revoked`, `nimi:scope-change`, and `nimi:state-change`:
 * - Resolves unified `viewKey` without comparing `scope.viewKey` vs `webView.viewKey` / `identity.viewKey`.
 * - Applies revocation-first gating (`snapshot.pendingRevocation` + all 6 canonical `REVOCATION_REASON_CODES`).
 * - Preserves active `revocationLatched` across non-explicit `identity: signed-out` (same-tick unexpected
 *   sign-out where `runtime.reason !== 'signed-out'`), and clears it only on explicit
 *   `runtime.reason === 'signed-out'` (with `pendingRevocation === false` and no revocation `issue.reasonCode`)
 *   or on a fresh healthy connected session.
 * - Keeps Desktop `webView === null` state consistent across `nimi:scope-change` and same-tick `nimi:state-change`.
 * - Preserves local database connections and Scratchpad drafts across transient disconnects (`retained: true`).
 */
export function installNimiScopeGuard(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  onStateChange?: ScopeStateListener,
): () => void {
  const handleRevoked = (event: Event): void => {
    const detail = (event as CustomEvent<NimiRevokedDetail | undefined>).detail;
    hadPrivateSession = false;
    publishScopeState(
      {
        hasActiveScope: false,
        viewKey: null,
        retained: false,
        reason: 'revoked',
        revocationLatched: true,
        pendingRevocation: scopeState.pendingRevocation,
        revocationReasonCode: detail?.reasonCode ?? scopeState.revocationReasonCode,
        webViewPresent: lastSnapshot ? lastSnapshot.webView !== null : scopeState.webViewPresent,
      },
      onStateChange,
    );
  };

  const handleScopeChange = (event: Event): void => {
    const detail = (event as CustomEvent<NimiScopeChangeDetail | undefined>).detail;
    const scope = detail?.scope ?? null;
    const detailReason = detail?.reason;
    const unifiedViewKey = resolveUnifiedViewKey(detail?.viewKey ?? null, lastSnapshot, scope);
    const webViewPresent = lastSnapshot ? lastSnapshot.webView !== null : scopeState.webViewPresent;

    if (detailReason === 'revoked') {
      hadPrivateSession = false;
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: null,
          retained: false,
          reason: 'revoked',
          revocationLatched: true,
          pendingRevocation: scopeState.pendingRevocation,
          revocationReasonCode: scopeState.revocationReasonCode,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    if (scope !== null) {
      hadPrivateSession = true;
      publishScopeState(
        {
          hasActiveScope: true,
          viewKey: unifiedViewKey,
          retained: false,
          reason: detailReason ?? 'connected',
          revocationLatched: false,
          pendingRevocation: false,
          revocationReasonCode: null,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    // Never clear an active revocation latch on `nimi:scope-change` alone;
    // explicit `runtime.reason === 'signed-out'` on `nimi:state-change` owns clearing.
    if (scopeState.revocationLatched) {
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: null,
          retained: false,
          reason: 'revoked',
          revocationLatched: true,
          pendingRevocation: scopeState.pendingRevocation,
          revocationReasonCode: scopeState.revocationReasonCode,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    const retained = Boolean(detail?.retained);
    if (detailReason === 'signed-out') {
      hadPrivateSession = false;
    }

    publishScopeState(
      {
        hasActiveScope: false,
        viewKey: unifiedViewKey,
        retained,
        reason: detailReason ?? (retained ? 'transient-disconnect' : 'session-changed'),
        revocationLatched: false,
        pendingRevocation: false,
        revocationReasonCode: null,
        webViewPresent,
      },
      onStateChange,
    );
  };

  const handleStateChange = (event: Event): void => {
    const detail = (event as CustomEvent<NimiStateChangeDetail | undefined>).detail;
    const snapshot = detail?.snapshot;
    if (!snapshot) {
      return;
    }

    lastSnapshot = snapshot;
    const runtimeScope = snapshot.runtime.status === 'connected'
      ? snapshot.runtime.scope
      : snapshot.webView?.scope ?? null;
    const unifiedViewKey = resolveUnifiedViewKey(null, snapshot, runtimeScope);
    const webViewPresent = snapshot.webView !== null;
    const pendingRevocation = Boolean(snapshot.pendingRevocation);
    const issueReasonCode = snapshot.issue?.reasonCode ?? null;
    const issueRevoked = isNimiRevocationReasonCode(issueReasonCode);
    const isExplicitSignOut = snapshot.runtime.status === 'disconnected'
      && snapshot.runtime.reason === 'signed-out';
    const isUnexpectedSignOut = snapshot.identity.status === 'signed-out'
      && !isExplicitSignOut
      && (hadPrivateSession || scopeState.revocationLatched);

    // 1. Revocation-first: pendingRevocation, any of the 6 canonical revocation codes,
    //    or non-explicit unexpected sign-out (runtime.reason !== 'signed-out').
    if (pendingRevocation || issueRevoked || isUnexpectedSignOut) {
      hadPrivateSession = false;
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: null,
          retained: false,
          reason: 'revoked',
          revocationLatched: true,
          pendingRevocation,
          revocationReasonCode: issueRevoked ? issueReasonCode : scopeState.revocationReasonCode,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    // 2. Explicit user sign-out (`runtime.reason === 'signed-out'`) with
    //    `pendingRevocation === false` and no revocation `issue.reasonCode`
    //    clears any latched revocation state.
    if (isExplicitSignOut) {
      hadPrivateSession = false;
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: null,
          retained: false,
          reason: 'signed-out',
          revocationLatched: false,
          pendingRevocation: false,
          revocationReasonCode: null,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    // 3. Fresh healthy connected session clears revocation latch.
    if (snapshot.identity.status === 'signed-in' && snapshot.runtime.status === 'connected') {
      hadPrivateSession = true;
      publishScopeState(
        {
          hasActiveScope: true,
          viewKey: unifiedViewKey,
          retained: false,
          reason: 'connected',
          revocationLatched: false,
          pendingRevocation: false,
          revocationReasonCode: null,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    // 4. Preserve active revocation latch across any other non-connected snapshot.
    if (scopeState.revocationLatched) {
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: null,
          retained: false,
          reason: 'revoked',
          revocationLatched: true,
          pendingRevocation: false,
          revocationReasonCode: scopeState.revocationReasonCode,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    // 5. Normal non-revoked Desktop (`webView === null`) or retained Web state.
    if (snapshot.identity.status === 'signed-in') {
      hadPrivateSession = true;
    }

    if (runtimeScope !== null) {
      publishScopeState(
        {
          hasActiveScope: true,
          viewKey: unifiedViewKey,
          retained: false,
          reason: 'connected',
          revocationLatched: false,
          pendingRevocation: false,
          revocationReasonCode: null,
          webViewPresent,
        },
        onStateChange,
      );
      return;
    }

    if (snapshot.webView !== null) {
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: unifiedViewKey,
          retained: true,
          reason: 'transient-disconnect',
          revocationLatched: false,
          pendingRevocation: false,
          revocationReasonCode: null,
          webViewPresent: true,
        },
        onStateChange,
      );
      return;
    }

    if (snapshot.runtime.status === 'disconnected' && snapshot.runtime.reason === 'manual-disconnect') {
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: null,
          retained: false,
          reason: 'manual-disconnect',
          revocationLatched: false,
          pendingRevocation: false,
          revocationReasonCode: null,
          webViewPresent: false,
        },
        onStateChange,
      );
      return;
    }

    if (snapshot.identity.status === 'signed-out') {
      publishScopeState(
        {
          hasActiveScope: false,
          viewKey: null,
          retained: false,
          reason: 'signed-out',
          revocationLatched: false,
          pendingRevocation: false,
          revocationReasonCode: null,
          webViewPresent: false,
        },
        onStateChange,
      );
      return;
    }

    // Desktop (`webView === null`) disconnected / recovering / connecting:
    // keep consistent with same-tick `nimi:scope-change`.
    const sameDisconnectedView = !scopeState.hasActiveScope && scopeState.viewKey === unifiedViewKey;
    const retained = sameDisconnectedView ? scopeState.retained : false;
    const reason: NimiScopeChangeReason = sameDisconnectedView && scopeState.reason
      ? scopeState.reason
      : snapshot.runtime.status === 'recovering'
        ? 'transient-disconnect'
        : 'session-changed';

    publishScopeState(
      {
        hasActiveScope: false,
        viewKey: unifiedViewKey,
        retained,
        reason,
        revocationLatched: false,
        pendingRevocation: false,
        revocationReasonCode: null,
        webViewPresent: false,
      },
      onStateChange,
    );
  };

  target.addEventListener('nimi:revoked', handleRevoked);
  target.addEventListener('nimi:scope-change', handleScopeChange);
  target.addEventListener('nimi:state-change', handleStateChange);
  return () => {
    target.removeEventListener('nimi:revoked', handleRevoked);
    target.removeEventListener('nimi:scope-change', handleScopeChange);
    target.removeEventListener('nimi:state-change', handleStateChange);
  };
}

export function getNimiScopeState(): NimiScopeStateSnapshot {
  return scopeState;
}

export function resetNimiScopeStateForTests(): void {
  scopeState = INITIAL_SCOPE_STATE;
  lastSnapshot = null;
  hadPrivateSession = false;
  subscribers.clear();
}
