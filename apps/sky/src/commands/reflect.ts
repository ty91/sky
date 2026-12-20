import { Command } from 'commander';
import type { ReflectionPeriod } from '../agents/reflection/agent.js';
import { isMonthKey, isWeekKey } from '../agents/reflection/period.js';
import { createOperationFromCli } from './operation-client.js';

function assertPeriod(value: string): asserts value is ReflectionPeriod {
  if (value !== 'weekly' && value !== 'monthly') {
    throw new Error(`--period must be "weekly" or "monthly" (got: ${value})`);
  }
}

function assertTargetKey(period: ReflectionPeriod, value: string): void {
  if (period === 'weekly' && !isWeekKey(value)) {
    throw new Error(`--key must be YYYY-Www for weekly reflection (got: ${value})`);
  }
  if (period === 'monthly' && !isMonthKey(value)) {
    throw new Error(`--key must be YYYY-MM for monthly reflection (got: ${value})`);
  }
}

export const reflectCommand = new Command('reflect')
  .description('Run the Reflection Agent (L4 — weekly/monthly reflection & vault gardening)')
  .option('--period <period>', 'Reflection period: weekly | monthly', 'weekly')
  .option('--key <key>', 'Target key (YYYY-Www for weekly, YYYY-MM for monthly)')
  .option('--detach', 'Print the operation ID without waiting for completion')
  .action(async (opts: { period?: string; key?: string; detach?: boolean }) => {
    const rawPeriod = opts.period ?? 'weekly';
    assertPeriod(rawPeriod);
    if (opts.key) {
      assertTargetKey(rawPeriod, opts.key);
    }

    await createOperationFromCli(
      {
        type: 'reflection',
        period: rawPeriod,
        ...(opts.key ? { targetKey: opts.key } : {}),
      },
      { detach: opts.detach === true },
    );
  });
