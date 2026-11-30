import * as vscode from 'vscode';
import type { DesiideConfig, TaskEvent } from '@desiide/protocol';
import { groupDecisions, headline } from '../../shared/decisions/logic.ts';
import type { ExtensionToWebview } from '../../shared/messages.ts';
import type { MessageRouter } from '../bridge/router.ts';
import type { Logger } from '../log.ts';
import { DecisionsService, type DecisionsRpc } from './service.ts';

/** The Decisions view, as the controller needs it. */
export interface DecisionsView {
  readonly router: MessageRouter;
  readonly isReady: boolean;
  post(message: ExtensionToWebview): void;
}

export interface DecisionsControllerOptions {
  view: DecisionsView;
  rpc: DecisionsRpc;
  config(): DesiideConfig;
  onEvent(listener: (event: TaskEvent) => void): { dispose(): void };
  /** The orchestrator became ready: time to read the log (never spawn it just for this view). */
  onOrchestratorReady(listener: () => void): { dispose(): void };
  isOrchestratorRunning(): boolean;
  log: Logger;
}

/** Live decisions arrive in bursts (a gate asks three questions); post the view once per burst. */
const PUBLISH_DELAY_MS = 50;

/**
 * Host side of the Decisions view (UI-5): feeds it state, answers replays, opens a decision from
 * the transcript or an approval card, and the "Replay Decision" command.
 */
export class DecisionsController implements vscode.Disposable {
  readonly service: DecisionsService;
  private readonly disposables: { dispose(): unknown }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** A focus asked for before the view was ready; sent once it is. */
  private pendingFocus: { decisionId: string; replay?: boolean } | undefined;

  constructor(private readonly opts: DecisionsControllerOptions) {
    this.service = new DecisionsService({
      rpc: opts.rpc,
      config: opts.config,
      post: (m) => opts.view.post(m),
    });
    const r = opts.view.router;
    r.on('decisions.replay', (m) => this.service.replay(m.id));
    r.on('decisions.more', () => this.service.more());
    r.on('decisions.openJevSettings', () =>
      vscode.commands.executeCommand('desiide.openSettings', 'jev'),
    );
    this.disposables.push(
      opts.onEvent((e) => this.service.onEvent(e)),
      this.service.onChange(() => this.schedule()),
      opts.onOrchestratorReady(() => void this.service.load()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('desiide')) this.schedule();
      }),
    );
  }

  /** The Decisions webview (re)loaded. */
  onReady(): void {
    this.publish();
    if (this.opts.isOrchestratorRunning()) void this.service.load();
    if (this.pendingFocus) {
      this.opts.view.post({ type: 'decisions.focus', ...this.pendingFocus });
      this.pendingFocus = undefined;
    }
  }

  /** Reveal the view on one decision (from the transcript chip or an approval card). */
  async focus(decisionId: string, replay = false): Promise<void> {
    const message = { decisionId, ...(replay ? { replay } : {}) };
    if (this.opts.view.isReady) this.opts.view.post({ type: 'decisions.focus', ...message });
    else this.pendingFocus = message;
    await vscode.commands.executeCommand('desiide.decisions.focus');
  }

  /** `desiide.replayDecision`: pick a recent decision, then show its replay in the view. */
  async pickAndReplay(): Promise<void> {
    await this.service.load();
    const state = this.service.state();
    const groups = groupDecisions(state.records).slice(0, 50);
    if (groups.length === 0) {
      void vscode.window.showInformationMessage(
        'No decisions to replay yet. They appear once a task routes or asks before acting.',
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      groups.map((g) => {
        const h = headline(g, state.reasons);
        const first = g.records[0];
        return {
          id: g.id,
          label: [h.lead, h.code, h.tail]
            .filter(Boolean)
            .join(' ')
            .replace(/ ([:.])/g, '$1'),
          description: first ? `${first.pack} · ${first.engine}` : '',
          detail: new Date(g.ts).toLocaleString(),
        };
      }),
      { placeHolder: 'Replay which decision? Both engines re-answer the stored state.' },
    );
    if (picked) await this.focus(picked.id, true);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.publish();
    }, PUBLISH_DELAY_MS);
  }

  private publish(): void {
    if (!this.opts.view.isReady) return;
    try {
      this.opts.view.post({ type: 'decisions.state', state: this.service.state() });
    } catch (err) {
      this.opts.log.error(`Decisions view: could not build its state: ${String(err)}`);
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}
