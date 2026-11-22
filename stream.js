// llm/stream.js — поток ответа: разбор серверных событий и сборка в целый ответ.
//
// Зачем отдельным файлом: поток — это разбор мусора, а не сеть. Провайдеры
// присылают куски, разделённые двумя переводами строк, с префиксом «data: », и
// среди них бывает служебное (`[DONE]`, комментарии-пинги, пустые строки).
// Ошибка здесь видна как «ответ пустой» или «половина текста», то есть проверяется
// тестом, а не глазами в живом чате.
//
// Поток приходит не целиком: куски разрезаны произвольно — посреди строки и посреди
// самого слова «data:». Поэтому leftover не украшение: без него на стыке куски
// теряются, и это самая частая ошибка в разборе SSE.
//
// Разбор перенесён из chat-assist (background/stream-parse.js) — там он проверен
// живыми прогонами Anthropic и OpenRouter.

/** Пустое событие: `[DONE]`, комментарий, битый JSON — не повод падать. */
function emitPayload(payload, onEvent) {
  if (!payload || payload === '[DONE]') return;

  let data;
  try {
    data = JSON.parse(payload);
  } catch {
    // Обрывок JSON: провайдер мог прислать служебную строку.
    return;
  }

  handleEvent(data, onEvent);
}

/** Один блок SSE: строки «data: …» собираются в один payload. */
function emitBlock(block, onEvent) {
  const dataLines = [];

  for (const line of String(block).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    if (!trimmed.startsWith('data:')) continue;
    dataLines.push(trimmed.slice(5).trim());
  }

  if (dataLines.length) emitPayload(dataLines.join('\n'), onEvent);
}

/**
 * Разборщик потока. `push(chunk)` — кусок от провайдера, `finish()` — конец.
 * События: `{type: 'text'|'tool'|'usage'|'finish'|'error'}`.
 */
export function createSseParser({ onEvent = () => {} } = {}) {
  let leftover = '';

  const push = (chunk) => {
    leftover += String(chunk || '');
    const parts = leftover.split('\n\n');
    // Последний кусок может быть неполным — следующий push его достроит.
    leftover = parts.pop() || '';

    for (const part of parts) emitBlock(part, onEvent);
  };

  const finish = () => {
    if (leftover.trim()) {
      emitBlock(leftover, onEvent);
      leftover = '';
    }
  };

  return { push, finish };
}

function handleEvent(data, onEvent) {
  // Ошибку провайдер присылает прямо в потоке, код ответа при этом 200.
  if (data.error) {
    onEvent({ type: 'error', message: data.error.message || 'Провайдер вернул ошибку' });
    return;
  }

  const choice = data?.choices?.[0];

  if (!choice) {
    // У Anthropic свой формат: всё в data.type.
    handleAnthropicEvent(data, onEvent);
    return;
  }

  const delta = choice.delta || {};
  if (delta.content) onEvent({ type: 'text', text: delta.content });

  // Вызов инструмента приходит кусками: id и имя — в первом, аргументы — дальше.
  for (const call of delta.tool_calls || []) {
    onEvent({
      type: 'tool',
      index: call.index || 0,
      id: call.id || null,
      name: call.function?.name || null,
      arguments: call.function?.arguments || ''
    });
  }

  if (data.usage) onEvent({ type: 'usage', usage: data.usage });
  if (choice.finish_reason) onEvent({ type: 'finish', reason: choice.finish_reason });
}

function handleAnthropicEvent(data, onEvent) {
  if (data.type === 'content_block_delta') {
    const delta = data.delta || {};
    if (delta.type === 'text_delta' && delta.text) onEvent({ type: 'text', text: delta.text });
  }

  if (data.type === 'message_start' && data.message?.usage) {
    onEvent({ type: 'usage', usage: data.message.usage });
  }

  if (data.type === 'message_delta' && data.usage) {
    onEvent({ type: 'usage', usage: data.usage });
  }

  // У Claude причина конца лежит в `delta.stop_reason`, а не в `finish_reason`.
  // Без этой строки обрыв по лимиту (`max_tokens`) не замечался бы вовсе, и поток
  // возвращал бы обрубок как целый ответ.
  const stop = data.delta?.stop_reason;
  if (stop) onEvent({ type: 'finish', reason: stop === 'max_tokens' ? 'length' : stop });

  if (data.type === 'error') {
    onEvent({ type: 'error', message: data.error?.message || 'Ошибка Anthropic' });
  }
}

/**
 * Собрать поток в целый ответ: текст, вызовы инструментов, расход.
 *
 * Аргументы инструмента приходят кусками, поэтому склеиваются по index. Собрать
 * их в конце — единственный способ не потерять половину: потерянные аргументы
 * означают вызов с пустым запросом.
 */
export function createStreamCollector({ onEvent = () => {} } = {}) {
  let text = '';
  let usage = null;
  let finishReason = null;
  let failure = null;
  const calls = new Map();

  const parser = createSseParser({
    onEvent: (event) => {
      if (event.type === 'text') {
        text += event.text;
        onEvent(event);
      }

      if (event.type === 'tool') {
        const current = calls.get(event.index) || { id: null, name: '', arguments: '' };
        if (event.id) current.id = event.id;
        if (event.name) current.name += event.name;
        if (event.arguments) current.arguments += event.arguments;
        calls.set(event.index, current);
        onEvent(event);
      }

      if (event.type === 'usage') usage = event.usage;
      if (event.type === 'finish') finishReason = event.reason || null;
      if (event.type === 'error') failure = event.message || 'Провайдер вернул ошибку';
    }
  });

  return {
    push: parser.push,
    finish: () => {
      parser.finish();

      return {
        text,
        usage,
        finishReason,
        error: failure,
        // Порядок — по index: параллельные вызовы приходят перемешанными.
        toolCalls: [...calls.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, call]) => ({ id: call.id || null, name: call.name, arguments: call.arguments }))
      };
    }
  };
}
