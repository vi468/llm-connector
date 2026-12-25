// Сетевой слой с подменённым fetch: настоящая сеть тестам не нужна.
//
// Проверяем то, что видно только на границе: адрес, заголовки, тело, разбор
// ошибок провайдера и таймаут. Логика разбора уже покрыта в llm-protocol.

import test from 'node:test';
import assert from 'node:assert/strict';

const { complete, listModels } = await import('../index.js');
const { isRetryable } = await import('../errors.js');

function fakeFetch({ status = 200, body = {}, headers = {} } = {}) {
  const calls = [];

  const impl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: name => headers[String(name).toLowerCase()] ?? null },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
    };
  };

  impl.calls = calls;
  return impl;
}

const OPENAI_OK = {
  choices: [{ message: { content: 'Готово' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 12, completion_tokens: 4 }
};

test('LLM-NET #1: OpenAI-совместимый вызов — адрес, заголовок, тело', async () => {
  const fetchImpl = fakeFetch({ body: OPENAI_OK });
  const result = await complete({
    provider: 'openai',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini',
    system: 'Промпт',
    prompt: 'Текст новости',
    maxTokens: 4096,
    fetchImpl
  });

  assert.equal(result.text, 'Готово');

  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer sk-test');

  const body = JSON.parse(init.body);
  assert.equal(body.model, 'gpt-4o-mini');
  assert.equal(body.max_tokens, 4096);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'Промпт' },
    { role: 'user', content: 'Текст новости' }
  ]);
});

test('LLM-NET #1б: OpenCode Go получает x-opencode-session из sessionId', async () => {
  // Go без этого заголовка отвечает 400 MissingSessionID. Значение — стабильный
  // id беседы; модуль только передаёт его и не выдумывает новый на запрос.
  const fetchImpl = fakeFetch({ body: OPENAI_OK });
  await complete({
    provider: 'opencode-go',
    apiKey: 'go-key',
    model: 'deepseek-v4.1-flash',
    prompt: 'Привет',
    sessionId: 'ses_86179879',
    fetchImpl
  });

  const [{ init }] = fetchImpl.calls;
  assert.equal(init.headers['x-opencode-session'], 'ses_86179879');
  assert.equal(init.headers.Authorization, 'Bearer go-key', 'ключ остался на месте');

  const noSession = fakeFetch({ body: OPENAI_OK });
  await complete({
    provider: 'openai', apiKey: 'sk', model: 'gpt-4o-mini', prompt: 'Привет',
    sessionId: 'ses_86179879', fetchImpl: noSession
  });
  assert.equal('x-opencode-session' in noSession.calls[0].init.headers, false,
    'чужим провайдерам заголовок OpenCode не нужен');
});

