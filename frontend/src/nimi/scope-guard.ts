import type { NimiAppSessionSnapshot, NimiScopeChangeReason } from '@nimiplatform/app-shell';

/** Current access for the SQL copilot. Local databases and Scratchpad have their own lifetime. */
export interface NimiScopeStateSnapshot {
  readonly hasActiveScope: boolean;
  readonly viewKey: string | null;
  readonly retained: boolean;
  readonly reason: NimiScopeChangeReason | null;
  readonly revocationLatched: boolean;
  readonly clearPrivateOutput: boolean;
}

type ScopeStateListener = (state: NimiScopeStateSnapshot) => void;

const INITIAL_SCOPE_STATE: NimiScopeStateSnapshot = Object.freeze({
  hasActiveScope: false,
  viewKey: null,
  retained: false,
  reason: null,
  revocationLatched: false,
  clearPrivateOutput: false,
});

let scopeState = INITIAL_SCOPE_STATE;
const subscribers = new Set<ScopeStateListener>();

/** Deliver current access to panels opened after Shell initialization. */
export function subscribeNimiScopeState(listener: ScopeStateListener): () => void {
  subscribers.add(listener);
  listener(scopeState);
  return () => { subscribers.delete(listener); };
}

/** Observe the native Shell snapshot without starting a login or a database operation. */
export function installNimiScopeGuard(
  shell: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & { readonly snapshot: NimiAppSessionSnapshot },
): () => void {
  let identityKey: string | null = null;
  const sync = () => {
    const { identity, runtime, revoked, view } = shell.snapshot;
    const nextIdentity = identity.status === 'signed-in' ? identity.viewKey : null;
    const lostIdentity = identityKey !== null && identityKey !== nextIdentity;
    identityKey = nextIdentity;
    const reason = revoked ? 'revoked'
      : identity.status === 'signed-out' ? 'signed-out'
      : view?.scope ? 'connected'
      : view ? 'transient-disconnect'
      : runtime.status === 'disconnected' && runtime.reason ? runtime.reason
      : 'session-changed';
    scopeState = Object.freeze({
      hasActiveScope: reason === 'connected',
      viewKey: revoked ? null : view?.viewKey ?? null,
      retained: reason === 'transient-disconnect',
      reason,
      revocationLatched: revoked,
      clearPrivateOutput: revoked || lostIdentity || reason === 'signed-out',
    });
    for (const listener of subscribers) listener(scopeState);
  };
  shell.addEventListener('nimi:state-change', sync);
  sync();
  return () => { shell.removeEventListener('nimi:state-change', sync); };
}

/** Return the last observed copilot access. */
export function getNimiScopeState(): NimiScopeStateSnapshot {
  return scopeState;
}

/** Reset module state between independent renderer tests. */
export function resetNimiScopeStateForTests(): void {
  scopeState = INITIAL_SCOPE_STATE;
  subscribers.clear();
}
