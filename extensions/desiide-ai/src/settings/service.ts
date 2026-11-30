import { DEFAULT_SENSITIVE_GLOBS, DENY_RULES } from '@desiide/jev';
import {
  JevConfig,
  SpeechModelConfig,
  type ClientMethod,
  type DesiideConfig,
  type KnownPack,
  type ModelConfig,
  type ParamsInputOf,
  type ResultOf,
  type RolesConfig,
} from '@desiide/protocol';
import {
  speechPresetById,
  type HealthResult,
  type KeyStatus,
  type ModelRow,
  type SpeechPresetId,
  type SettingsState,
  type SettingsToHost,
  type SettingsToWebview,
} from '../../shared/settings.ts';
import type { Logger } from '../log.ts';
import { secretStorageKey } from '../orchestrator/notice.ts';
import {
  effectiveLocality,
  inferLocality,
  readDesiideConfig,
  rolesWithout,
  suggestRoles,
  uniqueModelId,
  type RawDesiideSettings,
  type ReadConfig,
} from './config.ts';
import {
  detectCommands,
  parseProjectFile,
  renderProjectFile,
  type ProjectMarkers,
} from './project.ts';

/** Deepgram's own API, where a Deepgram model without a baseUrl sends audio. */
const DEEPGRAM_HOST = 'https://api.deepgram.com';

/** ADR-017 for speech models: an override wins, a loopback server is local, Deepgram is cloud. */
function speechLocality(c: SpeechModelConfig): 'local' | 'cloud' {
  if (c.locality) return c.locality;
  return c.baseUrl ? inferLocality({ provider: 'openai-compatible', baseUrl: c.baseUrl }) : 'cloud';
}

/** Settings keys the page writes, relative to `desiide`. */
export type SettingKey =
  | 'models'
  | 'roles'
  | 'jev.enabled'
  | 'jev.endpoint'
  | 'jev.apiKey'
  | 'jev.redactPaths'
  | 'gating.mode'
  | 'speechModels'
  | 'voice.polish'
  | 'voice.mode'
  | 'voice.sendOnRelease'
  | 'voice.language'
  | 'voice.vocabulary';

export const JEV_KEY_REF = 'secret:jev';

export interface SettingsDeps {
  readRaw(): RawDesiideSettings;
  write(key: SettingKey, value: unknown): Promise<void>;
  /** VS Code SecretStorage, by storage key (the part after `secret:`). */
  secrets: {
    get(name: string): PromiseLike<string | undefined>;
    store(name: string, value: string): PromiseLike<void>;
    delete(name: string): PromiseLike<void>;
  };
  /** The workspace's redaction salt (created on first use). */
  redactSalt(): string;
  hasWorkspace(): boolean;
  orchestrator: {
    /** True while a session is up; background pushes never spawn the orchestrator. */
    isRunning(): boolean;
    request<M extends ClientMethod>(method: M, params: ParamsInputOf<M>): Promise<ResultOf<M>>;
  };
  project: {
    read(): Promise<string | undefined>;
    write(text: string): Promise<void>;
    markers(): Promise<ProjectMarkers>;
  };
  post(message: SettingsToWebview): void;
  log: Logger;
  /** The dictate hotkey as shown to people (⌥Space on macOS). */
  hotkeyLabel?(): string;
  tryIt(): Promise<void>;
  openJson(): Promise<void>;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Host logic of the settings page and onboarding, with no `vscode` import. Keys arrive from the
 * webview once, go straight to SecretStorage, and are never posted back, written to settings,
 * or logged: the page only ever learns `set` / `missing`.
 */
export class SettingsService {
  private health = new Map<string, { healthy: boolean; contextTokens: number }>();

  constructor(private readonly deps: SettingsDeps) {}

  /** The config `config.update` sends: settings plus the redaction salt when it's needed. */
  read(): ReadConfig {
    const raw = this.deps.readRaw();
    const wantsRedaction = raw.jev.redactPaths === true;
    return readDesiideConfig(raw, wantsRedaction ? this.deps.redactSalt() : undefined);
  }

  config(): DesiideConfig {
    return this.read().config;
  }

  /**
   * Sends the current settings to the orchestrator. `force` starts it if needed (user actions);
   * otherwise a stopped orchestrator gets them at its next start (`onSessionStart`).
   */
  async push(force = false): Promise<boolean> {
    if (!this.deps.hasWorkspace()) return false;
    if (!force && !this.deps.orchestrator.isRunning()) return false;
    try {
      await this.deps.orchestrator.request('config.update', this.config());
      return true;
    } catch (err) {
      this.deps.log.warn(`Could not send settings to the orchestrator: ${errorMessage(err)}`);
      return false;
    }
  }

