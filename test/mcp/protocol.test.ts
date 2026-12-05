import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { LATEST_PROTOCOL_VERSION, McpServer, serveStream, textResult, ToolInputError, type ToolHandler } from '../../src/mcp/protocol.ts';

const INFO = { name: 'benchstick', title: 'Benchstick', version: '9.9.9', instructions: 'be honest' };

function echoTool(): ToolHandler {
  return {
    definition: { name: 'echo', title: 'Echo', description: 'echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    async call(args) {
      if (args['fail'] === 'input') throw new ToolInputError('bad input');
      if (args['fail'] === 'crash') throw new Error('boom');
      return textResult(`echo ${JSON.stringify(args)}`, { args });
    },
  };
}

function harness(tools: ToolHandler[] = [echoTool()]) {
  const sent: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const server = new McpServer(INFO, tools, (l) => sent.push(JSON.parse(l) as Record<string, unknown>), (s) => logs.push(s));
  const send = (m: unknown) => server.handleLine(JSON.stringify(m));
  const init = (caps: Record<string, unknown> = {}, protocolVersion = '2025-06-18') =>
    send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion, capabilities: caps, clientInfo: { name: 't', version: '1' } } });
  return { server, sent, logs, send, init };
}

test('initialize: echoes a known protocol version, falls back to the latest for an unknown one, reports tools capability and instructions', async () => {
  const h = harness();
  await h.init({}, '2025-06-18');
  const r = h.sent[0]!['result'] as Record<string, unknown>;
  assert.equal(r['protocolVersion'], '2025-06-18');
  assert.deepEqual(r['capabilities'], { tools: { listChanged: false } });
  assert.deepEqual(r['serverInfo'], { name: 'benchstick', title: 'Benchstick', version: '9.9.9' });
  assert.equal(r['instructions'], 'be honest');
  const h2 = harness();
  await h2.init({}, '2099-01-01');
  assert.equal((h2.sent[0]!['result'] as Record<string, unknown>)['protocolVersion'], LATEST_PROTOCOL_VERSION);
});

test('ping works before initialize; other methods are refused until initialize', async () => {
  const h = harness();
  await h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.deepEqual(h.sent[0], { jsonrpc: '2.0', id: 1, result: {} });
  await h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal((h.sent[1]!['error'] as { code: number }).code, -32600);
});

test('tools/list and tools/call; arguments default to {}; results carry structuredContent', async () => {
  const h = harness();
  await h.init();
  await h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await h.send({ jsonrpc: '2.0', id: 'a', method: 'tools/list' });
  const tools = (h.sent[1]!['result'] as { tools: Array<{ name: string; annotations: unknown }> }).tools;
  assert.deepEqual(tools.map((t) => t.name), ['echo']);
  assert.deepEqual(tools[0]!.annotations, { readOnlyHint: true });
  await h.send({ jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'echo' } });
  assert.deepEqual(h.sent[2], { jsonrpc: '2.0', id: 'b', result: { content: [{ type: 'text', text: 'echo {}' }], structuredContent: { args: {} } } });
  await h.server.ready; // resolved by notifications/initialized
});

test('tool failures become isError results (model-readable), protocol mistakes become JSON-RPC errors', async () => {
  const h = harness();
  await h.init();
  await h.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { fail: 'input' } } });
  assert.deepEqual(h.sent[1]!['result'], { content: [{ type: 'text', text: 'bad input' }], isError: true });
  assert.equal(h.logs.length, 0, 'input errors are not logged as server failures');
  await h.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { fail: 'crash' } } });
  assert.equal((h.sent[2]!['result'] as { isError: boolean }).isError, true);
  assert.equal(h.logs.length, 1);
  await h.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope' } });
  assert.equal((h.sent[3]!['error'] as { code: number }).code, -32602);
  await h.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: [1] } });
  assert.equal((h.sent[4]!['error'] as { code: number }).code, -32602);
  // Claude Code 2.1.334 probes "server/discover" (a newer protocol) first; method-not-found makes it fall back to initialize.
  await h.send({ jsonrpc: '2.0', id: 'server-discover-probe-1', method: 'server/discover', params: {} });
  assert.deepEqual(h.sent[5], { jsonrpc: '2.0', id: 'server-discover-probe-1', error: { code: -32601, message: 'Method not found: server/discover' } });
});

