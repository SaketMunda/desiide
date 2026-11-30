/** Every `desiide.*` command. `package.json` must contribute exactly these (checked by a test). */
export const COMMAND_IDS = [
  'desiide.focus',
  'desiide.focusPrompt',
  'desiide.addSelectionToPrompt',
  'desiide.setup',
  'desiide.openSettings',
  'desiide.tryIt',
  'desiide.showLog',
  'desiide.restartOrchestrator',
  'desiide.dev.showcase',
  'desiide.voice.dictate',
  'desiide.replayDecision',
] as const;
export type CommandId = (typeof COMMAND_IDS)[number];

export type CommandHandlers = Record<CommandId, (...args: unknown[]) => unknown>;
