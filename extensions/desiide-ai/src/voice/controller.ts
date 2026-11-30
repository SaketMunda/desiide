import * as vscode from 'vscode';
import type { DesiideConfig, VoicePartial } from '@desiide/protocol';
import type { VoiceSetup } from '../../shared/voice/model.ts';
import type { ExtensionToWebview } from '../../shared/messages.ts';
import type { MessageRouter } from '../bridge/router.ts';
import type { Logger } from '../log.ts';
import { VoiceService, type VoiceRpc } from './service.ts';

export interface VoiceView {
  readonly router: MessageRouter;
  readonly isReady: boolean;
  post(message: ExtensionToWebview): void;
}

export interface VoiceControllerOptions {
  view: VoiceView;
  rpc: VoiceRpc;
  config(): DesiideConfig;
  onPartial(listener: (p: VoicePartial) => void): { dispose(): void };
  openEditorPaths(): string[];
  fileSize(path: string): Promise<number | undefined>;
  focusPanel(): Thenable<unknown>;
  log: Logger;
}

const MAX_FILES = 50;
const MAX_SYMBOLS = 300;
const SYMBOLS_TIMEOUT_MS = 300;

/** Whether dictation is set up, from the settings (mirrors the orchestrator's speech registry). */
export function voiceSetup(config: DesiideConfig, platform: string): VoiceSetup {
  const transcribers = config.speechModels.filter((m) => m.kind === 'transcribe');
  const chosen = config.roles.transcribe
    ? transcribers.find((m) => m.id === config.roles.transcribe)
    : transcribers.length === 1
      ? transcribers[0]
      : undefined;
  return {
    ready: chosen !== undefined,
    mode: config.voice.mode,
    sendOnRelease: config.voice.sendOnRelease,
    hotkey: platform === 'darwin' ? '⌥Space' : 'Ctrl+Alt+Space',
    streaming: chosen?.provider === 'deepgram',
  };
}

function flattenSymbols(symbols: readonly vscode.DocumentSymbol[], out: string[]): void {
  for (const s of symbols) {
    if (out.length >= MAX_SYMBOLS) return;
    out.push(s.name);
    flattenSymbols(s.children ?? [], out);
  }
}

/**
 * Host side of dictation (VOX-1): the panel's mic messages, the hotkey command, and the names-only
 * vocabulary (open editors and the active file's symbols) that helps the transcriber and polish
 * get code words right.
 */
export class VoiceController implements vscode.Disposable {
  readonly service: VoiceService;
  private readonly disposables: { dispose(): unknown }[] = [];
  private pendingHotkey = false;

  constructor(private readonly opts: VoiceControllerOptions) {
    this.service = new VoiceService({
      rpc: opts.rpc,
      vocabulary: () => this.vocabulary(),
      fileSize: opts.fileSize,
      setup: () => voiceSetup(opts.config(), process.platform),
      post: (m) => opts.view.post(m),
      log: opts.log,
    });
    const r = opts.view.router;
    r.on('voice.start', (m) => this.service.start(m.sessionId));
    r.on('voice.audio', (m) => this.service.audio(m.sessionId, m.seq, m.data));
    r.on('voice.stop', (m) => this.service.stop(m.sessionId));
    r.on('voice.cancel', (m) => this.service.cancel(m.sessionId));
    r.on('voice.micProblem', (m) => this.service.micProblem(m.problem, m.detail));
    this.disposables.push(
      opts.onPartial((p) =>
        opts.view.post({ type: 'voice.partial', sessionId: p.sessionId, text: p.text }),
      ),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('desiide')) this.postSetup();
      }),
    );
  }

  /** The panel (re)loaded. */
  onReady(): void {
    this.postSetup();
    if (this.pendingHotkey) {
      this.pendingHotkey = false;
      this.opts.view.post({ type: 'voice.hotkey' });
    }
  }

  /** `desiide.voice.dictate` (⌥Space): start listening, or stop if already listening. */
  async dictate(): Promise<void> {
    if (this.opts.view.isReady) this.opts.view.post({ type: 'voice.hotkey' });
    else this.pendingHotkey = true;
    await this.opts.focusPanel();
  }

  private postSetup(): void {
    if (this.opts.view.isReady)
      this.opts.view.post({ type: 'voice.setup', setup: this.service.setup() });
  }

  private async vocabulary(): Promise<{ files: string[]; symbols: string[] }> {
    const files = this.opts.openEditorPaths().slice(0, MAX_FILES);
    const symbols: string[] = [];
    const doc = vscode.window.activeTextEditor?.document;
    if (doc && doc.uri.scheme === 'file') {
      const found = await Promise.race([
        Promise.resolve(
          vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>(
            'vscode.executeDocumentSymbolProvider',
            doc.uri,
          ),
        ).catch(() => undefined),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), SYMBOLS_TIMEOUT_MS)),
      ]);
      // Older providers return SymbolInformation (no children); both have `name`.
      if (Array.isArray(found)) flattenSymbols(found, symbols);
    }
    return { files, symbols: [...new Set(symbols.map((s) => s.slice(0, 128)))] };
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