  async handle(m: SettingsToHost): Promise<void> {
    switch (m.type) {
      case 'settings.ready':
        await this.postState();
        void this.refreshHealth();
        return;
      case 'settings.discover':
        return this.discover();
      case 'settings.useDiscovered':
        return this.useDiscovered(m.model);
      case 'settings.saveModel':
        return this.saveModel(m.model, m.previousId, m.key, m.test);
      case 'settings.removeModel':
        return this.removeModel(m.id);
      case 'settings.testModel':
        return this.testModel(m.id);
      case 'settings.setKey':
        await this.deps.secrets.store(secretStorageKey(m.ref), m.key);
        this.deps.log.info(`Stored the key for ${m.ref} in SecretStorage`);
        await this.afterChange();
        this.notice('success', 'Key saved to your system keychain.');
        return;
      case 'settings.clearKey':
        await this.deps.secrets.delete(secretStorageKey(m.ref));
        this.deps.log.info(`Removed the key for ${m.ref}`);
        await this.afterChange();
        return;
      case 'settings.setRoles':
        return this.setRoles(m.roles);
      case 'settings.setJev':
        return this.setJev(m.enabled, m.endpoint, m.redactPaths);
      case 'settings.previewJev':
        return this.previewJev(m.pack);
      case 'settings.testJev':
        return this.testJev();
      case 'settings.setGatingMode':
        await this.deps.write('gating.mode', m.mode);
        await this.afterChange();
        return;
      case 'settings.saveProject':
        return this.saveProject(m);
      case 'settings.tryIt':
        return this.deps.tryIt();
      case 'settings.saveVoiceModel':
        return this.saveVoiceModel(m.preset, m.model, m.baseUrl, m.key);
      case 'settings.setVoice':
        return this.setVoice(m);
      case 'settings.testVoice':
        return this.testVoice(m.pcm);
      case 'settings.openJson':
        return this.deps.openJson();
    }
  }

  async state(): Promise<SettingsState> {
    const { config, problems, gatingWarnings } = this.read();
    const keyStatus = async (ref: string | undefined) =>
      ref === undefined
        ? ('none' as const)
        : (await this.deps.secrets.get(secretStorageKey(ref)))
          ? ('set' as const)
          : ('missing' as const);
    const models: ModelRow[] = [];
    for (const m of config.models) {
      const health = this.health.get(m.id);
      models.push({
        config: m,
        keyStatus: await keyStatus(m.apiKey),
        locality: effectiveLocality(m),
        localityOverridden: m.locality !== undefined && m.locality !== inferLocality(m),
        ...(health ? { healthy: health.healthy, contextTokens: health.contextTokens } : {}),
      });
    }
    const project = await this.readProject();
    return {
      workspace: this.deps.hasWorkspace(),
      models,
      roles: config.roles,
      jev: {
        enabled: config.jev.enabled,
        ...(config.jev.endpoint ? { endpoint: config.jev.endpoint } : {}),
        keyStatus: await keyStatus(JEV_KEY_REF),
        redactPaths: config.jev.redactPaths,
      },
      gating: {
        mode: config.gating.mode,
        warnings: gatingWarnings,
        denyList: DENY_RULES.map((r) => ({ id: r.id, text: r.text })),
        defaultSensitiveGlobs: [...DEFAULT_SENSITIVE_GLOBS],
      },
      project,
      voice: await this.voiceState(config, keyStatus),
      problems,
    };
  }

  private async voiceState(
    config: DesiideConfig,
    keyStatus: (ref: string | undefined) => Promise<KeyStatus>,
  ): Promise<SettingsState['voice']> {
    const transcribers = config.speechModels.filter((m) => m.kind === 'transcribe');
    const chosen = config.roles.transcribe
      ? transcribers.find((m) => m.id === config.roles.transcribe)
      : transcribers.length === 1
        ? transcribers[0]
        : undefined;
    const host = (c: SpeechModelConfig) => {
      try {
        return new URL(c.baseUrl ?? DEEPGRAM_HOST).host;
      } catch {
        return c.baseUrl ?? '';
      }
    };
    return {
      ...(chosen
        ? {
            transcribe: {
              config: chosen,
              keyStatus: await keyStatus(chosen.apiKey),
              locality: speechLocality(chosen),
              host: host(chosen),
            },
          }
        : {}),
      ...(config.roles.polish ? { polishModel: config.roles.polish } : {}),
      polish: config.voice.polish,
      mode: config.voice.mode,
      sendOnRelease: config.voice.sendOnRelease,
      ...(config.voice.language ? { language: config.voice.language } : {}),
      vocabulary: config.voice.vocabulary,
      hotkey: this.deps.hotkeyLabel?.() ?? '⌥Space',
    };
  }

