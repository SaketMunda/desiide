// Orchestrator process entry, bundled to dist/orchestrator.js. Feature modules (JEV-*, COR-4/5)
// register their RPC handlers in `configure`. Unregistered methods answer NotImplemented.
import { BUILTIN_PROVIDERS, createModelRegistry, createSpeechRegistry } from '@desiide/models';
import { DesiideConfig } from '@desiide/protocol';
import { randomUUID } from 'node:crypto';
import { registerConfigUpdate } from '../config/handler.ts';
import { createContextEngine } from '../context/engine.ts';
import { createDecisionService } from '../decisions/service.ts';
import { availableModels, registerJevHandlers, workspaceSampler } from '../jev/handlers.ts';
import { registerModelHandlers } from '../models/handlers.ts';
import { createWorkspacePolicy } from '../policy/workspacePolicy.ts';
import { registerTaskEngine } from '../tasks/engine.ts';
import type { TaskManager } from '../tasks/taskManager.ts';
import { createWorkflowEngine } from '../workflows/engine.ts';
import { resolveRoles } from '../workflows/roles.ts';
import { registerVoiceHandlers } from '../voice/service.ts';
import { startOrchestrator } from './start.ts';

startOrchestrator({
  argv: process.argv.slice(2),
  configure: (host, { logger }) => {
    const models = createModelRegistry({
      providers: BUILTIN_PROVIDERS,
      requestSecret: (ref, signal) => host.requestSecret(ref, signal),
      logger: logger.child({ component: 'models' }),
    });
    registerModelHandlers(host, models);
    // Bound once the task engine exists; decisions only happen inside tasks.
    const late: { tasks?: TaskManager } = {};
    const decisions = createDecisionService(host, {
      replayOptions: () => policy.replayOptions(),
      publish: (record) => late.tasks?.publishDecision(record),
      logger: logger.child({ component: 'decisions' }),
    });
    const policy = createWorkspacePolicy(host, {
      logger: logger.child({ component: 'policy' }),
      newId: () => randomUUID(),
      onDecision: (record) => decisions.record(record),
    });
    // Voice (ADR-024, VOX-1): speech models by role; polish with `roles.polish`, else `cheap`.
    const speech = createSpeechRegistry({
      requestSecret: (ref, signal) => host.requestSecret(ref, signal),
      logger: logger.child({ component: 'speech' }),
    });
    let settings = DesiideConfig.parse({});
    registerVoiceHandlers(host, {
      speech,
      config: () => settings,
      polishModel: () =>
        settings.roles.polish ? models.get(settings.roles.polish) : models.forRole('cheap'),
      logger: logger.child({ component: 'voice' }),
    });
    registerConfigUpdate(host, [
      (config) => (settings = config),
      (config) => models.configure(config),
      (config) => speech.configure(config),
      policy.onConfig,
    ]);
    const context = createContextEngine({
      workspaceRoots: () => host.session?.workspaceRoots,
      trackProcessGroup: (pid) => host.trackProcessGroup(pid),
      logger: logger.child({ component: 'context' }),
    });
    registerJevHandlers(host, {
      models,
      redactor: () => policy.redactor(),
      jevSettings: () => policy.jevSettings(),
      git: (signal) => policy.git(signal),
      sampleFiles: workspaceSampler({
        workspaceRoots: () => host.session?.workspaceRoots,
        describeFiles: (paths, signal) => context.describeFiles(paths, signal),
      }),
    });
    const workflows = createWorkflowEngine({
      roles: () => resolveRoles((role) => models.forRole(role)),
      engine: () => policy.engine,
      onDecision: (record) => policy.onDecision(record),
      describeFiles: (paths, signal) => context.describeFiles(paths, signal),
      availableModels: async (ids, signal) => {
        const { models: listed } = await models.list({ discover: false }, signal);
        return availableModels(
          listed.filter((m) => ids.includes(m.id)),
          (id) => models.config(id),
        );
      },
      redactor: () => policy.redactor(),
      newId: () => randomUUID(),
      logger: logger.child({ component: 'workflows' }),
    });
    late.tasks = registerTaskEngine(host, {
      models,
      gate: () => policy.gate,
      context,
      workflows,
      logger: logger.child({ component: 'tasks' }),
    });
  },
});
