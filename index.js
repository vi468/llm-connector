// llm/index.js — сетевой слой: complete() и listModels().
//
// Здесь единственный fetch во всём модуле. Всё остальное (каталог, тела
// запросов, разбор ответов, тексты ошибок) — чистые функции, поэтому тесты
// гоняют логику без сети, а подменять приходится только fetch.
//
// Две вещи, которые легко забыть и которые здесь стоят намеренно:
//   * таймаут. У локальной модели холодный старт — 30–60 секунд, у облака
//     запрос без ответа висит до таймаута браузера. Без своего таймаута прогон
//     на сорок каналов просто встаёт;
//   * время жизни соединения важнее его скорости: один и тот же вызов делает
//     и «проверить модель», и «саммари», поэтому таймаут — параметр, а не
//     константа внутри.

import { getProvider } from './providers.js';
import { buildChatBody, parseChatResponse } from './openai.js';
import { buildMessagesBody, parseMessagesResponse, CLAUDE_DEFAULT_MAX_TOKENS } from './anthropic.js';
import { ERROR_CODES, codeForStatus, createError, retryAfterMs } from './errors.js';
import { isChatModelId, contextWindowOf, modelLabel, normalizeUsage } from './text.js';
import { createStreamCollector } from './stream.js';

// Единая входная точка: потребитель импортирует всё из './llm/index.js' и не
// знает, как модуль разложен по файлам. Список экспортов закреплён тестом —
// он и есть договор о том, что модуль обещает наружу.
export { createSseParser, createStreamCollector } from './stream.js';
export {
  PROVIDERS,
  DEFAULT_PROVIDER,
  getProvider,
  isKeylessProvider,
  providerIssues
} from './providers.js';
export { extractMessageText, normalizeUsage } from './text.js';
export {
  ERROR_CODES,
  codeForStatus,
  isRetryable,
  retryAfterMs,
  describeError
} from './errors.js';

// Облако: обычный ответ модели за 60 секунд не приходит только при сбое.
export const DEFAULT_TIMEOUT_MS = 60_000;

// Поток живёт дольше обычного вызова: текст идёт всё время, пока модель пишет,
// и «Сжать» на длинной истории честно занимает минуты. Таймаут здесь — страховка
// от зависшего соединения, а не ограничение на длину ответа.
export const STREAM_TIMEOUT_MS = 180_000;

// Локальный сервер: первый запрос грузит модель в память, это десятки секунд.
export const LOCAL_TIMEOUT_MS = 180_000;

// Сколько моделей отдаём в интерфейс: у OpenRouter их больше четырёхсот, и
// весь список в <select> — это не выбор, а простыня.
export const MAX_MODEL_LIST = 500;