  /** A preset → a `desiide.speechModels` entry, made the `transcribe` role; the key to SecretStorage. */
  private async saveVoiceModel(
    presetId: SpeechPresetId,
    model: string,
    baseUrl: string | undefined,
    key: string | undefined,
  ): Promise<void> {
    const preset = speechPresetById(presetId);
    const url = (baseUrl?.trim() || preset.baseUrl) ?? undefined;
    const entry = SpeechModelConfig.safeParse({
      id: preset.modelId,
      kind: 'transcribe',
      provider: preset.provider,
      model,
      ...(url ? { baseUrl: url } : {}),
      ...(preset.keyRef ? { apiKey: preset.keyRef } : {}),
      ...(preset.local ? { locality: 'local' } : {}),
    });
    if (!entry.success) {
      this.notice('error', "That server address isn't a valid URL, like http://localhost:8000/v1.");
      return;
    }
    if (key && preset.keyRef) {
      await this.deps.secrets.store(secretStorageKey(preset.keyRef), key);
      this.deps.log.info(`Stored the key for ${preset.keyRef} in SecretStorage`);
    }
    const others = this.config().speechModels.filter((m) => m.id !== entry.data.id);
    await this.deps.write('speechModels', [...others, entry.data]);
    await this.deps.write('roles', { ...this.config().roles, transcribe: entry.data.id });
    await this.afterChange();
    this.notice(
      'success',
      preset.local
        ? `Voice is set up with ${preset.label.toLowerCase()}. Hold ${this.deps.hotkeyLabel?.() ?? '⌥Space'} and talk.`
        : `Voice is set up with ${preset.label}. Hold ${this.deps.hotkeyLabel?.() ?? '⌥Space'} and talk.`,
    );
  }

  private async setVoice(m: Extract<SettingsToHost, { type: 'settings.setVoice' }>): Promise<void> {
    const config = this.config();
    if (m.polishModel && !config.models.some((x) => x.id === m.polishModel)) {
      this.notice('error', `Unknown model: ${m.polishModel}.`);
      return;
    }
    await this.deps.write('voice.polish', m.polish);
    await this.deps.write('voice.mode', m.mode);
    await this.deps.write('voice.sendOnRelease', m.sendOnRelease);
    await this.deps.write('voice.language', m.language === '' ? undefined : m.language);
    await this.deps.write('voice.vocabulary', m.vocabulary);
    const roles: RolesConfig = { ...config.roles };
    if (m.polishModel) roles.polish = m.polishModel;
    else delete roles.polish;
    await this.deps.write('roles', roles);
    await this.afterChange();
    this.notice('success', 'Voice settings saved.');
  }

  /** The Test button: a few seconds of audio through the real pipeline (transcribe + polish). */
  private async testVoice(pcm: string): Promise<void> {
    if (!this.deps.hasWorkspace()) {
      this.deps.post({
        type: 'settings.voiceTest',
        error: { message: 'Open a folder first: voice runs in the orchestrator, which needs one.' },
      });
      return;
    }
    const sessionId = `settings-test-${Date.now()}`;
    try {
      await this.push(true);
      await this.deps.orchestrator.request('voice.start', {
        sessionId,
        format: { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 },
      });
      const step = 64_000; // base64 chars per message (multiple of 4)
      for (let i = 0, seq = 0; i < pcm.length; i += step, seq++) {
        await this.deps.orchestrator.request('voice.audio', {
          sessionId,
          seq,
          data: pcm.slice(i, i + step),
        });
      }
      const result = await this.deps.orchestrator.request('voice.stop', { sessionId });
      this.deps.post({ type: 'settings.voiceTest', result });
    } catch (err) {
      const e = err as { message?: unknown; data?: { hint?: unknown } };
      this.deps.post({
        type: 'settings.voiceTest',
        error: {
          message: typeof e.message === 'string' ? e.message : errorMessage(err),
          ...(typeof e.data?.hint === 'string' ? { hint: e.data.hint } : {}),
        },
      });
    }
  }

  async postState(): Promise<void> {
    this.deps.post({ type: 'settings.state', state: await this.state() });
  }

