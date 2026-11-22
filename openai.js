// llm/openai.js — протокол /chat/completions: тело запроса и разбор ответа.
//
// Файл чистый: ни сети, ни chrome. Сеть — в index.js. Так тело запроса и
// разбор ответа проверяются тестом без моков fetch: ровно здесь ошибаются
// чаще всего (забытый max_tokens, температура у o-моделей, пустой content).

import { extractMessageText, normalizeUsage } from './text.js';
import { ERROR_CODES, createError } from './errors.js';

/**
 * Тело запроса. `system` уходит отдельным сообщением — так промпт саммари и
 * перевода попадает в свою роль, а не в пользовательский текст.
 */
export function buildChatBody({ model, system = '', messages = [], maxTokens = 0 } = {}) {
  const list = [];

  if (system) list.push({ role: 'system', content: String(system) });

  for (const message of messages) {
    const content = typeof message === 'string' ? message : message?.content;
    if (!content) continue;
    list.push({ role: message?.role || 'user', content: String(content) });
  }

  const body = { model: String(model || ''), messages: list };

  // Потолок ответа, а не цель: платим за сгенерированное. Без него у части
  // шлюзов ответ обрывается по своему умолчанию, а у «думающих» моделей
  // размышления съедают весь бюджет и текста не остаётся вовсе.
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = Math.round(maxTokens);

  return body;
}

/**
 * Ответ в одну форму. Пустой текст — ошибка с кодом EMPTY, а не пустая строка:
 * иначе вызывающий пишет «GPT-fallback» в ленту и человек не знает причины.
 */
export function parseChatResponse(data, { provider = '', model = '', maxTokens = 0 } = {}) {
  const choice = data?.choices?.[0];
  const text = extractMessageText(choice?.message);
  const finishReason = String(choice?.finish_reason || '');
  const usage = normalizeUsage(data?.usage, 'openai');

  if (!text.trim()) {
    throw createError({
      code: ERROR_CODES.EMPTY,
      provider,
      model,
      status: 200,
      detail: finishReason ? `finish_reason: ${finishReason}` : '',
      maxTokens
    });
  }

  // Ответ есть, но оборван по лимиту: текст возвращаем, а пометку — наверх.
  // Половина фразы в ленте хуже половины фразы с объяснением.
  return { text, finishReason, usage, truncated: finishReason === 'length' };
}