function timeoutFor(def, timeoutMs) {
  const asked = Number(timeoutMs);
  if (Number.isFinite(asked) && asked > 0) return asked;
  return def?.local ? LOCAL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

function authHeaders(def, apiKey) {
  const key = String(apiKey ?? '').trim();
  const headers = { 'Content-Type': 'application/json' };

  if (def.protocol === 'anthropic') {
    if (key) headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    return headers;
  }

  // Локальным серверам ключ не нужен: пустой заголовок они иногда отвергают.
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

/**
 * Заголовок сессии, если провайдер его ждёт. У OpenCode Go без него запрос
 * отклоняется (400 MissingSessionID), а Console по нему греет кэш. Значение
 * должно быть один на беседу и не меняться между запросами — это дело
 * вызывающего (у расширения это id канала).
 */
function sessionHeaders(def, sessionId) {
  const id = String(sessionId ?? '').trim();
  if (!def.sessionHeader || !id) return {};
  return { [def.sessionHeader]: id };
}

/**
 * Запрос с таймаутом и приведением любого сбоя к нашей ошибке.
 * Возвращает разобранный JSON.
 */
async function requestJson({ url, method = 'POST', headers, body, timeoutMs, fetchImpl, provider, model, local = false }) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw createError({ code: ERROR_CODES.CONFIG, provider, model, detail: 'fetch недоступен' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  let text = '';

  try {
    response = await doFetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    // Тело читаем внутри try: обрыв на чтении — та же сетевая ошибка.
    text = await response.text();
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
    throw createError({
      code: aborted ? ERROR_CODES.TIMEOUT : ERROR_CODES.NETWORK,
      provider,
      model,
      local,
      detail: aborted ? `нет ответа за ${Math.round(timeoutMs / 1000)} с` : String(error?.message || error)
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw createError({
      code: codeForStatus(response.status),
      provider,
      model,
      status: response.status,
      detail: errorDetail(text),
      retryAfter: retryAfterMs(response.headers)
    });
  }

  try {
    return JSON.parse(text);
  } catch {
    throw createError({
      code: ERROR_CODES.HTTP,
      provider,
      model,
      status: response.status,
      detail: `ответ не JSON: ${text.slice(0, 120)}`
    });
  }
}

// Провайдеры заворачивают причину по-разному: {error:{message}}, {message:…},
// {detail:…}, иногда просто строка. Достаём первое, что похоже на причину.
function errorDetail(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';

  try {
    const data = JSON.parse(raw);
    const message = data?.error?.message || data?.error?.type || data?.message || data?.detail || data?.error;
    if (typeof message === 'string' && message.trim()) return message.trim();
    if (message && typeof message === 'object') return JSON.stringify(message).slice(0, 200);
  } catch {
    // не JSON — значит тело как есть
  }

  return raw.slice(0, 200);
}

/**
 * Генерация текста. Один вызов на оба протокола.
 *
 * `prompt` — обычный путь: system-промпт плюс один пользовательский текст.
 * `messages` — запасной, если понадобится диалог.
 */
/**
 * Общая проверка перед запросом — одна на обычный вызов и на поток.
 *
 * Продублированная, она однажды разойдётся: поток начнёт принимать запрос без
 * модели, а обычный вызов уже нет (или наоборот), и человек увидит разное
 * поведение одной и той же кнопки.
 */
function prepareCall({ provider, apiKey = '', model = '', chatUrl = '', prompt = '', messages = [], tools = [] }) {
  const def = getProvider(provider);
  if (!def) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: String(provider || ''), detail: 'провайдер не выбран' });
  }

  const url = String(chatUrl || '').trim() || def.chatUrl;
  if (!url) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: def.label, detail: 'не задан адрес API' });
  }

  // У локального сервера модель можно не указывать: LM Studio отвечает той,
  // что загружена, и пустое имя для него — законный запрос. У облачного
  // провайдера пустая модель — это недонастройка, и говорим об этом сразу.
  const selected = String(model || '').trim();
  if (!selected && !def.local) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: def.label, detail: 'не выбрана модель' });
  }

  const key = String(apiKey ?? '').trim();
  // keyOptional — «ключ бывает, но не обязателен»: у своего шлюза авторизация
  // может быть выключена, и требовать ключ значило бы не дать подключиться.
  if (def.needsKey && !def.keyOptional && !key) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: def.label, detail: 'нет ключа' });
  }

  const list = Array.isArray(messages) && messages.length > 0
    ? messages
    : [{ role: 'user', content: String(prompt ?? '') }];

  const hasContent = list.some(message =>
    String(message?.content ?? '').trim()
    || (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0)
    || message?.tool_call_id);
  if (!hasContent) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: def.label, detail: 'пустой запрос' });
  }

  // Инструменты у Anthropic — другой формат (input_schema, блоки content), и
  // притворяться, что он такой же, значит молча ломать вызов. Пока не поддержано —
  // говорим прямо, а не отправляем OpenAI-описание чужому протоколу.
  if (Array.isArray(tools) && tools.length > 0 && def.protocol !== 'openai') {
    throw createError({
      code: ERROR_CODES.CONFIG,
      provider: def.label,
      model: selected,
      detail: 'инструменты поддержаны только у OpenAI-совместимых провайдеров'
    });
  }

  return { def, url, selected, key, list };
}

export async function complete({
  provider,
  apiKey = '',
  model = '',
  system = '',
  prompt = '',
  messages = [],
  maxTokens = 0,
  temperature,
  tools = [],
  toolChoice,
  extra = {},
  chatUrl = '',
  sessionId = '',
  timeoutMs = 0,
  fetchImpl
} = {}) {
  const { def, url, selected, key, list } = prepareCall({ provider, apiKey, model, chatUrl, prompt, messages, tools });

  const headers = { ...authHeaders(def, key), ...sessionHeaders(def, sessionId) };
  const budget = Math.round(Number(maxTokens) || 0);
  const request = {
    url,
    headers,
    timeoutMs: timeoutFor(def, timeoutMs),
    fetchImpl,
    provider: def.label,
    model: selected,
    local: Boolean(def.local)
  };

  if (def.protocol === 'anthropic') {
    const data = await requestJson({
      ...request,
      body: buildMessagesBody({
        model: selected,
        system,
        messages: list,
        maxTokens: budget || CLAUDE_DEFAULT_MAX_TOKENS,
        temperature,
        extra
      })
    });
    return parseMessagesResponse(data, {
      provider: def.label,
      model: selected,
      maxTokens: budget || CLAUDE_DEFAULT_MAX_TOKENS
    });
  }

  const data = await requestJson({
    ...request,
    body: buildChatBody({
      model: selected,
      system,
      messages: list,
      maxTokens: budget,
      temperature,
      tools,
      toolChoice,
      extra
    })
  });
  return parseChatResponse(data, { provider: def.label, model: selected, maxTokens: budget });
}

