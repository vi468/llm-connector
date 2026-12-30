// llm/openai.js — протокол /chat/completions: тело запроса и разбор ответа.
//
// Файл чистый: ни сети, ни chrome. Сеть — в index.js. Так тело запроса и
// разбор ответа проверяются тестом без моков fetch: ровно здесь ошибаются
// чаще всего (забытый max_tokens, температура у o-моделей, пустой content).

import { extractMessageText, normalizeUsage } from './text.js';
import { ERROR_CODES, createError } from './errors.js';

/**
 * Содержимое сообщения в формате OpenAI.
 *
 * Строка остаётся строкой (так дешевле и совместимее), а массив частей
 * (`text` + `image_url`) нельзя прогонять через `String`: из него получалось
 * `[object Object],[object Object]`, и картинка из результата `read_image`
 * превращалась в мусор. Это проверено на живом OpenRouter-пути: инструмент
 * возвращал image_url, а до провайдера доходил текст из object-ов.
 */
function contentParts(content) {
  return content
    .map((part) => {
      if (typeof part === 'string') return part ? { type: 'text', text: part } : null;
      if (!part || typeof part !== 'object') return null;
      if (part.type === 'text') {
        const text = typeof part.text === 'string' ? part.text : String(part.text ?? '');
        return text ? { ...part, text } : null;
      }
      if (part.type === 'image_url') {
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        if (typeof url !== 'string' || !url.trim()) return null;
        return {
          ...part,
          type: 'image_url',
          image_url: {
            ...(part.image_url && typeof part.image_url === 'object' ? part.image_url : {}),
            url: url.trim()
          }
        };
      }
      return { ...part };
    })
    .filter(Boolean);
}

/**
 * Тело запроса. `system` уходит отдельным сообщением — так системный промпт
 * попадает в свою роль, а не в пользовательский текст.
 *
 * `tools`/`toolChoice` — вызов инструментов; `extra` — поля конкретного
 * провайдера (`session_id` у OpenRouter, `reasoning`, `stream_options` и прочее).
 * Модуль их не выдумывает: у каждого шлюза свои имена, и придуманное поле
 * провайдер либо молча игнорирует, либо отвергает.
 */
export function buildChatBody({
  model,
  system = '',
  messages = [],
  maxTokens = 0,
  temperature,
  tools = [],
  toolChoice,
  extra = {},
  stream = false
} = {}) {
  const list = [];

  if (system) list.push({ role: 'system', content: String(system) });

  for (const message of messages) {
    const rawContent = typeof message === 'string' ? message : message?.content;
    const content = Array.isArray(rawContent) ? contentParts(rawContent) : rawContent;
    // Сообщение с вызовом инструмента текста не имеет — это нормальный ход
    // диалога, а не пустое сообщение.
    const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
    const hasContent = Array.isArray(content) ? content.length > 0 : Boolean(content);
    if (!hasContent && !hasToolCalls && !message?.tool_call_id) continue;

    const prepared = { role: message?.role || 'user' };
    if (Array.isArray(content)) {
      if (content.length > 0) prepared.content = content;
    } else if (content !== undefined && content !== null) {
      prepared.content = String(content);
    }
    if (hasToolCalls) prepared.tool_calls = message.tool_calls;
    if (message?.tool_call_id) prepared.tool_call_id = String(message.tool_call_id);
    if (message?.name) prepared.name = String(message.name);

    list.push(prepared);
  }

  const body = { model: String(model || ''), messages: list };

  // Потолок ответа, а не цель: платим за сгенерированное. Без него у части
  // шлюзов ответ обрывается по своему умолчанию, а у «думающих» моделей
  // размышления съедают весь бюджет и текста не остаётся вовсе.
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = Math.round(maxTokens);

  // Температуру передаём только когда её просят: у o1/o3/o4 и части gpt-5 она
  // не поддерживается, и лишнее поле даёт 400.
  if (typeof temperature === 'number' && Number.isFinite(temperature)) {
    body.temperature = temperature;
  }

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = toolChoice || 'auto';
  }

  if (stream) body.stream = true;

  for (const [key, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null) continue;
    body[key] = value;
  }

  return body;
}

/** Вызовы инструментов из ответа — в одной форме для вызывающего. */
export function extractToolCalls(message) {
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  return calls.map(call => ({
    id: call?.id || null,
    name: call?.function?.name || '',
    arguments: call?.function?.arguments || ''
  }));
}

/**
 * Ответ в одну форму. Пустой текст — ошибка с кодом EMPTY, а не пустая строка:
 * иначе вызывающий пишет «фолбэк» в ленту и человек не знает причины.
 *
 * Исключение — ответ с вызовами инструментов: текста в нём нет по определению,
 * и это не сбой.
 */
export function parseChatResponse(data, { provider = '', model = '', maxTokens = 0 } = {}) {
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const text = extractMessageText(message);
  const toolCalls = extractToolCalls(message);
  const finishReason = String(choice?.finish_reason || '');
  const usage = normalizeUsage(data?.usage, 'openai');

  if (!text.trim() && toolCalls.length === 0) {
    const error = createError({
      code: ERROR_CODES.EMPTY,
      provider,
      model,
      status: 200,
      detail: finishReason ? `finish_reason: ${finishReason}` : '',
      maxTokens
    });
    // Токены за пустой ответ провайдер уже списал, и приложение не должно их
    // терять: без расхода в ошибке «сколько стоил этот сбой» не посчитать.
    error.usage = usage;
    error.finishReason = finishReason;
    throw error;
  }

  // Ответ есть, но оборван по лимиту: текст возвращаем, а пометку — наверх.
  // Половина фразы в ленте хуже половины фразы с объяснением.
  return {
    text,
    finishReason,
    usage,
    toolCalls,
    truncated: finishReason === 'length'
  };
}