  /** Model health from the orchestrator, if one is running or a workspace is open. */
  async refreshHealth(): Promise<void> {
    if (!this.deps.hasWorkspace() || this.config().models.length === 0) return;
    try {
      const { models } = await this.deps.orchestrator.request('models.list', { discover: false });
      this.health = new Map(
        models.map((m) => [
          m.id,
          { healthy: m.healthy, contextTokens: m.capabilities.contextTokens },
        ]),
      );
      await this.postState();
    } catch (err) {
      this.deps.log.debug(`Model health unavailable: ${errorMessage(err)}`);
    }
  }

  /**
   * Every roles write goes through here: chat-role edits never drop the voice roles (`transcribe`,
   * `speak` name speech models; `polish` stays while its chat model exists), and vice versa.
   */
  private async writeRoles(roles: RolesConfig, chatModels: readonly ModelConfig[]): Promise<void> {
    const current = this.config().roles;
    const ids = new Set(chatModels.map((m) => m.id));
    const keep: RolesConfig = {};
    if (current.transcribe) keep.transcribe = current.transcribe;
    if (current.speak) keep.speak = current.speak;
    if (current.polish && ids.has(current.polish)) keep.polish = current.polish;
    const next = { ...keep, ...roles };
    if (next.polish !== undefined && !ids.has(next.polish)) delete next.polish;
    await this.deps.write('roles', next);
  }

  private async afterChange(): Promise<void> {
    await this.push(true);
    await this.postState();
  }

  private notice(level: 'info' | 'success' | 'warn' | 'error', message: string): void {
    this.deps.post({ type: 'settings.notice', level, message });
  }

  private async readProject(): Promise<SettingsState['project']> {
    if (!this.deps.hasWorkspace()) {
      return { sensitiveGlobs: [], detected: {}, invalid: false };
    }
    const [text, markers] = await Promise.all([
      this.deps.project.read().catch(() => undefined),
      this.deps.project.markers().catch(() => ({})),
    ]);
    const file = parseProjectFile(text);
    return {
      ...(file.config.testCommand ? { testCommand: file.config.testCommand } : {}),
      ...(file.config.lintCommand ? { lintCommand: file.config.lintCommand } : {}),
      sensitiveGlobs: file.config.sensitiveGlobs ?? [],
      detected: detectCommands(markers),
      invalid: file.invalid,
    };
  }

  private async discover(): Promise<void> {
    if (!this.deps.hasWorkspace()) {
      this.deps.post({
        type: 'settings.discovered',
        models: [],
        error: 'Open a folder first: Desiide looks for local models from your workspace.',
      });
      return;
    }
    try {
      await this.push(true);
      const { discovered } = await this.deps.orchestrator.request('models.list', {
        discover: true,
      });
      const local = discovered.filter((m) => m.provider === 'ollama');
      this.deps.post({
        type: 'settings.discovered',
        models: local.map((m) => ({ model: m.model, contextTokens: m.capabilities.contextTokens })),
        ...(local.length === 0
          ? {
              error:
                'No local models found. If Ollama is installed, start it (`ollama serve`) and pull a model (`ollama pull qwen2.5-coder:7b`).',
            }
          : {}),
      });
    } catch (err) {
      this.deps.post({
        type: 'settings.discovered',
        models: [],
        error: `Couldn't look for local models: ${errorMessage(err)}`,
      });
    }
  }

  private async useDiscovered(model: string): Promise<void> {
    const { config } = this.read();
    const existing = config.models.find((m) => m.provider === 'ollama' && m.model === model);
    const id =
      existing?.id ??
      uniqueModelId(
        model,
        config.models.map((m) => m.id),
      );
    const models = existing
      ? config.models
      : [...config.models, { id, provider: 'ollama' as const, model }];
    await this.deps.write('models', models);
    await this.writeRoles(suggestRoles(models, { ...config.roles, cheap: id }), models);
    await this.afterChange();
    this.notice('success', `${model} is now your cheap model. It runs on your machine.`);
    await this.testModel(id);
  }

  private async saveModel(
    model: ModelConfig,
    previousId: string | undefined,
    key: string | undefined,
    test: boolean,
  ): Promise<void> {
    const { config } = this.read();
    const others = config.models.filter((m) => m.id !== (previousId ?? model.id));
    if (others.some((m) => m.id === model.id)) {
      this.notice('error', `A model called "${model.id}" already exists. Pick another name.`);
      return;
    }
    if (key !== undefined) {
      if (!model.apiKey) {
        this.notice('error', 'This model has no key reference, so the key was not saved.');
        return;
      }
      await this.deps.secrets.store(secretStorageKey(model.apiKey), key);
      this.deps.log.info(`Stored the key for ${model.apiKey} in SecretStorage`);
    }
    const index = config.models.findIndex((m) => m.id === (previousId ?? model.id));
    const models =
      index < 0
        ? [...config.models, model]
        : config.models.map((m, i) => (i === index ? model : m));
    let roles: RolesConfig = config.roles;
    if (previousId !== undefined && previousId !== model.id) {
      roles = Object.fromEntries(
        Object.entries(roles).map(([role, id]) => [role, id === previousId ? model.id : id]),
      ) as RolesConfig;
    }
    await this.deps.write('models', models);
    await this.writeRoles(suggestRoles(models, roles), models);
    await this.afterChange();
    this.notice('success', `Saved ${model.id}.`);
    if (test) await this.testModel(model.id);
  }

