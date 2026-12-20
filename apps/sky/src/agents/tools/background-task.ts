import { z } from 'zod';
import { formatKstTimestamp } from '../../conversation/context-envelope.js';
import type { BackgroundTaskRunner } from '../../conversation/task-runner.js';
import type { SkyHome } from '../../sky-home.js';
import type { AgentToolSpec } from '../backend/types.js';
import { gateToolOutput } from './output-gate.js';

export const SPAWN_TASK_TOOL_NAME = 'spawn_task';
export const LIST_TASKS_TOOL_NAME = 'list_tasks';

export type BackgroundTaskToolDependencies = {
  getTaskRunner: () => Pick<BackgroundTaskRunner, 'spawn' | 'listTasks'> | undefined;
  sourceConversationId: string;
  skyHome?: SkyHome;
};

type SpawnTaskInput = {
  title: string;
  instruction: string;
};

const SPAWN_TASK_INPUT_SCHEMA = {
  title: z.string().min(1).describe('Short human-readable title for the background task.'),
  instruction: z
    .string()
    .min(1)
    .describe(
      'Complete, self-contained instruction for the isolated background worker to execute.',
    ),
};

export function createBackgroundTaskToolSpecs(
  deps: BackgroundTaskToolDependencies,
): AgentToolSpec[] {
  return [
    {
      name: SPAWN_TASK_TOOL_NAME,
      label: 'Spawn background task',
      description: [
        'Run a long-running or research-heavy task asynchronously in an isolated background worker.',
        'The worker has its own session and tools and will deliver its final report to the main conversation when finished.',
      ].join(' '),
      inputSchema: SPAWN_TASK_INPUT_SCHEMA,
      async execute(rawInput) {
        const input = rawInput as SpawnTaskInput;
        const title = typeof input.title === 'string' ? input.title.trim() : '';
        const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
        if (!title || !instruction) {
          return {
            content: [
              { type: 'text', text: 'Both `title` and `instruction` must be non-empty strings.' },
            ],
            isError: true,
          };
        }

        const runner = deps.getTaskRunner();
        if (!runner) {
          return {
            content: [{ type: 'text', text: 'Background task runner is unavailable.' }],
            isError: true,
          };
        }

        try {
          const task = runner.spawn({
            title,
            instruction,
            sourceConversationId: deps.sourceConversationId,
          });
          return {
            content: [
              {
                type: 'text',
                text: `Started background task "${task.title}" (id: ${task.id}). Results will be delivered to the main conversation when complete.`,
              },
            ],
            details: { task },
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: 'text', text: `Failed to start background task: ${message}` }],
            isError: true,
          };
        }
      },
    },
    {
      name: LIST_TASKS_TOOL_NAME,
      label: 'List background tasks',
      description: 'List active and recent background tasks with their status and summaries.',
      inputSchema: {},
      async execute() {
        const runner = deps.getTaskRunner();
        const tasks = runner ? runner.listTasks() : [];
        const rawText =
          tasks.length === 0
            ? 'No active or recent background tasks.'
            : tasks
                .map((task) => {
                  const started = formatKstTimestamp(task.startedAt);
                  const parts = [`${task.id}: [${task.status}] ${task.title} (started ${started})`];
                  if (task.completedAt !== undefined) {
                    parts.push(`completed ${formatKstTimestamp(task.completedAt)}`);
                  }
                  if (task.error) {
                    parts.push(`error: ${task.error}`);
                  } else if (task.summary) {
                    parts.push(`summary: ${task.summary}`);
                  }
                  if (task.spillPath) {
                    parts.push(`spillPath: ${task.spillPath}`);
                  }
                  return parts.join(' | ');
                })
                .join('\n');

        const gated = gateToolOutput({
          text: rawText,
          skyHome: deps.skyHome,
          label: LIST_TASKS_TOOL_NAME,
        });

        return {
          content: [{ type: 'text', text: gated.text }],
          details: {
            count: tasks.length,
            tasks,
          },
        };
      },
    },
  ];
}