/**
 * Поток: тот же запрос, но текст приходит событиями по мере генерации.
 *
 * Зачем это вообще нужно, если ответ тот же: панель показывает «пишу…» и живой
 * текст, а не спиннер на полминуты. Токенов и денег столько же — меняется
 * ощущение ожидания и возможность оборвать генерацию.
 *
 * `onEvent` получает нейтральные события `{type: 'text'|'tool'|'usage'|'finish'}`;
 * рисовать из них интерфейс — дело приложения.
 */
export async function stream({
  provider,
  apiKey = '',
  model = '',
  system = '',
  prompt = '',
  messages = [],
  maxTokens = 0,
  temperature,
  tools = [],
  toolChoice,
  extra = {},
  chatUrl = '',
  sessionId = '',
  timeoutMs = 0,
  onEvent,
  fetchImpl
} = {}) {
  const { def, url, selected, key, list } = prepareCall({ provider, apiKey, model, chatUrl, prompt, messages, tools });

  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw createError({ code: ERROR_CODES.CONFIG, provider: def.label, detail: 'fetch недоступен' });
  }

  const asked = Number(timeoutMs);
  const duration = Number.isFinite(asked) && asked > 0 ? asked : STREAM_TIMEOUT_MS;
  const budget = Math.round(Number(maxTokens) || 0);

  // Поток живёт дольше обычного вызова, поэтому таймаут здесь — страховка от
  // зависшего соединения, а не ограничение на длину ответа.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), duration);

  const headers = { ...authHeaders(def, key), ...sessionHeaders(def, sessionId), Accept: 'text/event-stream' };
  const body = def.protocol === 'anthropic'
    ? buildMessagesBody({
      model: selected,
      system,
      messages: list,
      maxTokens: budget || CLAUDE_DEFAULT_MAX_TOKENS,
      temperature,
      extra,
      stream: true
    })
    : buildChatBody({
      model: selected,
      system,
      messages: list,
      maxTokens: budget,
      temperature,
      tools,
      toolChoice,
      extra,
      stream: true
    });

  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw createError({
        code: codeForStatus(response.status),
        provider: def.label,
        model: selected,
        status: response.status,
        detail: errorDetail(text),
        retryAfter: retryAfterMs(response.headers)
      });
    }

    const reader = response.body?.getReader?.();
    if (!reader) {
      throw createError({
        code: ERROR_CODES.NETWORK,
        provider: def.label,
        model: selected,
        local: Boolean(def.local),
        detail: 'провайдер не прислал поток'
      });
    }

    const collector = createStreamCollector({ onEvent: onEvent || (() => {}) });
    const decoder = new TextDecoder();

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      collector.push(decoder.decode(value, { stream: true }));
    }

    const collected = collector.finish();

    // Ошибка приходит внутри потока при HTTP 200 и выглядит как обычное событие.
    if (collected.error) {
      throw createError({
        code: ERROR_CODES.HTTP,
        provider: def.label,
        model: selected,
        status: 200,
        detail: collected.error
      });
    }

    if (!collected.text.trim() && collected.toolCalls.length === 0) {
      const error = createError({
        code: ERROR_CODES.EMPTY,
        provider: def.label,
        model: selected,
        status: 200,
        detail: collected.finishReason ? `finish_reason: ${collected.finishReason}` : '',
        maxTokens: budget
      });
      // Поток тоже тратит токены впустую — расход прикладываем к ошибке.
      error.usage = normalizeUsage(collected.usage, def.protocol === 'anthropic' ? 'anthropic' : 'openai');
      error.finishReason = collected.finishReason;
      throw error;
    }

    return {
      text: collected.text,
      usage: normalizeUsage(collected.usage, def.protocol === 'anthropic' ? 'anthropic' : 'openai'),
      finishReason: collected.finishReason,
      toolCalls: collected.toolCalls,
      truncated: collected.finishReason === 'length'
    };
  } catch (error) {
    // Наши ошибки уже объяснены — отдаём как есть.
    if (error?.userMessage) throw error;

    const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
    throw createError({
      code: aborted ? ERROR_CODES.TIMEOUT : ERROR_CODES.NETWORK,
      provider: def.label,
      model: selected,
      local: Boolean(def.local),
      detail: aborted ? `поток не закрылся за ${Math.round(duration / 1000)} с` : String(error?.message || error)
    });
  } finally {
    clearTimeout(timer);
  }
}

