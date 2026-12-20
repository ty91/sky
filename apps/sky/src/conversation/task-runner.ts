import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentSessionFactory } from '../agents/backend/types.js';
import {
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  gateToolOutput,
} from '../agents/tools/output-gate.js';
import type { AgentConfig } from '../agents/types.js';
import type { RuntimeController } from '../runtime/controller.js';
import type { SkyHome } from '../sky-home.js';
import {
  MAX_MEMORY_CHARS,
  formatKstTurnClock,
  truncateText,
} from './context-envelope.js';
import type { HostEventBus } from './events.js';
import { createConversationManager } from './manager.js';
import { RuntimeDrainingError, type ConversationService } from './service.js';
import type { BackgroundTaskStatus, BackgroundTaskSummary } from './types.js';

export type { BackgroundTaskStatus, BackgroundTaskSummary };

const DEFAULT_MAX_RETAINED_TASKS = 20;
const MAX_TASK_SUMMARY_CHARS = 1_500;
const SPAWN_TASK_TOOL_NAME = 'spawn_task';

export type SpawnBackgroundTaskInput = {
  title: string;
  instruction: string;
  sourceConversationId: string;
};

export type BackgroundTaskRunnerOptions = {
  createSession: AgentSessionFactory;
  defaultCwd: string;
  workspace?: string;
  skyHome?: SkyHome;
  conversationService: Pick<ConversationService, 'deliverProactiveMessage'>;
  eventBus: HostEventBus;
  runtimeController?: Pick<RuntimeController, 'lease'>;
  agentConfigFactory: () => AgentConfig;
  now?: () => number;
  createId?: () => string;
  maxRetainedTasks?: number;
  maxOutputChars?: number;
};

export type BackgroundTaskRunner = {
  spawn(input: SpawnBackgroundTaskInput): BackgroundTaskSummary;
  listTasks(): BackgroundTaskSummary[];
  getTask(id: string): BackgroundTaskSummary | undefined;
  cancelTask(id: string): Promise<boolean>;
  waitForTask(id: string): Promise<BackgroundTaskSummary | undefined>;
  closeAll(): Promise<void>;
};

function readMemoryFile(workspace: string | undefined): string | undefined {
  if (!workspace) return undefined;
  try {
    const raw = readFileSync(path.join(workspace, 'MEMORY.md'), 'utf8').trim();
    if (!raw) return undefined;
    return truncateText(raw, MAX_MEMORY_CHARS);
  } catch {
    return undefined;
  }
}

function buildWorkerPrompt(params: {
  title: string;
  instruction: string;
  workspace?: string;
  nowMs: number;
}): string {
  const sections: string[] = [];
  const memory = readMemoryFile(params.workspace);
  if (memory) {
    sections.push(`<worker-context>\n[MEMORY.md]\n${memory}\n</worker-context>`);
  }
  sections.push(formatKstTurnClock(params.nowMs));
  sections.push(
    [
      '<background-task>',
      `Title: ${params.title}`,
      'You are running as an isolated background worker spawned from Sky. Complete the instruction thoroughly and respond with a concise, actionable final report for 태영님.',
      '',
      `Instruction:\n${params.instruction}`,
      '</background-task>',
    ].join('\n'),
  );
  return sections.join('\n\n');
}

function stripSpawnTaskTool(agent: AgentConfig): AgentConfig {
  const tools = agent.tools?.filter((name) => name !== SPAWN_TASK_TOOL_NAME);
  const baseCustomFactory = agent.customToolsFactory;
  return {
    ...agent,
    ...(tools !== undefined ? { tools } : {}),
    ...(baseCustomFactory
      ? {
          customToolsFactory: (context) =>
            baseCustomFactory(context).filter((spec) => spec.name !== SPAWN_TASK_TOOL_NAME),
        }
      : {}),
  };
}

function cloneTask(task: BackgroundTaskSummary): BackgroundTaskSummary {
  return { ...task };
}

function buildConciseSummary(rawText: string, spilled: boolean, spillPath?: string): string {
  if (!spilled) {
    return truncateText(rawText, MAX_TASK_SUMMARY_CHARS);
  }
  const spillNote = spillPath ? `\n\n[Full output saved to ${spillPath}]` : '';
  const bodyLimit = Math.max(200, MAX_TASK_SUMMARY_CHARS - spillNote.length);
  return `${truncateText(rawText, bodyLimit)}${spillNote}`;
}

