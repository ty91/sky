import { Command } from 'commander';
import type { DreamStep } from '../agents/dream/agent.js';
import { createOperationFromCli } from './operation-client.js';

const VALID_STEPS = new Set<DreamStep>([
  'digest',
  'synthesize',
  'tidy',
  'summarize',
  'knowledge',
]);

function assertDateKey(value: string): asserts value is string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`--date must be YYYY-MM-DD (got: ${value})`);
  }
}

function assertStep(value: string): asserts value is DreamStep {
  if (!VALID_STEPS.has(value as DreamStep)) {
    throw new Error(
      `--step must be "digest", "synthesize", "tidy", "summarize", or "knowledge" (got: ${value})`,
    );
  }
}

export const dreamCommand = new Command('dream')
  .description('Run the Dream Agent (L3 — digest, synthesize, and tidy, silent)')
  .option('--date <YYYY-MM-DD>', 'Target KST date (defaults to yesterday)')
  .option('--step <step>', 'Only run one step: digest | synthesize | tidy')
  .option('--detach', 'Print the operation ID without waiting for completion')
  .action(async (opts: { date?: string; step?: string; detach?: boolean }) => {
    if (opts.date) assertDateKey(opts.date);
    let step: DreamStep | undefined;
    if (opts.step) {
      assertStep(opts.step);
      step = opts.step;
    }

    await createOperationFromCli(
      {
        type: 'dream',
        ...(opts.date ? { date: opts.date } : {}),
        ...(step ? { step } : {}),
      },
      { detach: opts.detach === true },
    );
  });
