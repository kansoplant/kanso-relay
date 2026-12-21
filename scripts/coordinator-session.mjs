#!/usr/bin/env node
// Agent-side explicit checkpoint publication and takeover/retirement receipts.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolveConfigPath, resolveCoordinatorWorkspace } from './relay-agent.mjs';
import { coordinatorCommand } from '../apps/orca-wake/src/coordinator-checkpoint.mjs';

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command, ...args] = argv;
  const values = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--quiescent') { values.quiescent = true; continue; }
    if (!['--file', '--epoch', '--verified-head'].includes(args[i]) || !args[i + 1]) throw Object.assign(new Error('invalid_arguments'), { code: 'invalid_arguments' });
    values[args[i].slice(2)] = args[++i];
  }
  const configPath = resolveConfigPath({ env });
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  return coordinatorCommand({ workspace: resolveCoordinatorWorkspace(), recipient: config.agentHandle,
    terminal: env.ORCA_TERMINAL_HANDLE, command, file: values.file, epoch: values.epoch,
    verifiedHead: values['verified-head'], quiescent: values.quiescent });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await main())); }
  catch (e) { console.error('coordinator-session: ' + (e.code ?? 'coordinator_command_failed')); process.exitCode = 1; }
}