test('malformed input: parse error, invalid request, bad id; notifications get no reply', async () => {
  const h = harness();
  await h.server.handleLine('{not json');
  assert.deepEqual(h.sent[0], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: each line must be one JSON-RPC message' } });
  await h.send({ id: 1, method: 'ping' });
  assert.equal((h.sent[1]!['error'] as { code: number }).code, -32600);
  assert.equal(h.sent[1]!['id'], 1);
  await h.send({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' });
  assert.equal((h.sent[2]!['error'] as { code: number }).code, -32600);
  await h.send({ jsonrpc: '2.0', method: 'notifications/whatever' });
  await h.server.handleLine('   ');
  assert.equal(h.sent.length, 3);
});

test('batches (MCP 2025-03-26) are answered message by message', async () => {
  const h = harness();
  await h.server.handleLine(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]));
  assert.deepEqual(h.sent.map((m) => m['id']).sort(), [1, 2]);
  await h.server.handleLine('[]');
  assert.equal((h.sent[2]!['error'] as { code: number }).code, -32600);
});

test('elicitation: offered only when the client declares it; the answer is routed back to the waiting tool', async () => {
  let seen: unknown = 'unset';
  const asker: ToolHandler = {
    definition: { name: 'ask', title: 'Ask', description: 'ask', inputSchema: { type: 'object' }, annotations: {} },
    async call(_a, ctx) {
      if (!ctx.elicit) {
        seen = null;
        return textResult('no elicitation');
      }
      seen = await ctx.elicit('Sure?', { type: 'object' });
      return textResult('asked');
    },
  };
  const plain = harness([asker]);
  await plain.init({});
  await plain.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask' } });
  assert.equal(seen, null);

  const h = harness([asker]);
  await h.init({ elicitation: { form: {}, url: {} } });
  const call = h.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ask' } });
  await new Promise((r) => setImmediate(r));
  const req = h.sent[1]!;
  assert.equal(req['method'], 'elicitation/create');
  assert.deepEqual(req['params'], { message: 'Sure?', requestedSchema: { type: 'object' } });
  await h.send({ jsonrpc: '2.0', id: req['id'], result: { action: 'accept', content: { confirm: true } } });
  await call;
  assert.deepEqual(seen, { action: 'accept', content: { confirm: true } });
  assert.equal(h.sent[2]!['id'], 7);

  // A garbage answer counts as cancel; an error answer fails the tool call (isError), never "approved".
  const h3 = harness([asker]);
  await h3.init({ elicitation: {} });
  const c3 = h3.send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'ask' } });
  await new Promise((r) => setImmediate(r));
  await h3.send({ jsonrpc: '2.0', id: h3.sent[1]!['id'], result: { action: 'yes please' } });
  await c3;
  assert.deepEqual(seen, { action: 'cancel' });
  const c4 = h3.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'ask' } });
  await new Promise((r) => setImmediate(r));
  await h3.send({ jsonrpc: '2.0', id: h3.sent[3]!['id'], error: { code: -1, message: 'user closed the dialog' } });
  await c4;
  assert.equal((h3.sent[4]!['result'] as { isError: boolean }).isError, true);
});

test('notifications/cancelled aborts the running tool call', async () => {
  let aborted = false;
  const slow: ToolHandler = {
    definition: { name: 'slow', title: 'Slow', description: 'slow', inputSchema: { type: 'object' }, annotations: {} },
    call: (_a, ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          resolve(textResult('stopped'));
        });
      }),
  };
  const h = harness([slow]);
  await h.init();
  const call = h.send({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'slow' } });
  await h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42, reason: 'user' } });
  await call;
  assert.equal(aborted, true);
});

test('serveStream: newline-delimited JSON over a stream, concurrent handling, resolves on end', async () => {
  const input = new PassThrough();
  const lines: string[] = [];
  const server = new McpServer(INFO, [echoTool()], (l) => lines.push(l));
  const done = serveStream(server, input);
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } }) + '\r\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } }) + '\n');
  input.end();
  await done;
  assert.equal(lines.length, 2);
  for (const l of lines) assert.ok(!l.includes('\n'), 'one message per line');
  assert.equal((JSON.parse(lines[1]!) as { id: number }).id, 1);
});
