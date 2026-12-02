#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buffer } from 'node:stream/consumers';
import { decodeUtf8, parseJson, readUtf8Json } from '../src/read-json.mjs';
import { createHost, createTools, serveMcp } from '../hosts/mcp-server.mjs';
import { createRemoteHost, startLocalService } from '../hosts/local-service.mjs';
import { createAutoHost, stopAutoService } from '../hosts/auto-host.mjs';
import { createHostAdapter } from '../hosts/adapter.mjs';

const usage = `Usage: orch [options] <command>

Options:
  --standalone                Advanced: run an exclusive in-process host without background service
  --connect URL               Send commands to a running loopback service
  --token TOKEN               Service token (or ORCH_SERVICE_TOKEN)
  --port N                    Listening port for serve (default: random available port)
  --root PATH                 Source checkout or directory
  --project-config FILE       Load shared runner and executor settings from a local JSON file
  --store PATH                Engine store file
  --runners PATH              Runner directory or manifest (repeatable)
  --models ID,ID               Ordered role model pool
  --role-command JSON          Role executable and arguments as a JSON array
  --role-backends FILE         Map configured models to role executors in a local JSON file
  --max-operations N          Per-ticket operation budget (default 200)
  --max-concurrency N         Maximum simultaneous runner / role operations (default 2)
  --opencode EXECUTABLE        Use an OpenCode V1 executable for roles

Commands:
  stop                        Gracefully stop this project's background scheduler
  serve                       Run the scheduler until SIGINT / SIGTERM
  runners
  tools                       Print the versioned host tool catalog; does not start a scheduler
  call <tool-name>            Call a catalog tool with a JSON object from stdin
  submit [--runner RUNNER] [--mandate JSON] [--subscription KEY] <prompt>
  message [--mode auto|new|followup] [--ticket ID] [--subscription KEY]
          [--message-id ID] [--runner RUNNER] [--mandate JSON] <prompt>
  goal <goal.json>            Queue a DAG with explicit artifact imports / exports
  dispatch <dispatch.json>    Accept one message plan atomically; replay with the same requestId
  inbox
  status [ticket-id | --goal goal-id | --request-id dispatch-id]
  pause <ticket-id> [reason] [--request-id ID]
  resume <ticket-id> [--request-id ID]
  cancel <ticket-id> [reason] [--request-id ID]
  retry-role <ticket-id> <recovery-id> <reconciliation reason>
  checkpoint <ticket-id>
  decide <ticket-id> <approve|reject> [feedback] [--checkpoint-id ID]  (or pass a JSON decision)
  pump
  mcp`;