  private async removeModel(id: string): Promise<void> {
    const { config } = this.read();
    await this.deps.write(
      'models',
      config.models.filter((m) => m.id !== id),
    );
    await this.writeRoles(
      rolesWithout(config.roles, id),
      config.models.filter((m) => m.id !== id),
    );
    this.health.delete(id);
    await this.afterChange();
  }

  async testModel(id: string): Promise<void> {
    const post = (result: HealthResult) =>
      this.deps.post({ type: 'settings.modelTest', id, result });
    if (!this.deps.hasWorkspace()) {
      post({
        ok: false,
        error: { kind: 'no_workspace', message: 'Open a folder to test models.' },
      });
      return;
    }
    this.deps.post({ type: 'settings.modelTesting', id });
    try {
      const result = await this.deps.orchestrator.request('models.test', { modelId: id });
      post(result);
      const current = this.health.get(id);
      if (current) this.health.set(id, { ...current, healthy: result.ok });
      void this.refreshHealth();
    } catch (err) {
      post({ ok: false, error: { kind: 'unavailable', message: errorMessage(err) } });
    }
  }

  private async setRoles(roles: RolesConfig): Promise<void> {
    const ids = new Set(this.config().models.map((m) => m.id));
    const unknown = Object.values(roles).filter((id) => id !== undefined && !ids.has(id));
    if (unknown.length > 0) {
      this.notice('error', `Unknown model: ${unknown.join(', ')}.`);
      return;
    }
    await this.writeRoles(roles, this.config().models);
    await this.afterChange();
  }

  private async setJev(enabled: boolean, endpoint: string, redactPaths: boolean): Promise<void> {
    const trimmed = endpoint.trim();
    if (trimmed !== '' && !JevConfig.shape.endpoint.safeParse(trimmed).success) {
      this.notice('error', 'The Jev endpoint must be a full URL, like https://jev.example.com.');
      return;
    }
    const hasKey = (await this.deps.secrets.get(secretStorageKey(JEV_KEY_REF))) !== undefined;
    await this.deps.write('jev.enabled', enabled);
    await this.deps.write('jev.endpoint', trimmed === '' ? undefined : trimmed);
    await this.deps.write('jev.apiKey', hasKey ? JEV_KEY_REF : undefined);
    await this.deps.write('jev.redactPaths', redactPaths);
    await this.afterChange();
  }

  private async previewJev(pack: KnownPack): Promise<void> {
    if (!this.deps.hasWorkspace()) {
      this.deps.post({
        type: 'settings.jevPreview',
        pack,
        error: 'Open a folder to preview: the sample is built from your workspace.',
      });
      return;
    }
    try {
      await this.push(true);
      const { state } = await this.deps.orchestrator.request('jev.preview', { pack });
      this.deps.post({ type: 'settings.jevPreview', pack, state });
    } catch (err) {
      this.deps.post({ type: 'settings.jevPreview', pack, error: errorMessage(err) });
    }
  }

  private async testJev(): Promise<void> {
    try {
      await this.push(true);
      const result = await this.deps.orchestrator.request('jev.test', {});
      this.deps.post({ type: 'settings.jevTest', result });
    } catch (err) {
      this.deps.post({
        type: 'settings.jevTest',
        result: { ok: false, error: { kind: 'unavailable', message: errorMessage(err) } },
      });
    }
  }

  private async saveProject(edit: {
    testCommand: string;
    lintCommand: string;
    sensitiveGlobs: string[];
  }): Promise<void> {
    if (!this.deps.hasWorkspace()) {
      this.notice('error', 'Open a folder to save project settings.');
      return;
    }
    const file = parseProjectFile(await this.deps.project.read().catch(() => undefined));
    let text: string;
    try {
      text = renderProjectFile(file.raw, edit);
    } catch (err) {
      this.notice('error', `Not saved: ${errorMessage(err)}`);
      return;
    }
    await this.deps.project.write(text);
    this.notice('success', 'Saved .desiide/project.json.');
    await this.postState();
  }
}
