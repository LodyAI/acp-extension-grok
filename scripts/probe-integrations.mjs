// Opt-in end-to-end probe: official Grok + production adapter, isolated
// config/history, loopback synthetic model, zero account credentials or sleeps.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import manifest from '../runtime-manifest.json' with { type: 'json' };

if (!process.env.GROK_PATH) throw new Error('Set GROK_PATH to the official binary');
const grokPath = resolve(process.env.GROK_PATH);
const adapter = resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.js');
const binaryHash = createHash('sha256')
  .update(await readFile(grokPath))
  .digest('hex');

const root = await mkdtemp(join(tmpdir(), 'grok-integrations-probe-'));
const cwd = join(root, 'workspace');
await mkdir(cwd, { recursive: true });

let scenario = 'idle';
const issued = new Set();
let subagentSpawned = false;
let childRanCmd = false;

const server = createServer(async (req, res) => {
  try {
    let input = '';
    for await (const chunk of req) input += chunk;
    const body = input ? JSON.parse(input) : {};
    if (req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'probe-model', object: 'model' }] }));
      return;
    }
    const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? t.name);
    const envelope = {
      id: `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      created: 1700000000,
      model: 'probe-model',
    };
    const sendReply = (msg, finish = 'stop') => {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            ...envelope,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: msg, finish_reason: finish }],
          })}\n\n`
        );
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ...envelope,
            object: 'chat.completion',
            choices: [{ index: 0, message: msg, finish_reason: finish }],
          })
        );
      }
    };
    const isAgent = toolNames.includes('run_terminal_command');
    if (toolNames.length === 1 && toolNames[0] === 'session_title') {
      sendReply({ role: 'assistant', content: 'E2E Auto Title' });
      return;
    }

    const firstUser = (body.messages ?? []).find((m) => m.role === 'user');
    const firstText =
      typeof firstUser?.content === 'string'
        ? firstUser.content
        : JSON.stringify(firstUser?.content ?? '');
    const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
    const lastText =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : JSON.stringify(lastUser?.content ?? '');

    if (isAgent && scenario === 'retry' && lastText.includes('Trigger retry') && !issued.has('retry')) {
      issued.add('retry');
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
      res.end(JSON.stringify({ error: { message: 'Synthetic 429', type: 'rate_limit_error' } }));
      return;
    }
    if (isAgent && scenario === 'ask' && lastText.includes('Ask me') && !issued.has('ask')) {
      issued.add('ask');
      sendReply(
        {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'tc-e2e-ask',
              type: 'function',
              function: {
                name: 'ask_user_question',
                arguments: JSON.stringify({
                  questions: [
                    {
                      header: 'Env',
                      question: 'Target environment?',
                      options: [
                        { label: 'Staging', description: 'Staging cluster' },
                        { label: 'Prod', description: 'Production' },
                      ],
                      multiSelect: false,
                    },
                    {
                      header: 'Checks',
                      question: 'Checks to run?',
                      options: [
                        { label: 'Lint', description: 'Linter' },
                        { label: 'Test', description: 'Unit tests' },
                      ],
                      multiSelect: true,
                    },
                  ],
                }),
              },
            },
          ],
        },
        'tool_calls'
      );
      return;
    }
    if (isAgent && scenario === 'bg_cmd' && lastText.includes('Run bg') && !issued.has('bg_cmd')) {
      issued.add('bg_cmd');
      sendReply(
        {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'tc-e2e-bg',
              type: 'function',
              function: {
                name: 'run_terminal_command',
                arguments: JSON.stringify({
                  command: 'sleep 0.4 && echo e2e-bg-ok',
                  description: 'E2E bg job',
                  block_until_ms: 80,
                }),
              },
            },
          ],
        },
        'tool_calls'
      );
      return;
    }
    if (isAgent && scenario === 'subagent_perm') {
      if (firstText.includes('E2E_SUBAGENT_CHILD')) {
        if (!childRanCmd) {
          childRanCmd = true;
          sendReply(
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'tc-e2e-child-cmd',
                  type: 'function',
                  function: {
                    name: 'run_terminal_command',
                    arguments: JSON.stringify({
                      command: 'printf ok > child_e2e.txt',
                      description: 'Child cmd',
                      block_until_ms: 5000,
                    }),
                  },
                },
              ],
            },
            'tool_calls'
          );
          return;
        }
        sendReply({ role: 'assistant', content: 'Child done.' });
        return;
      }
      if (!subagentSpawned && lastText.includes('Spawn child')) {
        subagentSpawned = true;
        sendReply(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'tc-e2e-spawn',
                type: 'function',
                function: {
                  name: 'spawn_subagent',
                  arguments: JSON.stringify({
                    prompt: 'E2E_SUBAGENT_CHILD',
                    description: 'E2E Child',
                    background: false,
                  }),
                },
              },
            ],
          },
          'tool_calls'
        );
        return;
      }
      sendReply({ role: 'assistant', content: 'Parent done.' });
      return;
    }
    if (scenario === 'compact') {
      sendReply({
        role: 'assistant',
        content: [
          '## E2E Conversation Summary',
          '- Completed synthetic retry test after HTTP 429 rate-limit response and verified automatic recovery with full activity lifecycle tracking.',
          '- Answered multi-question user elicitation prompt selecting Staging environment and [Lint, Test] checks through standard ACP form elicitation.',
          '- Executed a background shell command exceeding block_until_ms, observed task_backgrounded and task_completed transitions, and verified autonomous post-completion wakeup.',
          '- Spawned a child subagent, intercepted its permission request via x.ai/requestingSessionId, and verified subagent event normalization.',
          '- Exercised autonomous goal creation and clearing through Core prompt goalControl metadata and verified goal_updated translations.',
          '- Verified canonical ImageGeneration tool identity mapping on image_gen tool calls.',
          '- Current workspace state is clean and ready for final session/close verification.',
        ].join('\n'),
      });
      return;
    }
    if (isAgent && scenario === 'image_gen' && lastText.includes('Draw circle') && !issued.has('image_gen')) {
      issued.add('image_gen');
      sendReply(
        {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'tc-e2e-img',
              type: 'function',
              function: { name: 'image_gen', arguments: JSON.stringify({ prompt: 'Blue circle' }) },
            },
          ],
        },
        'tool_calls'
      );
      return;
    }

    const lastTool = [...(body.messages ?? [])].reverse().find((m) => m.role === 'tool');
    sendReply({
      role: 'assistant',
      content: lastTool
        ? `Observed: ${lastTool.content}`
        : `Reply (${scenario}). `.repeat(12),
    });
  } catch (err) {
    if (!res.writableEnded) {
      res.writeHead(500);
      res.end(String(err));
    }
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
await writeFile(
  join(root, 'config.toml'),
  `[models]\ndefault="probe-model"\n[model.probe-model]\nmodel="probe-model"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\napi_key="synthetic-probe-key"\ncontext_window=128000\n`
);

const child = spawn(process.execPath, [adapter], {
  cwd,
  env: {
    PATH: process.env.PATH,
    HOME: root,
    GROK_HOME: root,
    GROK_PATH: grokPath,
    GROK_SANDBOX_MODE: 'off',
    GROK_DISABLE_AUTOUPDATER: '1',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr = (stderr + String(chunk)).slice(-12000);
  if (process.env.PROBE_DEBUG) console.error('NATIVE', String(chunk));
});
const exited = new Promise((r) => child.once('close', r));

const pending = new Map();
const events = [];
const waiters = new Set();
let nextId = 0;
let sawElicitation = null;
let sawChildPerm = null;

function pushEvent(msg) {
  events.push(msg);
  for (const waiter of [...waiters]) {
    if (waiter.predicate(msg)) {
      clearTimeout(waiter.timer);
      waiters.delete(waiter);
      waiter.resolve(msg);
    }
  }
}

function waitFor(label, predicate, timeoutMs = 10000) {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const waiter = {
      predicate,
      resolve,
      timer: setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`Timed out waiting for ${label}: ${stderr}`));
      }, timeoutMs),
    };
    waiters.add(waiter);
  });
}

