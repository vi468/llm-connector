// llm/errors.js — сбой провайдера в код и в понятную фразу.
//
// Почему код, а не текст: по коду решается, повторять запрос или нет. Раньше
// summarize.js повторял всё подряд три раза — включая 401, который от повтора
// не меняется, и это три лишних запроса и шесть секунд ожидания на каждое
// сообщение.
//
// Почему фраза по-русски: человек видит её в логе расширения, а не в консоли
// разработчика. Английский текст провайдера остаётся в `detail` — там его и
// читают, когда нужны подробности.

export const ERROR_CODES = Object.freeze({
  CONFIG: 'config',   // провайдер/модель/ключ не настроены — это не сбой сети
  AUTH: 'auth',       // ключ не принят
  MODEL: 'model',     // модели нет / адрес не найден
  RATE: 'rate',       // лимит или баланс
  SERVER: 'server',   // 5xx
  NETWORK: 'network', // нет связи
  TIMEOUT: 'timeout', // не ответил за отведённое время
  EMPTY: 'empty',     // ответ без текста (размышления съели лимит)
  HTTP: 'http'        // прочие коды
});

/** Код по HTTP-статусу ответа. */
export function codeForStatus(status) {
  const code = Number(status);
  if (code === 401 || code === 403) return ERROR_CODES.AUTH;
  if (code === 404) return ERROR_CODES.MODEL;
  if (code === 408) return ERROR_CODES.TIMEOUT;
  if (code === 429) return ERROR_CODES.RATE;
  if (code >= 500 && code < 600) return ERROR_CODES.SERVER;
  return ERROR_CODES.HTTP;
}

/**
 * Повторять ли запрос. Отказ по ключу, отсутствие модели и ошибка конфига от
 * повтора не меняются: это деньги и секунды впустую.
 */
export function isRetryable(code) {
  return code === ERROR_CODES.RATE
    || code === ERROR_CODES.NETWORK
    || code === ERROR_CODES.TIMEOUT
    || code === ERROR_CODES.SERVER
    || code === ERROR_CODES.EMPTY;
}

// Какой заголовок прислал сервер: Headers из fetch или обычный объект —
// тесты подставляют объект, боевой код получает Headers.
function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === want) return String(value ?? '');
  }
  return '';
}

/**
 * Сколько ждать перед повтором, если провайдер сказал сам (`retry-after`).
 * Значение бывает и секундами, и датой HTTP. `0` — провайдер молчит.
 */
export function retryAfterMs(headers) {
  const raw = String(headerValue(headers, 'retry-after') || '').trim();
  if (!raw) return 0;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);

  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());

  return 0;
}

/**
 * Фраза для лога. `provider` — подпись из каталога, `model` — id модели.
 * Незнакомый код показываем как есть, с пометкой: выдуманный перевод
 * незнакомой ошибки хуже исходного текста.
 */
export function describeError({ code, provider = '', model = '', status = 0, detail = '', maxTokens = 0, local = false } = {}) {
  const where = [provider, model].filter(Boolean).join(' · ');
  const tail = where ? ` (${where})` : '';

  switch (code) {
    case ERROR_CODES.CONFIG:
      return `ИИ не настроен${detail ? `: ${detail}` : ''}. Проверьте ключ и модель в настройках`;
    case ERROR_CODES.AUTH:
      return `Ключ не принят${tail}. Проверьте ключ в настройках`;
    case ERROR_CODES.MODEL:
      return `Провайдер не нашёл модель или адрес${tail}. Выберите другую модель в настройках`;
    case ERROR_CODES.RATE:
      return `Лимит или баланс исчерпан${tail}. Подождите или смените провайдера`;
    case ERROR_CODES.SERVER:
      return `Провайдер ответил ошибкой ${status || '5xx'}${tail}. Повторите позже`;
    case ERROR_CODES.NETWORK:
      // Локальный сервер не отвечает по другой причине, чем облако, и совет
      // «проверьте интернет» здесь только сбивает: Ollama просто не запущен.
      return local
        ? `Локальный сервер не отвечает${tail}. Проверьте, что он запущен, и адрес в настройках`
        : `Нет связи с провайдером${tail}. Проверьте интернет или адрес в настройках`;
    case ERROR_CODES.TIMEOUT:
      return local
        ? `Локальный сервер не ответил вовремя${tail}: первый запрос грузит модель в память — повторите`
        : `Провайдер не ответил вовремя${tail}. Повторите позже`;
    case ERROR_CODES.EMPTY:
      return `Модель не вернула текст${tail}: возможно, весь лимит${maxTokens ? ` (${maxTokens} токенов)` : ''} ушёл на размышления. Выберите модель без размышлений`;
    default:
      return `Модель вернула ошибку${status ? ` ${status}` : ''}${tail}${detail ? `: ${detail}` : ''}`;
  }
}

/**
 * Ошибка с кодом и готовой фразой. `detail` — ответ провайдера как есть,
 * обрезанный: тело ошибки иногда весит килобайты, а в лог нужно первое.
 */
export function createError({ code = ERROR_CODES.HTTP, provider = '', model = '', status = 0, detail = '', maxTokens = 0, retryAfter = 0, local = false } = {}) {
  const text = String(detail ?? '').slice(0, 300);
  const error = new Error(
    describeError({ code, provider, model, status, detail: text, maxTokens, local })
  );
  error.local = Boolean(local);
  error.code = code;
  error.status = status || 0;
  error.detail = text;
  error.retryAfterMs = retryAfter || 0;
  error.userMessage = error.message;
  return error;
}
