import { createServer } from 'node:http';

const DEFAULT_MODEL = 'a4-model';

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sseEvent(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunk(model, delta, finishReason = null, usage) {
  return {
    id: 'chatcmpl-a4-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {})
  };
}

function usage(totalTokens) {
  return {
    prompt_tokens: totalTokens,
    completion_tokens: 1,
    total_tokens: totalTokens + 1
  };
}

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    return textOf(message.content);
  }
  return '';
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

function hasToolResult(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.some((message) => message && message.role === 'tool');
}

function writeSseHead(response) {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive'
  });
  if (typeof response.flushHeaders === 'function') response.flushHeaders();
}

export async function startMockOpenAI(options = {}) {
  const model = options.model ?? DEFAULT_MODEL;
  const requests = [];
  const sockets = new Set();
  let slowWaiters = [];
  let slowRequestSeen = false;

  const server = createServer(async (request, response) => {
    const path = request.url ?? '/';

    if (request.method === 'GET' && path.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }));
      return;
    }

    if (request.method !== 'POST' || !path.endsWith('/chat/completions')) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `unexpected path ${path}` } }));
      return;
    }

    let body;
    try {
      body = JSON.parse(await readBody(request));
    } catch (error) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: String(error) } }));
      return;
    }

    const record = { path, body, toolResult: hasToolResult(body), aborted: false };
    requests.push(record);

    const text = lastUserText(body);
    const slow = text.includes('A4_SLOW_ABORT');
    const runBash = text.includes('A4_RUN_BASH');

    writeSseHead(response);

    if (slow) {
      slowRequestSeen = true;
      const waiters = slowWaiters;
      slowWaiters = [];
      for (const resolve of waiters) resolve();
      response.write(sseEvent(chunk(model, { role: 'assistant', content: 'A4 slow response partial' })));
      request.on('close', () => {
        record.aborted = true;
      });
      response.on('close', () => {
        record.aborted = true;
      });
      return;
    }

    const finish = () => {
      response.write(sseEvent(chunk(model, {}, 'stop', usage(12))));
      response.write('data: [DONE]\n\n');
      response.end();
    };

    if (runBash && !record.toolResult) {
      response.write(
        sseEvent(
          chunk(model, {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_a4_bash',
                type: 'function',
                function: { name: 'bash', arguments: '{"command":"echo a4-tool-ok"}' }
              }
            ]
          })
        )
      );
      response.write(sseEvent(chunk(model, {}, 'tool_calls', usage(12))));
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }

    if (runBash && record.toolResult) {
      response.write(
        sseEvent(chunk(model, { role: 'assistant', content: 'A4 bash tool result received.' }))
      );
      finish();
      return;
    }

    const reply = text.includes('A4_SECOND')
      ? 'A4 second reply.'
      : text.includes('A4_FIRST')
        ? 'A4 first reply.'
        : text.includes('A4_SETUP')
          ? 'A4 setup reply.'
          : 'A4 mock reply.';
    response.write(sseEvent(chunk(model, { role: 'assistant', content: reply })));
    finish();
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('mock OpenAI server did not report a TCP address');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model,
    requests,
    get requestCount() {
      return requests.length;
    },
    get slowRequestSeen() {
      return slowRequestSeen;
    },
    waitForSlowRequest(timeoutMs = 10_000) {
      if (slowRequestSeen) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          slowWaiters = slowWaiters.filter((waiter) => waiter !== onSeen);
          reject(new Error('timed out waiting for the slow mock request'));
        }, timeoutMs);
        const onSeen = () => {
          clearTimeout(timer);
          resolve();
        };
        slowWaiters.push(onSeen);
      });
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
