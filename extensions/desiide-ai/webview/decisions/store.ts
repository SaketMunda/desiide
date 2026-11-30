import type { DecisionsState, ReplayView } from '../../shared/decisions/model.ts';
import type { ExtensionToWebview } from '../../shared/messages.ts';

export type ReplayEntry =
  | { status: 'running' }
  | { status: 'done'; replay: ReplayView }
  | { status: 'error'; error: string };

export interface DecisionsSnapshot {
  state: DecisionsState | undefined;
  replays: ReadonlyMap<string, ReplayEntry>;
  /** The decision to bring into view, and a counter so focusing the same one again still scrolls. */
  focus: { id: string; nonce: number } | undefined;
}

/**
 * The Decisions view's state: the host's `decisions.state` (replaced whole), replay results by
 * decision id, and the last focus request. Pure, so it's unit-tested without a DOM.
 */
export function createDecisionsStore() {
  let current: DecisionsSnapshot = { state: undefined, replays: new Map(), focus: undefined };
  let nonce = 0;
  const listeners = new Set<(s: DecisionsSnapshot) => void>();
  const set = (next: DecisionsSnapshot) => {
    current = next;
    for (const l of listeners) l(current);
  };
  return {
    handle(m: ExtensionToWebview): { replay?: string } | undefined {
      switch (m.type) {
        case 'decisions.state':
          set({ ...current, state: m.state });
          return undefined;
        case 'decisions.replayed': {
          const replays = new Map(current.replays);
          replays.set(
            m.id,
            m.replay
              ? { status: 'done', replay: m.replay }
              : { status: 'error', error: m.error ?? 'Replay failed.' },
          );
          set({ ...current, replays });
          return undefined;
        }
        case 'decisions.focus':
          set({ ...current, focus: { id: m.decisionId, nonce: ++nonce } });
          return m.replay ? { replay: m.decisionId } : undefined;
        default:
          return undefined;
      }
    },
    /** Mark a replay as running (the view posts `decisions.replay` right after). */
    startReplay(id: string): void {
      const replays = new Map(current.replays);
      replays.set(id, { status: 'running' });
      set({ ...current, replays });
    },
    get: () => current,
    subscribe(listener: (s: DecisionsSnapshot) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type DecisionsStore = ReturnType<typeof createDecisionsStore>;