test('LLM-NET #2: у Claude свои заголовки и своё поле system', async () => {
  const fetchImpl = fakeFetch({
    body: { content: [{ type: 'text', text: 'Готово' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }
  });

  const result = await complete({
    provider: 'anthropic',
    apiKey: 'sk-ant',
    model: 'claude-sonnet-4-5',
    system: 'Промпт',
    prompt: 'Текст',
    fetchImpl
  });

  assert.equal(result.text, 'Готово');

  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(init.headers['x-api-key'], 'sk-ant');
  assert.equal(init.headers['anthropic-version'], '2023-06-01');
  assert.equal('Authorization' in init.headers, false, 'Claude не принимает Bearer');

  const body = JSON.parse(init.body);
  assert.equal(body.system, 'Промпт');
  assert.equal(body.max_tokens > 0, true, 'лимит обязателен');
});

test('LLM-NET #3: неверный ключ — код auth и фраза по-русски, без повтора', async () => {
  const fetchImpl = fakeFetch({ status: 401, body: { error: { message: 'Incorrect API key provided' } } });

  await assert.rejects(
    () => complete({ provider: 'openai', apiKey: 'bad', model: 'gpt-4o-mini', prompt: 'x', fetchImpl }),
    error => {
      assert.equal(error.code, 'auth');
      assert.equal(isRetryable(error.code), false, '401 от повтора не меняется');
      assert.match(error.message, /Ключ не принят/);
      assert.match(error.detail, /Incorrect API key/);
      return true;
    }
  );
});

test('LLM-NET #4: лимит — код rate, ждать по retry-after, повторять имеет смысл', async () => {
  const fetchImpl = fakeFetch({ status: 429, body: { error: { message: 'Rate limit' } }, headers: { 'retry-after': '2' } });

  await assert.rejects(
    () => complete({ provider: 'openai', apiKey: 'k', model: 'm', prompt: 'x', fetchImpl }),
    error => {
      assert.equal(error.code, 'rate');
      assert.equal(error.retryAfterMs, 2000, 'провайдер сказал сам — ждём его число');
      assert.equal(isRetryable(error.code), true);
      return true;
    }
  );
});

test('LLM-NET #5: мусор вместо JSON — ошибка, а не падение', async () => {
  const fetchImpl = fakeFetch({ body: '<html>502 Bad Gateway</html>' });

  await assert.rejects(
    () => complete({ provider: 'openai', apiKey: 'k', model: 'm', prompt: 'x', fetchImpl }),
    error => {
      assert.equal(error.code, 'http');
      assert.match(error.message, /Модель вернула ошибку/);
      return true;
    }
  );
});

test('LLM-NET #6: без ключа не ходим в сеть вовсе', async () => {
  const fetchImpl = fakeFetch({ body: OPENAI_OK });

  await assert.rejects(
    () => complete({ provider: 'openai', apiKey: '', model: 'gpt-4o-mini', prompt: 'x', fetchImpl }),
    error => {
      assert.equal(error.code, 'config');
      assert.match(error.message, /нет ключа/);
      return true;
    }
  );

  assert.equal(fetchImpl.calls.length, 0, 'сеть не трогали');
});

test('LLM-NET #7: локальному серверу ключ не нужен — запрос уходит без Authorization', async () => {
  const fetchImpl = fakeFetch({ body: OPENAI_OK });

  const result = await complete({
    provider: 'ollama',
    model: 'qwen2.5:14b',
    prompt: 'Текст',
    fetchImpl
  });

  assert.equal(result.text, 'Готово');
  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, 'http://localhost:11434/v1/chat/completions');
  assert.equal('Authorization' in init.headers, false);
});

test('LLM-NET #8: молчащий сервер обрывается по таймауту, а не висит', async () => {
  // Мок уважает signal, как настоящий fetch: без этого таймаут не проверить.
  const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
    });
  });

  await assert.rejects(
    () => complete({ provider: 'openai', apiKey: 'k', model: 'm', prompt: 'x', timeoutMs: 20, fetchImpl: hangingFetch }),
    error => {
      assert.equal(error.code, 'timeout');
      assert.equal(isRetryable(error.code), true);
      return true;
    }
  );
});

test('LLM-NET #9: список моделей — эмбеддинги и озвучка отсеиваются, окно контекста сохраняется', async () => {
  const fetchImpl = fakeFetch({
    body: {
      data: [
        { id: 'gpt-4o-mini' },
        { id: 'text-embedding-3-small' },
        { id: 'whisper-1' },
        { id: 'gpt-4o', context_length: 128000 }
      ]
    }
  });

  const models = await listModels({ provider: 'openai', apiKey: 'k', fetchImpl });

  assert.deepEqual(models.map(model => model.id), ['gpt-4o', 'gpt-4o-mini']);
  assert.equal(models[0].contextWindow, 128000);

  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, 'https://api.openai.com/v1/models');
  assert.equal(init.method, 'GET');
});

