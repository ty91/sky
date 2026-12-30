import { Command } from 'commander';
import { doctorCommand } from './commands/doctor.js';
import { dreamCommand } from './commands/dream.js';
import { importSlackDmCommand } from './commands/import-slack-dm.js';
import { initCommand } from './commands/init.js';
import { logsCommand } from './commands/logs.js';
import { memoryCommand } from './commands/memory.js';
import { operationCommand } from './commands/operation.js';
import { pairCommand } from './commands/pair.js';
import { pushCommand } from './commands/push.js';
import { reflectCommand } from './commands/reflect.js';
import { restartCommand } from './commands/restart.js';
import { serviceCommand } from './commands/service.js';
import { startCommand } from './commands/start.js';
import { statusCommand } from './commands/status.js';
import { stopCommand } from './commands/stop.js';
import { updateCommand } from './commands/update.js';
import { PRODUCT_VERSION } from './product-version.js';

export async function runSky(userArgs: readonly string[]): Promise<void> {
  const program = new Command()
    .name('sky')
    .description('Personal AI host CLI')
    .version(PRODUCT_VERSION);

  program.addCommand(startCommand);
  program.addCommand(stopCommand);
  program.addCommand(restartCommand);
  program.addCommand(updateCommand);
  program.addCommand(statusCommand);
  program.addCommand(serviceCommand);
  program.addCommand(logsCommand);
  program.addCommand(memoryCommand);
  program.addCommand(dreamCommand);
  program.addCommand(reflectCommand);
  program.addCommand(operationCommand);
  program.addCommand(doctorCommand);
  program.addCommand(initCommand);
  program.addCommand(pairCommand);
  program.addCommand(pushCommand);
  program.addCommand(importSlackDmCommand);

  await program.parseAsync(userArgs, { from: 'user' });
}