async function main() {
  const { values, positionals: [command, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      connect: { type: 'string' },
      standalone: { type: 'boolean' },
      token: { type: 'string' },
      port: { type: 'string' },
      root: { type: 'string' },
      'project-config': { type: 'string' },
      store: { type: 'string' },
      runners: { type: 'string', multiple: true },
      models: { type: 'string' },
      'role-command': { type: 'string' },
      'role-backends': { type: 'string' },
      opencode: { type: 'string' },
      runner: { type: 'string' },
      mandate: { type: 'string' },
      subscription: { type: 'string' },
      goal: { type: 'string' },
      mode: { type: 'string' },
      ticket: { type: 'string' },
      'message-id': { type: 'string' },
      'request-id': { type: 'string' },
      'checkpoint-id': { type: 'string' },
      'max-concurrency': { type: 'string' },
      'max-operations': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !command) {
    process.stdout.write(usage + '\n');
    return;
  }
  const commandOptions = { pause: ['request-id'], resume: ['request-id'], cancel: ['request-id'], submit: ['runner', 'mandate', 'subscription'],
    status: ['goal', 'request-id'], decide: ['checkpoint-id'],
    message: ['runner', 'mandate', 'subscription', 'mode', 'ticket', 'message-id'] };
  for (const name of ['runner', 'mandate', 'subscription', 'goal', 'mode', 'ticket', 'message-id', 'request-id', 'checkpoint-id']) {
    if (values[name] !== undefined && !commandOptions[command]?.includes(name)) {
      throw new Error(`--${name} is invalid for ${command}`);
    }
  }
  if (command === 'tools') {
    if (args.length || Object.keys(values).length) throw new Error('tools takes no arguments or options');
    const { protocolVersion, instructions, listTools } = createHostAdapter();
    process.stdout.write(JSON.stringify({ protocolVersion, instructions, tools: listTools() }, null, 2) + '\n');
    return;
  }
  const url = values.connect ?? process.env.ORCH_SERVICE_URL;
  if (values.standalone && (url || command === 'serve' || command === 'stop')) throw new Error('--standalone cannot use --connect, serve or stop');
  if (values.port !== undefined && command !== 'serve') throw new Error('--port is only valid for serve');
  if (command === 'serve' && url) throw new Error('serve cannot use --connect / ORCH_SERVICE_URL');
  if (url && ['root', 'project-config', 'store', 'runners', 'models', 'role-command', 'role-backends', 'opencode', 'max-concurrency', 'max-operations'].some(key => values[key] !== undefined)) {
    throw new Error('Remote commands cannot configure the service root, store, runners or execution policy');
  }
  const options = {
    root: values.root, store: values.store, runners: values.runners,
    projectConfig: values['project-config'],
    models: values.models?.split(',').map(model => model.trim()),
    roleCommand: values['role-command'] === undefined ? undefined : JSON.parse(values['role-command']),
    roleBackends: values['role-backends'],
    ...(values['max-concurrency'] === undefined ? {} : { maxConcurrency: Number(values['max-concurrency']) }),
    ...(values['max-operations'] === undefined ? {} : { maxOperations: Number(values['max-operations']) }),
    opencode: values.opencode, autoPump: command === 'mcp',
  };
  if (command === 'serve') {
    if (args.length) throw new Error('serve takes no positional arguments');
    const service = await startLocalService({ ...options,
      port: values.port === undefined ? 0 : Number(values.port),
      ...((values.token ?? process.env.ORCH_SERVICE_TOKEN) === undefined ? {} : { token: values.token ?? process.env.ORCH_SERVICE_TOKEN }),
    });
    process.stdout.write(JSON.stringify({ url: service.url, token: service.token }) + '\n');
    await Promise.race([service.closed, new Promise(resolve => {
      const stop = () => {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })]);
    await service.close();
    return;
  }
  if (command === 'stop') {
    if (args.length || url) throw new Error("stop uses this project service; do not pass arguments or --connect");
    process.stdout.write(JSON.stringify(await stopAutoService(options)) + '\n');
    return;
  }
  const host = url ? createRemoteHost({ url, token: values.token ?? process.env.ORCH_SERVICE_TOKEN }) : values.standalone ? await createHost(options) : await createAutoHost(options);
  try {
    const tools = createTools(host);
    const run = (name, args) => tools.get(`orch_${name}`).execute(args);
    const arity = (min, max = min) => {
      if (args.length < min || args.length > max) throw new Error(`Invalid arguments for ${command}. See orch --help`);
    };
    let result;
    switch (command) {
      case 'call': {
        arity(1);
        const tool = tools.get(args[0]);
        if (!tool) throw new Error(`Unknown orchestrator tool: ${args[0]}`);
        const input = decodeUtf8(await buffer(process.stdin), 'stdin');
        result = await tool.execute(input.trim() ? parseJson(input) : {});
        break;
      }
      case 'runners':
        arity(0);
        result = await run('list_runners');
        break;
      case 'submit': {
        const runnerId = values.runner ?? args.shift();
        arity(1, Infinity);
        result = await run('submit_task', {
          runnerId, prompt: args.join(' '),
          ...(values.mandate === undefined ? {} : { mandate: parseJson(values.mandate) }),
          ...(values.subscription === undefined ? {} : { subscriptionKey: values.subscription }),
        });
        break;
      }
      case 'message':
        arity(1, Infinity);
        result = await run('route_message', {
          prompt: args.join(' '),
          ...(values.runner === undefined ? {} : { runnerId: values.runner }),
          ...(values.mandate === undefined ? {} : { mandate: parseJson(values.mandate) }),
          ...(values.subscription === undefined ? {} : { subscriptionKey: values.subscription }),
          ...(values.ticket === undefined ? {} : { ticketId: values.ticket }),
          ...(values.mode === undefined ? {} : { mode: values.mode }),
          ...(values['message-id'] === undefined ? {} : { messageId: values['message-id'] }),
        });
        break;
      case 'goal':
        arity(1);
        result = await run('submit_goal_dag', await readUtf8Json(args[0]));
        break;
      case 'dispatch':
        arity(1);
        result = await run('dispatch', await readUtf8Json(args[0]));
        break;
      case 'inbox':
        arity(0);
        result = await run('inbox');
        break;
      case 'status':
        arity(0, 1);
        result = await run('status', {
          ...(args.length ? { ticketId: args[0] } : {}),
          ...(values.goal === undefined ? {} : { goalId: values.goal }),
          ...(values['request-id'] === undefined ? {} : { requestId: values['request-id'] }),
        });
        break;
      case 'pause':
      case 'resume':
      case 'cancel':
        arity(1, command === 'resume' ? 1 : Infinity);
        result = await run('control_task', { ticketId: args[0], action: command,
          ...(values['request-id'] === undefined ? {} : { requestId: values['request-id'] }),
          ...(args.length > 1 ? { reason: args.slice(1).join(' ') } : {}) });
        break;
      case 'checkpoint':
        arity(1);
        result = await run('checkpoint', { ticketId: args[0] });
        break;
      case 'retry-role':
        arity(3, Infinity);
        result = await run('retry_role', { ticketId: args[0], recoveryId: args[1], reason: args.slice(2).join(' ') });
        break;
      case 'decide': {
        arity(2, Infinity);
        const [ticketId, action, ...feedback] = args;
        const decision = feedback.length || !action.trimStart().startsWith('{')
          ? { action, ...(feedback.length ? { feedback: feedback.join(' ') } : {}) }
          : parseJson(action);
        result = await run('decide', { ticketId, decision,
          ...(values['checkpoint-id'] === undefined ? {} : { checkpointId: values['checkpoint-id'] }) });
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
  } finally { await host.close(); }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`orch: ${error.message}\n`);
  process.exitCode = 1;
}
