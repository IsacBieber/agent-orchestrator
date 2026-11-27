#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createHost, createTools, serveMcp } from '../hosts/mcp-server.mjs';

const usage = `Usage: orch [options] <command>

Options:
  --root PATH                 Source checkout or directory
  --store PATH                Engine store file
  --runners PATH              Runner directory or manifest (repeatable)
  --models ID,ID               Ordered role model pool
  --role-command JSON          Role executable and arguments as a JSON array
  --opencode EXECUTABLE        Use an OpenCode V1 executable for roles

Commands:
  runners
  submit [--runner RUNNER] [--mandate JSON] [--subscription KEY] <prompt>
  status [ticket-id | --goal goal-id]
  checkpoint <ticket-id>
  decide <ticket-id> <approve|reject> [feedback]  (or pass a JSON decision)
  pump
  mcp`;

async function main() {
  const { values, positionals: [command, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      store: { type: 'string' },
      runners: { type: 'string', multiple: true },
      models: { type: 'string' },
      'role-command': { type: 'string' },
      opencode: { type: 'string' },
      runner: { type: 'string' },
      mandate: { type: 'string' },
      subscription: { type: 'string' },
      goal: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !command) {
    process.stdout.write(usage + '\n');
    return;
  }
  const commandOptions = { submit: ['runner', 'mandate', 'subscription'], status: ['goal'] };
  for (const name of ['runner', 'mandate', 'subscription', 'goal']) {
    if (values[name] !== undefined && !commandOptions[command]?.includes(name)) {
      throw new Error(`--${name} is invalid for ${command}`);
    }
  }
  const host = await createHost({
    root: values.root, store: values.store, runners: values.runners,
    models: values.models?.split(',').map(model => model.trim()),
    roleCommand: values['role-command'] === undefined ? undefined : JSON.parse(values['role-command']),
    opencode: values.opencode, autoPump: command === 'mcp',
  });
  const tools = createTools(host);
  const run = (name, args) => tools.get(`orch_${name}`).execute(args);
  const arity = (min, max = min) => {
    if (args.length < min || args.length > max) throw new Error(`Invalid arguments for ${command}. See orch --help`);
  };
  let result;
  switch (command) {
    case 'runners':
      arity(0);
      result = await run('list_runners');
      break;
    case 'submit': {
      const runnerId = values.runner ?? args.shift();
      arity(1, Infinity);
      result = await run('submit_task', {
        runnerId, prompt: args.join(' '),
        ...(values.mandate === undefined ? {} : { mandate: JSON.parse(values.mandate) }),
        ...(values.subscription === undefined ? {} : { subscriptionKey: values.subscription }),
      });
      break;
    }
    case 'status':
      arity(0, 1);
      result = await run('status', {
        ...(args.length ? { ticketId: args[0] } : {}),
        ...(values.goal === undefined ? {} : { goalId: values.goal }),
      });
      break;
    case 'checkpoint':
      arity(1);
      result = await run('checkpoint', { ticketId: args[0] });
      break;
    case 'decide': {
      arity(2, Infinity);
      const [ticketId, action, ...feedback] = args;
      const decision = feedback.length || !action.trimStart().startsWith('{')
        ? { action, ...(feedback.length ? { feedback: feedback.join(' ') } : {}) }
        : JSON.parse(action);
      result = await run('decide', { ticketId, decision });
      break;
    }
    case 'pump':
      arity(0);
      result = await run('pump', { wait: true });
      break;
    case 'mcp':
      arity(0);
      await serveMcp(host);
      return;
    default:
      throw new Error(`Unknown command: ${command}. See orch --help`);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try {
  await main();
} catch (error) {
  process.stderr.write(`orch: ${error.message}\n`);
  process.exitCode = 1;
}