export function createBackgroundTaskRunner(
  options: BackgroundTaskRunnerOptions,
): BackgroundTaskRunner {
  const now = options.now ?? Date.now;
  const createId = options.createId ?? randomUUID;
  const maxRetainedTasks = options.maxRetainedTasks ?? DEFAULT_MAX_RETAINED_TASKS;
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS;
  const workspace = options.workspace ?? options.defaultCwd;

  const manager = createConversationManager({
    defaultCwd: options.defaultCwd,
    createSession: options.createSession,
  });

  const tasks: BackgroundTaskSummary[] = [];
  const taskById = new Map<string, BackgroundTaskSummary>();
  const workerConvByTaskId = new Map<string, string>();
  const inFlightByTaskId = new Map<string, Promise<void>>();
  const cancelledIds = new Set<string>();
  let closed = false;

  const emitTaskUpdated = (task: BackgroundTaskSummary): void => {
    options.eventBus.publish({ type: 'task_updated', task: cloneTask(task) });
  };

  const pruneTasks = (): void => {
    while (tasks.length > maxRetainedTasks) {
      let removeIndex = -1;
      for (let i = tasks.length - 1; i >= 0; i -= 1) {
        if (tasks[i]!.status !== 'running') {
          removeIndex = i;
          break;
        }
      }
      if (removeIndex === -1) break;
      const [removed] = tasks.splice(removeIndex, 1);
      if (removed) {
        taskById.delete(removed.id);
      }
    }
  };

  const markCancelled = (task: BackgroundTaskSummary): void => {
    if (task.status !== 'running') return;
    task.status = 'cancelled';
    task.completedAt = now();
    emitTaskUpdated(task);
    pruneTasks();
  };

  return {
    spawn(input) {
      if (closed) {
        throw new RuntimeDrainingError();
      }
      const lease = options.runtimeController?.lease('background_task');
      if (options.runtimeController && !lease) {
        throw new RuntimeDrainingError();
      }

      const id = createId();
      const startedAt = now();
      const title = input.title.trim() || 'Background task';
      const task: BackgroundTaskSummary = {
        id,
        title,
        status: 'running',
        sourceConversationId: input.sourceConversationId,
        startedAt,
      };

      tasks.unshift(task);
      taskById.set(id, task);
      pruneTasks();
      emitTaskUpdated(task);

      const workerConversationId = manager.create({ id: `task:${id}` });
      workerConvByTaskId.set(id, workerConversationId);

      const runPromise = (async () => {
        try {
          const workerAgent = stripSpawnTaskTool(options.agentConfigFactory());
          const prompt = buildWorkerPrompt({
            title,
            instruction: input.instruction,
            workspace,
            nowMs: startedAt,
          });
          const result = await manager.runTurn(workerConversationId, workerAgent, prompt);

          if (cancelledIds.has(id) || result.kind === 'interrupted') {
            markCancelled(task);
            return;
          }

          if (result.kind === 'error') {
            if (task.status === 'running') {
              task.status = 'failed';
              task.completedAt = now();
              task.error = result.error.message;
              emitTaskUpdated(task);
              pruneTasks();
            }
            return;
          }

          const rawText = result.text.trim() || '(결과 없음)';
          const gated = gateToolOutput({
            text: rawText,
            skyHome: options.skyHome,
            label: `background_task:${title}`,
            maxChars: maxOutputChars,
          });
          const conciseSummary = buildConciseSummary(rawText, gated.spilled, gated.spillPath);

          if (cancelledIds.has(id)) {
            markCancelled(task);
            return;
          }

          task.status = 'completed';
          task.completedAt = now();
          task.summary = conciseSummary;
          if (gated.spillPath !== undefined) {
            task.spillPath = gated.spillPath;
          }
          emitTaskUpdated(task);
          pruneTasks();

          try {
            options.conversationService.deliverProactiveMessage({
              text: `[백그라운드 작업 완료: ${title}]\n\n${gated.text}`,
              deltaKind: 'task_completed',
              sourceId: task.id,
              deltaSummary: `[백그라운드 작업 완료: ${title}]\n${conciseSummary}`,
            });
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            console.warn(`[task-runner] failed to deliver task ${task.id} completion: ${reason}`);
          }
        } catch (error) {
          if (cancelledIds.has(id)) {
            markCancelled(task);
          } else if (task.status === 'running') {
            task.status = 'failed';
            task.completedAt = now();
            task.error = error instanceof Error ? error.message : String(error);
            emitTaskUpdated(task);
            pruneTasks();
          }
        } finally {
          workerConvByTaskId.delete(id);
          inFlightByTaskId.delete(id);
          cancelledIds.delete(id);
          await manager.close(workerConversationId).catch(() => undefined);
          lease?.release();
        }
      })();

      inFlightByTaskId.set(id, runPromise);
      return cloneTask(task);
    },

    listTasks() {
      return tasks.map(cloneTask);
    },

    getTask(id) {
      const task = taskById.get(id);
      return task ? cloneTask(task) : undefined;
    },

    async cancelTask(id) {
      const task = taskById.get(id);
      if (!task || task.status !== 'running') {
        return false;
      }
      cancelledIds.add(id);
      markCancelled(task);
      const workerConversationId = workerConvByTaskId.get(id);
      if (workerConversationId) {
        await manager.abort(workerConversationId).catch(() => undefined);
      }
      return true;
    },

    async waitForTask(id) {
      const pending = inFlightByTaskId.get(id);
      if (pending) {
        await pending;
      }
      const task = taskById.get(id);
      return task ? cloneTask(task) : undefined;
    },

    async closeAll() {
      closed = true;
      for (const task of tasks) {
        if (task.status === 'running') {
          cancelledIds.add(task.id);
          markCancelled(task);
        }
      }
      await manager.closeAll();
      await Promise.allSettled(Array.from(inFlightByTaskId.values()));
    },
  };
}