// Список моделей бывает и в {data:[…]}, и в {models:[…]}: формат OpenAI не
// единственный, а шлюзы копируют его по-своему.
function unwrapModels(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.models)) return data.models;
  return [];
}

/**
 * Ответ провайдера → список моделей. Вынесено из listModels, чтобы разбор
 * проверялся по живому ответу провайдера, а не только по выдуманному тесту.
 */
export function parseModelsResponse(data, { protocol = 'openai', idPrefix = '' } = {}) {
  const models = [];
  const seen = new Set();

  for (const item of unwrapModels(data)) {
    if (!item || typeof item !== 'object') continue;
    let id = String(item.id ?? item.name ?? item.model ?? '').trim();
    // Google отдаёт 'models/gemini-3.6-flash', а в запросе нужен id без префикса.
    if (idPrefix && id.startsWith(idPrefix)) id = id.slice(idPrefix.length);
    if (!id || seen.has(id)) continue;
    // Anthropic отдаёт только чатовые модели; у остальных в списке лежат
    // эмбеддинги, озвучка и картинки — их отсеиваем здесь, а не в интерфейсе.
    if (protocol === 'openai' && !isChatModelId(id)) continue;
    seen.add(id);

    // Подпись бывает в display_name (Anthropic), displayName (Google) или name
    // (OpenRouter). Но name у части провайдеров — это сам id («models/gemini…»),
    // а путь с косой чертой подписью не является, иначе в списке будет мусор.
    const display = [item.display_name, item.displayName, item.name]
      .map(value => String(value ?? '').trim())
      .find(value => value && !value.includes('/') && value !== id) || '';

    models.push({
      id,
      label: modelLabel({ id, label: display }),
      // Имя поля у провайдеров разное: context_length у OpenRouter,
      // inputTokenLimit у Google, limit.context у OpenCode и Go.
      contextWindow: contextWindowOf({
        contextWindow: item.context_length ?? item.contextWindow ?? item.inputTokenLimit ?? item.limit?.context ?? 0
      })
    });
  }

  models.sort((left, right) => left.id.localeCompare(right.id));

  return models.slice(0, MAX_MODEL_LIST);
}

/**
 * Список моделей провайдера. Это не «модели, которыми можно пользоваться»:
 * депрецированные провайдер иногда отдаёт, а тариф ограничивает доступ. Поэтому
 * список — подсказка, а окончательная проверка — сам запрос генерации.
 */
export async function listModels({
  provider,
  apiKey = '',
  modelsUrl = '',
  timeoutMs = 0,
  fetchImpl
} = {}) {
  const def = getProvider(provider);
  if (!def) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: String(provider || ''), detail: 'провайдер не выбран' });
  }

  const url = String(modelsUrl || '').trim() || def.modelsUrl;
  if (!url) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: def.label, detail: 'не задан адрес списка моделей' });
  }

  const key = String(apiKey ?? '').trim();
  if (def.needsKey && !def.keyOptional && !key) {
    throw createError({ code: ERROR_CODES.CONFIG, provider: def.label, detail: 'нет ключа' });
  }

  // Ключ не всегда в заголовке: у родного эндпоинта Google он в query (?key=…),
  // и Authorization там ничего не значит.
  const queryAuth = def.modelsAuth === 'query';
  const finalUrl = queryAuth
    ? `${url}${url.includes('?') ? '&' : '?'}${def.modelsParam || 'key'}=${encodeURIComponent(key)}`
    : url;

  const data = await requestJson({
    url: finalUrl,
    method: 'GET',
    // При query-авторизации заголовок не отправляем: ключ уже в адресе, а
    // лишний Authorization часть серверов отвергает.
    headers: queryAuth ? { 'Content-Type': 'application/json' } : authHeaders(def, key),
    timeoutMs: timeoutFor(def, timeoutMs),
    fetchImpl,
    provider: def.label,
    model: '',
    local: Boolean(def.local)
  });

  return parseModelsResponse(data, { protocol: def.protocol, idPrefix: def.modelsIdPrefix || '' });
}
