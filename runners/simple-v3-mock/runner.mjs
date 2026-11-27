import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

async function load(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { revision: 0, entries: [] };
  }
}

async function save(file, record) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(record), { encoding: 'utf8', flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

function advance(command, request, previous) {
  const prompt = previous?.output.prompt ?? request.prompt;
  switch (command) {
    case 'start':
    case 'followup':
      if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new TypeError('Missing prompt');
      return { status: 'running', output: { prompt: request.prompt } };
    case 'step':
      if (previous.status !== 'running') throw new Error('Mock is not running');
      return {
        status: request.mandate?.awaitApproval === true ? 'awaiting_human' : 'completed',
        output: { prompt, echoed: prompt },
      };
    case 'decide':
      if (previous.status !== 'awaiting_human') throw new Error('Mock is not awaiting a decision');
      if (request.decision?.action === 'approve') return { status: 'completed', output: { prompt, approved: true } };
      if (request.decision?.action === 'reject') return { status: 'completed', output: { prompt, approved: false } };
      throw new TypeError('Expected decision.action approve or reject');
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

async function invoke(command, request) {
  if (command === 'probe') return { spiVersion: '1.0', implementation: 3 };
  const file = path.join(request.workspace, '.agent-orchestrator', 'mock-v3.json');
  const record = await load(file);
  if (record.revision && record.ticketId !== request.ticketId) throw new Error('Workspace belongs to another ticket');
  const previous = record.entries.find(entry => isDeepStrictEqual(entry.response.opaqueToken, request.opaqueToken));
  if (command === 'checkpoint') {
    if (!previous) throw new Error('Unknown checkpoint token');
    return { checkpoint: { ...previous.response.output, status: previous.response.status } };
  }
  if (typeof request.operationId !== 'string' || !request.operationId) throw new TypeError('Missing operationId');
  const replay = record.entries.find(entry => entry.request.operationId === request.operationId);
  if (replay) {
    if (command !== replay.command || !isDeepStrictEqual(request, replay.request)) {
      throw new Error('operationId was used for another request');
    }
    return replay.response;
  }
  if (command === 'start' ? record.revision !== 0 : !previous || previous !== record.entries.at(-1)) {
    throw new Error('Expected the latest committed token');
  }
  const response = advance(command, request, previous?.response);
  response.opaqueToken = [3, ++record.revision];
  record.ticketId = request.ticketId;
  record.entries.push({ command, request, response });
  await save(file, record);
  return response;
}

try {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const response = await invoke(process.argv[2], JSON.parse(input));
  process.stdout.write(JSON.stringify(response) + '\n');
} catch (error) {
  process.stderr.write(`simple-v3-mock: ${error.message}\n`);
  process.exitCode = 1;
}