const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
const rl = createInterface({ input: child.stdout });
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method && msg.id !== undefined) {
    pushEvent(msg);
    if (msg.method === 'elicitation/create') {
      sawElicitation = msg;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { action: 'accept', content: { q0: 'Staging', q1: ['Lint', 'Test'] } },
      });
    } else if (msg.method === 'session/request_permission') {
      if (msg.params?._meta?.lody?.subagentRunId) sawChildPerm = msg;
      const allow =
        msg.params?.options?.find((o) => o.kind === 'allow_once') ?? msg.params?.options?.[0];
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          outcome: allow
            ? { outcome: 'selected', optionId: allow.optionId }
            : { outcome: 'cancelled' },
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unsupported probe client request: ${msg.method}` },
      });
    }
  } else if (msg.method) {
    pushEvent(msg);
  } else {
    pending.get(msg.id)?.(msg);
  }
});

child.on('close', () => {
  for (const settle of pending.values()) settle({ error: { message: `Adapter exited: ${stderr}` } });
  for (const waiter of [...waiters]) {
    clearTimeout(waiter.timer);
    waiters.delete(waiter);
  }
});

function req(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out: ${stderr}`));
    }, 20000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      pending.delete(id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

try {
  const init = await req('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      elicitation: { form: {} },
      plan: {},
      _meta: {
        clientIdentifier: 'lody:e2e',
        lody: { subagentEvents: { version: 1 }, elicitation: { version: 1, answerNotes: true } },
      },
    },
    _meta: { clientIdentifier: 'lody:e2e' },
  });
  assert.equal(init._meta.agentVersion, manifest.officialRuntime.version);
  assert.deepEqual(init.agentCapabilities._meta.lody.tasks, {
    version: 1,
    scheduled: true,
    background: true,
  });
  assert.deepEqual(init.agentCapabilities._meta.lody.compaction, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionActivity, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.goal, {
    version: 1,
    actions: ['set', 'pause', 'resume', 'clear'],
    promptActions: ['set', 'pause', 'resume', 'clear'],
  });
  console.log(`PASS initialize capabilities on Grok ${manifest.officialRuntime.version}`);

  const { sessionId: sid } = await req('session/new', {
    cwd,
    mcpServers: [],
    _meta: {
      clientIdentifier: 'lody:e2e',
      lody: { sessionConfig: { version: 1, configOptionValues: { permission_mode: 'ask' } } },
    },
  });

  // 1. Retry + generated title + sessionActivity (running -> idle)
  events.length = 0;
  scenario = 'retry';
  await req('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Trigger retry' }] });
  await waitFor(
    'generated titleSource',
    (e) =>
      e.params?.update?.sessionUpdate === 'session_info_update' &&
      e.params.update._meta?.lody?.titleSource === 'generated'
  );
  await waitFor(
    'idle activity after retry',
    (e) => e.method === '_lody/session/activity_update' && e.params.state === 'idle'
  );
  assert.ok(
    events.some(
      (e) =>
        e.params?.update?._meta?.lody?.activity?.kind === 'retry' &&
        e.params.update.status === 'in_progress'
    )
  );
  assert.ok(
    events.some(
      (e) =>
        e.params?.update?._meta?.lody?.activity?.kind === 'retry' &&
        e.params.update.status === 'completed'
    )
  );
  assert.ok(events.some((e) => e.method === '_lody/session/activity_update' && e.params.state === 'running'));
  console.log('PASS retry activity, sessionActivity, and generated titleSource');

  // 2. _x.ai/ask_user_question <-> elicitation/create
  events.length = 0;
  scenario = 'ask';
  await req('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Ask me' }] });
  assert.ok(sawElicitation, 'should receive elicitation/create');
  assert.ok(
    events.some((e) => e.method === '_lody/session/activity_update' && e.params.state === 'requires_action')
  );
  const askDone = await waitFor(
    'ask_user_question completed',
    (e) => e.params?.update?.toolCallId === 'tc-e2e-ask' && e.params.update.status === 'completed'
  );
  assert.deepEqual(askDone.params.update.rawOutput.UserAnswered.answers[0].picked, ['Staging']);
  assert.deepEqual(askDone.params.update.rawOutput.UserAnswered.answers[1].picked, ['Lint', 'Test']);
  console.log('PASS ask_user_question <-> elicitation/create end-to-end');

  // 3. Child subagent permission routing via x.ai/requestingSessionId
  events.length = 0;
  scenario = 'subagent_perm';
  await req('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Spawn child' }] });
  await waitFor(
    'subagent completed snapshot',
    (e) =>
      e.method === '_lody/subagents/event' &&
      e.params.type === 'snapshot' &&
      e.params.snapshot.state === 'completed'
  );
  assert.ok(sawChildPerm, 'child permission should carry _meta.lody.subagentRunId');
  assert.equal(sawChildPerm.params.sessionId, sid);
  assert.equal(sawChildPerm.params._meta.lody.subagentToolCallId, 'tc-e2e-child-cmd');
  console.log('PASS child subagent permission routing via x.ai/requestingSessionId');

  // 4. Background shell task + activity backgroundTaskCount + wakeup
  events.length = 0;
  scenario = 'bg_cmd';
  await req('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Run bg' }] });
  await waitFor(
    'background task completed',
    (e) =>
      e.params?.update?._meta?.lody?.task?.kind === 'background' &&
      e.params.update._meta.lody.task.status === 'completed'
  );
  await waitFor(
    'backgroundTaskCount returned to 0',
    (e) => e.method === '_lody/session/activity_update' && e.params.backgroundTaskCount === 0
  );
  assert.ok(
    events.some(
      (e) =>
        e.params?.update?._meta?.lody?.task?.kind === 'background' &&
        e.params.update._meta.lody.task.status === 'in_progress'
    )
  );
  assert.ok(
    events.some((e) => e.method === '_lody/session/activity_update' && e.params.backgroundTaskCount >= 1)
  );
  console.log('PASS background task lifecycle and sessionActivity backgroundTaskCount');

  // 5. Goal control <-> _meta.lody.goal
  events.length = 0;
  scenario = 'goal';
  await req('session/prompt', {
    sessionId: sid,
    prompt: [],
    _meta: { lody: { goalControl: { version: 1, action: 'set', objective: 'E2E Goal' } } },
  });
  await req('session/prompt', {
    sessionId: sid,
    prompt: [],
    _meta: { lody: { goalControl: { version: 1, action: 'clear' } } },
  });
  await waitFor(
    'goal cleared',
    (e) =>
      e.params?.update?.sessionUpdate === 'session_info_update' &&
      e.params.update._meta?.lody?.goal === null
  );
  assert.ok(
    events.some(
      (e) =>
        e.params?.update?.sessionUpdate === 'session_info_update' &&
        e.params.update._meta?.lody?.goal?.objective === 'E2E Goal'
    )
  );
  console.log('PASS goalControl <-> _meta.lody.goal end-to-end');

  // 6. ImageGeneration canonical tool name
  events.length = 0;
  scenario = 'image_gen';
  await req('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Draw circle' }] });
  await waitFor(
    'ImageGeneration toolName',
    (e) =>
      e.params?.update?.toolCallId === 'tc-e2e-img' &&
      e.params.update._meta?.lody?.toolName === 'ImageGeneration'
  );
  console.log('PASS image_gen -> ImageGeneration canonical toolName');

  // 7. Compaction activity
  events.length = 0;
  scenario = 'compact';
  await req('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/compact' }] });
  await waitFor(
    'context_compaction activity',
    (e) =>
      e.params?.update?._meta?.lody?.activity?.kind === 'context_compaction' &&
      e.params.update.status === 'completed'
  );
  console.log('PASS auto_compact_completed -> context_compaction activity');

  // 8. session/close
  const closeRes = await req('session/close', { sessionId: sid });
  assert.equal(closeRes._meta['x.ai/closeOutcome'], 'closed');
  console.log(
    `PASS session/close; Grok ${manifest.officialRuntime.version}; SHA-256 ${binaryHash}`
  );
} finally {
  rl.close();
  child.stdin.end();
  child.kill();
  await exited;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await rm(root, { recursive: true, force: true });
}
