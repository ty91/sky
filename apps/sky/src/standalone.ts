import { runEntrypoint, runSelectedRuntime } from './runtime-entrypoint.js';

const firstArgument = process.argv[1];
const userArgs = process.argv.slice(firstArgument?.startsWith('/$bunfs/') ? 2 : 1);

await runEntrypoint(() => runSelectedRuntime(process.argv0, userArgs));
