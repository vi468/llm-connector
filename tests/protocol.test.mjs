// Тело запроса и разбор ответа — без сети.
//
// Здесь ловятся самые дорогие ошибки: потерянный max_tokens, пустой content,
// который раньше превращался в «GPT-fallback», и обрыв ответа по лимиту.

import test from 'node:test';
import assert from 'node:assert/strict';

const { buildChatBody, parseChatResponse } = await import('../openai.js');
const { buildMessagesBody, parseMessagesResponse, CLAUDE_DEFAULT_MAX_TOKENS } =
  await import('../anthropic.js');
const { extractMessageText, normalizeUsage, isChatModelId } = await import('../text.js');

test('LLM-PROTOCOL #1: системный промпт уходит отдельным сообщением', () => {
  const body = buildChatBody({
    model: 'gpt-4o-mini',
    system: 'Ты переводишь новости',
    messages: [{ role: 'user', content: 'Hello' }],
    maxTokens: 4096
  });

  assert.equal(body.model, 'gpt-4o-mini');
  assert.equal(body.max_tokens, 4096);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'Ты переводишь новости' },
    { role: 'user', content: 'Hello' }
  ]);
});

test('LLM-PROTOCOL #2: без maxTokens поле не отправляется', () => {
  const body = buildChatBody({ model: 'm', system: '', messages: [{ role: 'user', content: 'x' }] });
  assert.equal('max_tokens' in body, false, 'провайдер решает сам, а не мы за него');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'x' }]);
});

test('LLM-PROTOCOL #2б: массив частей с картинкой не превращается в [object Object]', () => {
  // Так уходит результат read_image: сначала текст, потом image_url. Провайдер
  // понимает массив частей; строка из object-ов не показывает картинку вообще.
  const body = buildChatBody({
    model: 'm',
    messages: [{
      role: 'tool',
      tool_call_id: 'call_1',
      content: [
        { type: 'text', text: 'Открываю картинку' },
        { type: 'image_url', image_url: { url: 'https://cdn.example/mem.png' } }
      ]
    }]
  });

  assert.deepEqual(body.messages[0].content, [
    { type: 'text', text: 'Открываю картинку' },
    { type: 'image_url', image_url: { url: 'https://cdn.example/mem.png' } }
  ]);
  assert.equal(body.messages[0].role, 'tool');
  assert.equal(body.messages[0].tool_call_id, 'call_1');
});

test('LLM-PROTOCOL #2в: обычная строка и пустые части обрабатываются как раньше', () => {
  const body = buildChatBody({
    model: 'm',
    messages: [
      { role: 'user', content: 'привет' },
      { role: 'user', content: [{ type: 'text', text: '' }, null, { type: 'image_url', image_url: {} }] }
    ]
  });
  assert.deepEqual(body.messages, [{ role: 'user', content: 'привет' }]);
});