test('LLM-NET #10: у Claude список моделей берётся из data с display_name', async () => {
  const fetchImpl = fakeFetch({
    body: { data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] }
  });

  const models = await listModels({ provider: 'anthropic', apiKey: 'k', fetchImpl });

  assert.deepEqual(models, [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', contextWindow: 0 }]);
});

test('LLM-NET #11: список моделей без ключа — ошибка конфига, а не пустой список', async () => {
  const fetchImpl = fakeFetch({ body: { data: [] } });

  await assert.rejects(
    () => listModels({ provider: 'openrouter', apiKey: '', fetchImpl }),
    error => {
      assert.equal(error.code, 'config');
      return true;
    }
  );

  assert.equal(fetchImpl.calls.length, 0);
});

test('LLM-NET #13: у Google список берётся с родного эндпоинта, ключ — в query', async () => {
  // Проверено живьём 22.11.2026: GET /v1beta/openai/models отдаёт 404, а родной
  // /v1beta/models требует ключ в адресе. Поэтому в каталоге modelsAuth: 'query'.
  const fetchImpl = fakeFetch({
    body: {
      models: [
        { name: 'models/gemini-3.6-flash', displayName: 'Gemini 3.6 Flash', inputTokenLimit: 1048576 },
        { name: 'models/text-embedding-004', displayName: 'Embedding 004' }
      ]
    }
  });

  const models = await listModels({ provider: 'gemini', apiKey: 'g-key', fetchImpl });

  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models?key=g-key');
  assert.equal('Authorization' in init.headers, false, 'у Google ключ в адресе, а не в заголовке');

  assert.equal(models.length, 1, 'эмбеддинги отсеиваются');
  assert.equal(models[0].id, 'gemini-3.6-flash', 'префикс models/ снят — в запросе нужен чистый id');
  assert.equal(models[0].label, 'Gemini 3.6 Flash');
  assert.equal(models[0].contextWindow, 1048576);
});

test('LLM-NET #13б: у OpenCode Go список — limit.context, подпись из name', async () => {
  const fetchImpl = fakeFetch({
    body: { data: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', limit: { context: 1000000, output: 384000 } }] }
  });

  const models = await listModels({ provider: 'opencode-go', apiKey: 'go-key', fetchImpl });

  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, 'https://opencode.ai/inference/go/v1/models');
  assert.equal(init.headers.Authorization, 'Bearer go-key');
  assert.deepEqual(models, [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash 1214', contextWindow: 1000000 }]);
});

test('LLM-NET #14: у локального сервера совет другой — «запущен ли он», а не «интернет»', async () => {
  const failingFetch = async () => {
    throw new TypeError('fetch failed');
  };

  await assert.rejects(
    () => complete({ provider: 'ollama', model: 'qwen2.5:14b', prompt: 'x', fetchImpl: failingFetch }),
    error => {
      assert.equal(error.code, 'network');
      assert.match(error.message, /Локальный сервер не отвечает/);
      assert.match(error.message, /запущен/);
      assert.equal(error.local, true);
      return true;
    }
  );

  // А у облака — прежний совет.
  await assert.rejects(
    () => complete({ provider: 'openai', apiKey: 'k', model: 'm', prompt: 'x', fetchImpl: failingFetch }),
    error => {
      assert.match(error.message, /Проверьте интернет/);
      assert.equal(error.local, false);
      return true;
    }
  );
});

test('LLM-NET #12: «свой шлюз» без адреса не угадывает адрес по умолчанию', async () => {
  const fetchImpl = fakeFetch({ body: OPENAI_OK });

  await assert.rejects(
    () => complete({ provider: 'custom', apiKey: 'k', model: 'm', prompt: 'x', fetchImpl }),
    error => {
      assert.equal(error.code, 'config');
      assert.match(error.message, /адрес/);
      return true;
    }
  );

  assert.equal(fetchImpl.calls.length, 0);
});

test('LLM-NET #15: локальному серверу модель можно не указывать, облаку — нет', async () => {
  const fetchImpl = fakeFetch({ body: OPENAI_OK });

  // LM Studio отвечает загруженной моделью: пустое имя для него законно.
  const result = await complete({ provider: 'lmstudio', model: '', prompt: 'x', fetchImpl });
  assert.equal(result.text, 'Готово');
  const body = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal(body.model, '');
  assert.equal('Authorization' in fetchImpl.calls[0].init.headers, false);

  // А у облака пустая модель — недонастройка, о ней говорим сразу.
  await assert.rejects(
    () => complete({ provider: 'openai', apiKey: 'sk', model: '', prompt: 'x', fetchImpl: fakeFetch({ body: OPENAI_OK }) }),
    error => {
      assert.equal(error.code, 'config');
      assert.match(error.message, /не выбрана модель/);
      return true;
    }
  );
});
