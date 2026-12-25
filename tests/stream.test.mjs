// Поток: разбор кусков и сборка ответа.
//
// Главная ошибка, которую здесь ловят, — кусок, разрезанный посреди строки или
// посреди самого `data:`. В живом чате она выглядит как «ответ пустой» или
// «половина текста», то есть найти её глазами почти нельзя.

import test from 'node:test';
import assert from 'node:assert/strict';

const { createSseParser, createStreamCollector } = await import('../stream.js');
const { stream } = await import('../index.js');

function lines(events) {
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`);
}

test('STREAM #1: кусок, разрезанный посреди data:, собирается', () => {
  const events = [];
  const parser = createSseParser({ onEvent: event => events.push(event) });

  // Так приходит по сети: границы кусков не совпадают с границами строк.
  parser.push('data: {"choices":[{"delta":{"cont');
  parser.push('ent":"При"}}]}\n\n');
  parser.push('data: {"choices":[{"delta":{"content":"вет"}}]}\n\n');
  parser.finish();

  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['При', 'вет']);
});

test('STREAM #2: [DONE], комментарии и битый JSON не ломают поток', () => {
  const events = [];
  const parser = createSseParser({ onEvent: event => events.push(event) });

  parser.push(': ping\n\n');
  parser.push('data: [DONE]\n\n');
  parser.push('data: {битый json\n\n');
  parser.push('data: {"choices":[{"delta":{"content":"ок"}}]}\n\n');
  parser.finish();

  assert.deepEqual(events.map(e => e.type), ['text']);
});

test('STREAM #3: вызов инструмента приходит кусками и склеивается по index', () => {
  const collector = createStreamCollector();

  for (const line of lines([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_history', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"que' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"Eigen"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }
  ])) {
    collector.push(line);
  }

  const result = collector.finish();

  assert.equal(result.text, '');
  assert.equal(result.finishReason, 'tool_calls');
  assert.deepEqual(result.toolCalls, [{ id: 'call_1', name: 'search_history', arguments: '{"query":"Eigen"}' }]);
});

test('STREAM #4: у Claude свои события, обрыв зовётся max_tokens', () => {
  const collector = createStreamCollector();

  for (const line of lines([
    { type: 'message_start', message: { usage: { input_tokens: 12 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'При' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'вет' } },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 5 } }
  ])) {
    collector.push(line);
  }

  const result = collector.finish();

  assert.equal(result.text, 'Привет');
  assert.equal(result.finishReason, 'length', 'max_tokens превращается в length');
  assert.equal(result.usage.output_tokens, 5);
});

test('STREAM #5: ошибка внутри потока запоминается, а не теряется', () => {
  const collector = createStreamCollector();
  collector.push('data: {"error":{"message":"model not found"}}\n\n');

  const result = collector.finish();
  assert.equal(result.error, 'model not found');
});

// Подставной поток: одна и та же функция годится и для успеха, и для ошибки.
function streamFetch(parts, { status = 200, headers = {} } = {}) {
  const calls = [];

  const impl = async (url, init) => {
    calls.push({ url, init });

    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      }
    });

    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: name => headers[String(name).toLowerCase()] ?? null },
      body,
      text: async () => parts.join('')
    };
  };

  impl.calls = calls;
  return impl;
}

test('STREAM #6: вызов потока — stream: true, Accept и собранный текст', async () => {
  const fetchImpl = streamFetch([
    'data: {"choices":[{"delta":{"content":"Гото' + 'во"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n'
  ]);

  const seen = [];
  const result = await stream({
    provider: 'openai',
    apiKey: 'sk',
    model: 'gpt-4o-mini',
    prompt: 'Текст',
    onEvent: event => seen.push(event.type),
    fetchImpl
  });

  assert.equal(result.text, 'Готово');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.usage.input, 10);
  assert.ok(seen.includes('text'), 'события дошли до вызывающего');

  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(init.headers.Accept, 'text/event-stream');

  const body = JSON.parse(init.body);
  assert.equal(body.stream, true);
  assert.equal(body.model, 'gpt-4o-mini');
});

test('STREAM #7: инструменты и лишние поля провайдера доезжают в тело', async () => {
  const fetchImpl = streamFetch([
    'data: {"choices":[{"delta":{"content":"Ищу"}}]}\n\n'
  ]);

  await stream({
    provider: 'openrouter',
    apiKey: 'sk',
    model: 'deepseek/deepseek-v4.1-flash',
    prompt: 'Вопрос',
    tools: [{ type: 'function', function: { name: 'search_history' } }],
    extra: { session_id: 'chat-42', usage: { include: true } },
    fetchImpl
  });

  const body = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal(body.stream, true);
  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.tools[0].function.name, 'search_history');
  assert.equal(body.session_id, 'chat-42');
  assert.deepEqual(body.usage, { include: true }, 'расход в потоке просят только так');
});

test('STREAM #8: ошибка в потоке — исключение с кодом, а не пустой ответ', async () => {
  const fetchImpl = streamFetch(['data: {"error":{"message":"no such model"}}\n\n']);

  await assert.rejects(
    () => stream({ provider: 'openai', apiKey: 'sk', model: 'm', prompt: 'x', fetchImpl }),
    error => {
      assert.ok(error.code, 'код нужен, чтобы решить, повторять ли');
      assert.match(error.message, /no such model/);
      return true;
    }
  );
});

test('STREAM #9: пустой поток — код empty, а не «ничего не сказала»', async () => {
  const fetchImpl = streamFetch(['data: [DONE]\n\n']);

  await assert.rejects(
    () => stream({ provider: 'openai', apiKey: 'sk', model: 'm', prompt: 'x', fetchImpl }),
    error => {
      assert.equal(error.code, 'empty');
      return true;
    }
  );
});

test('STREAM #10: ответ с вызовами инструментов — не пустой ответ', async () => {
  const fetchImpl = streamFetch(lines([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'memory', arguments: '{}' } }] } }] }
  ]));

  const result = await stream({
    provider: 'openrouter',
    apiKey: 'sk',
    model: 'm',
    prompt: 'x',
    tools: [{ type: 'function', function: { name: 'memory' } }],
    fetchImpl
  });

  assert.equal(result.text, '');
  assert.deepEqual(result.toolCalls, [{ id: 'c1', name: 'memory', arguments: '{}' }]);
});

test('STREAM #11: у Anthropic инструменты не притворяются поддержанными', async () => {
  await assert.rejects(
    () => stream({
      provider: 'anthropic',
      apiKey: 'sk',
      model: 'claude-sonnet-4-5',
      prompt: 'x',
      tools: [{ type: 'function', function: { name: 'memory' } }],
      fetchImpl: streamFetch([])
    }),
    error => {
      assert.equal(error.code, 'config');
      assert.match(error.message, /только у OpenAI-совместимых/);
      return true;
    }
  );
});


test('STREAM #12: в потоке OpenCode Go тоже уходит x-opencode-session', async () => {
  // Поток — отдельная ветка заголовков: забытый в ней sessionId давал бы ту же
  // ошибку 400 MissingSessionID только на живой генерации, а не на «Сжать».
  const fetchImpl = streamFetch([
    'data: {"choices":[{"delta":{"content":"Ок"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
  ]);

  await stream({
    provider: 'opencode-go',
    apiKey: 'go-key',
    model: 'deepseek-v4.1-flash',
    prompt: 'Привет',
    sessionId: 'ses_86179879',
    fetchImpl
  });

  assert.equal(fetchImpl.calls[0].init.headers['x-opencode-session'], 'ses_86179879');
});