test('LLM-PROTOCOL #3: ответ разбирается в текст, обрыв помечается', () => {
  const ok = parseChatResponse({
    choices: [{ message: { content: '<b>Заголовок</b>' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 }
  });
  assert.equal(ok.text, '<b>Заголовок</b>');
  assert.equal(ok.truncated, false);
  assert.deepEqual(ok.usage, { input: 10, output: 5, cached: 0, reasoning: 0, cacheKnown: false });

  const cut = parseChatResponse({
    choices: [{ message: { content: 'Начало фра' }, finish_reason: 'length' }]
  });
  assert.equal(cut.truncated, true, 'обломок должен быть помечен, а не выдан за целое');
});

test('LLM-PROTOCOL #4: пустой ответ — ошибка с кодом empty, а не пустая строка', () => {
  assert.throws(
    () => parseChatResponse({
      choices: [{ message: { content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 200 } }
    }),
    error => {
      assert.equal(error.code, 'empty');
      assert.match(error.message, /не вернула текст/);
      assert.match(error.message, /4096|лимит/);
      return true;
    }
  );
});

test('LLM-PROTOCOL #5: content списком частей склеивается, reasoning не подставляется', () => {
  const message = {
    content: [{ type: 'text', text: 'первая ' }, { type: 'text', text: 'вторая' }],
    reasoning_content: 'внутренний монолог'
  };
  assert.equal(extractMessageText(message), 'первая вторая');
  assert.equal(extractMessageText({ content: 'строка' }), 'строка');
  assert.equal(extractMessageText({ reasoning_content: 'только мысли' }), '', 'мысли — не ответ');
  assert.equal(extractMessageText(null), '');
});

test('LLM-PROTOCOL #6: у Claude свой формат — system отдельно, max_tokens обязателен', () => {
  const body = buildMessagesBody({
    model: 'claude-sonnet-4-5',
    system: 'Промпт',
    messages: [{ role: 'user', content: 'Hello' }],
    maxTokens: 0
  });

  assert.equal(body.system, 'Промпт');
  assert.equal(body.max_tokens, CLAUDE_DEFAULT_MAX_TOKENS, 'без лимита провайдер отвечает 400');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hello' }]);
});

test('LLM-PROTOCOL #7: ответ Claude — блоки, обрыв зовётся max_tokens', () => {
  const ok = parseMessagesResponse({
    content: [{ type: 'text', text: 'Привет' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 7, output_tokens: 3 }
  });
  assert.equal(ok.text, 'Привет');
  assert.equal(ok.truncated, false);
  assert.deepEqual(ok.usage, { input: 7, output: 3, cached: 0, reasoning: 0, cacheKnown: false });

  const cut = parseMessagesResponse({
    content: [{ type: 'text', text: 'Обрыв' }],
    stop_reason: 'max_tokens'
  });
  assert.equal(cut.truncated, true);
});

test('LLM-PROTOCOL #8: у Anthropic нет мусорных моделей, у OpenAI-совместимых — есть', () => {
  // OpenAI отдаёт в /v1/models эмбеддинги и озвучку; Zen прячет их сам.
  assert.equal(isChatModelId('gpt-4o-mini'), true);
  assert.equal(isChatModelId('deepseek/deepseek-v4.1-flash'), true);
  assert.equal(isChatModelId('text-embedding-3-small'), false);
  assert.equal(isChatModelId('whisper-1'), false);
  assert.equal(isChatModelId('tts-1'), false);
  assert.equal(isChatModelId('dall-e-3'), false);
  assert.equal(isChatModelId(''), false);
});

test('LLM-PROTOCOL #9: расход токенов — null значит «провайдер молчит», а не ноль', () => {
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({}), null);
  assert.deepEqual(
    normalizeUsage({ prompt_tokens: 5, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 2 } }),
    { input: 5, output: 3, cached: 0, reasoning: 2, cacheKnown: false }
  );
  // Кэш провайдер сообщил — значит cacheKnown, а не «кэш не работал».
  assert.deepEqual(
    normalizeUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 90 } }),
    { input: 100, output: 10, cached: 90, reasoning: 0, cacheKnown: true }
  );
  // Цена — отдельно от токенов: «неизвестно» и «бесплатно» — разное.
  assert.equal(normalizeUsage({ prompt_tokens: 1, completion_tokens: 1 }).cost, undefined);
  assert.equal(normalizeUsage({ prompt_tokens: 1, completion_tokens: 1, cost: 0.00042 }).cost, 0.00042);
  // Отрицательные и не-числа не должны доезжать до отчёта о стоимости.
  assert.equal(normalizeUsage({ prompt_tokens: -1, completion_tokens: 'много' }), null);
});

test('LLM-PROTOCOL #10: пустой ответ несёт расход — токены за него уже списаны', () => {
  assert.throws(
    () => parseChatResponse({ choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 10, completion_tokens: 200 } }),
    error => {
      assert.equal(error.code, 'empty');
      // Без расхода в ошибке приложение не посчитает, сколько стоил сбой, и в
      // отчёте «сколько реплика стоила» будет занижение.
      assert.deepEqual(error.usage, { input: 10, output: 200, cached: 0, reasoning: 0, cacheKnown: false });
      assert.equal(error.finishReason, 'length');
      return true;
    }
  );
});

test('LLM-PROTOCOL #11: у Claude пустой ответ тоже с расходом', () => {
  assert.throws(
    () => parseMessagesResponse({ content: [], stop_reason: 'max_tokens', usage: { input_tokens: 4, output_tokens: 9 } }),
    error => {
      assert.equal(error.code, 'empty');
      assert.equal(error.usage.output, 9);
      assert.equal(error.finishReason, 'length');
      return true;
    }
  );
});
