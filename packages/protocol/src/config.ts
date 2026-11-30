import * as z from 'zod';
import { Id, SecretRef } from './common.ts';
import { ModelConfig } from './models.ts';
import { SpeechModelConfig, VoiceConfig } from './voice.ts';

/** `.desiide/project.json`. Tolerant: unknown keys are ignored so newer files still load. */
export const ProjectConfig = z.object({
  testCommand: z.string().min(1).max(1000).optional(),
  lintCommand: z.string().min(1).max(1000).optional(),
  sensitiveGlobs: z.array(z.string().min(1)).optional(),
  ignoreGlobs: z.array(z.string().min(1)).optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export const RolesConfig = z.strictObject({
  cheap: Id.optional(),
  strong: Id.optional(),
  reviewer: Id.optional(),
  /** Voice (ADR-024): a `speechModels` id of kind `transcribe`. */
  transcribe: Id.optional(),
  /** Voice: the chat model that polishes transcripts; unset = the `cheap` role. */
  polish: Id.optional(),
  /** Voice (VOX-2): a `speechModels` id of kind `speak`. */
  speak: Id.optional(),
});
export type RolesConfig = z.infer<typeof RolesConfig>;

export const JevConfig = z.strictObject({
  /** Off until the user configures it (ADR-005). */
  enabled: z.boolean().default(false),
  endpoint: z.url().optional(),
  apiKey: SecretRef.optional(),
  redactPaths: z.boolean().default(false),
  /**
   * Random per-workspace salt for `redactPaths` (UI-6: `crypto.randomBytes(32)`, hex). Never
   * derived from the workspace path, which could be guessed. Ignored when `redactPaths` is off.
   */
  redactSalt: z.string().min(32).max(512).optional(),
});
export type JevConfig = z.infer<typeof JevConfig>;

export const GatingConfig = z.strictObject({
  /** No permissive mode in Alpha (ADR-006). */
  mode: z.enum(['conservative', 'strict']).default('conservative'),
  /** Threshold overrides by name; JEV-2 rejects any that loosen the defaults. */
  thresholds: z.record(z.string(), z.number()).default({}),
});
export type GatingConfig = z.infer<typeof GatingConfig>;

/** The full `desiide.*` settings snapshot the extension pushes with `config.update`. */
export const DesiideConfig = z.strictObject({
  models: z.array(ModelConfig).default([]),
  roles: RolesConfig.prefault({}),
  jev: JevConfig.prefault({}),
  gating: GatingConfig.prefault({}),
  /** Speech-to-text and text-to-speech models (ADR-024). */
  speechModels: z.array(SpeechModelConfig).default([]),
  voice: VoiceConfig.prefault({}),
});
export type DesiideConfig = z.infer<typeof DesiideConfig>;
export type DesiideConfigInput = z.input<typeof DesiideConfig>;
