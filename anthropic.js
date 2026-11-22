// llm/anthropic.js — протокол /v1/messages: тело запроса и разбор ответа.
//
// Отличия от OpenAI-совместимых, из-за которых нужен отдельный файл:
//   * системный промпт — отдельное поле `system`, а не сообщение с ролью;
//   * `max_tokens` обязателен;
//   * ответ — массив блоков `content`, текст лежит в блоках type: 'text';
//   * обрыв ответа зовётся `stop_reason: 'max_tokens'`, а не finish_reason.

import { normalizeUsage } from './text.js';
import { ERROR_CODES, createError } from './errors.js';

// Если человек не выбрал лимит, а провайдер требует число: саммари новости
// укладывается в это с запасом, а платим за сгенерированное, не за потолок.
export const CLAUDE_DEFAULT_MAX_TOKENS = 4096;

export function buildMessagesBody({
  model,
  system = '',
  messages = [],
  maxTokens = 0,
  temperature,
  extra = {},
  stream = false
} = {}) {
  const list = [];

  for (const message of messages) {
    const content = typeof message === 'string' ? message : message?.content;
    if (!content) continue;
    list.push({ role: message?.role || 'user', content: String(content) });
  }

  const body = {
    model: String(model || ''),
    max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.round(maxTokens) : CLAUDE_DEFAULT_MAX_TOKENS,
    messages: list
  };

  if (system) body.system = String(system);
  if (typeof temperature === 'number' && Number.isFinite(temperature)) body.temperature = temperature;
  if (stream) body.stream = true;

  for (const [key, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null) continue;
    body[key] = value;
  }

  return body;
}

export function parseMessagesResponse(data, { provider = '', model = '', maxTokens = 0 } = {}) {
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const text = blocks
    .filter(block => block && (block.type === 'text' || typeof block.text === 'string'))
    .map(block => block.text || '')
    .join('')
    .trim();

  const stopReason = String(data?.stop_reason || '');
  const finishReason = stopReason === 'max_tokens' ? 'length' : stopReason;
  const usage = normalizeUsage(data?.usage, 'anthropic');

  if (!text) {
    const error = createError({
      code: ERROR_CODES.EMPTY,
      provider,
      model,
      status: 200,
      detail: stopReason ? `stop_reason: ${stopReason}` : '',
      maxTokens: maxTokens || CLAUDE_DEFAULT_MAX_TOKENS
    });
    // Списанные за пустой ответ токены — часть расхода, а не мусор.
    error.usage = usage;
    error.finishReason = finishReason;
    throw error;
  }

  return { text, finishReason, usage, truncated: finishReason === 'length' };
}
