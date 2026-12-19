import { Command } from 'commander';
import { createOperationFromCli } from './operation-client.js';

export const memoryCommand = new Command('memory')
  .description('Run the Memory Agent (L2 working memory)')
  .option('--detach', 'Print the operation ID without waiting for completion')
  .action((options: { detach?: boolean }) =>
    createOperationFromCli({ type: 'memory' }, { detach: options.detach === true }),
  );
