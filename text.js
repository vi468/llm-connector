// llm/text.js — разбор ответа модели. Один разбор на оба протокола.
//
// Зачем отдельный файл: форма ответа у провайдеров разная, а вытаскивать текст
// приходится в одном месте. Здесь же — отсев не-чатовых моделей из списка и
// перевод расхода токенов к одной форме.

/**
 * Текст ответа из message OpenAI-совместимого тела.
 *
 * `content` бывает списком частей (сборки LM Studio и часть шлюзов), а у
 * «думающих» моделей рядом лежит `reasoning_content` / `reasoning`. Второе —
 * монолог модели, а не ответ: в ленту и в Telegram он попадать не должен.
 * Раньше в summarize.js брали `choices[0].message.content.trim()` напрямую —
 * на массиве это давало исключение, а на пустом content — пустую строку без
 * причины.
 */
export function extractMessageText(message) {
  if (!message || typeof message !== 'object') return '';

  const { content } = message;

  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        return part.text || part.content || '';
      })
      .join('');
  }

  return '';
}

/**
 * Расход токенов к одной форме. OpenAI-совместимые кладут prompt_tokens /
 * completion_tokens, Anthropic — input_tokens / output_tokens.
 *
 * `null` значит «провайдер о расходе молчит», а не «ноль»: ноль в отчёте о
 * стоимости означал бы бесплатный запрос.
 */
export function normalizeUsage(usage, kind = 'openai') {
  if (!usage || typeof usage !== 'object') return null;

  const num = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

  if (kind === 'anthropic') {
    const input = num(usage.input_tokens);
    const output = num(usage.output_tokens);
    const cached = num(usage.cache_read_input_tokens);
    if (!input && !output && !cached) return null;
    // Поле о кэше может отсутствовать вовсе — тогда это «провайдер не сообщил»,
    // а не «кэш не работал». Разницу несёт cacheKnown: без неё отчёт писал бы
    // «кэш 0 %» там, где данных просто нет.
    return {
      input,
      output,
      cached,
      reasoning: 0,
      cacheKnown: 'cache_read_input_tokens' in usage
    };
  }

  const input = num(usage.prompt_tokens);
  const output = num(usage.completion_tokens);
  const cached = num(usage.prompt_tokens_details?.cached_tokens);
  // Размышления — часть completion_tokens, а не добавка: по этой цифре видно,
  // что весь лимит ушёл в монолог и текста не осталось.
  const reasoning = num(usage.completion_tokens_details?.reasoning_tokens);
  if (!input && !output && !cached) return null;

  const normalized = {
    input,
    output,
    cached,
    reasoning,
    cacheKnown: Boolean(usage.prompt_tokens_details)
  };

  // Отдельно от токенов: OpenRouter считает стоимость сам и присылает готовой
  // (`cost`, в долларах). У остальных поля нет вовсе — «неизвестно» и «бесплатно»
  // разные вещи, поэтому ноль сюда не подставляем.
  const cost = typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost > 0
    ? usage.cost
    : null;
  if (cost !== null) normalized.cost = cost;

  return normalized;
}

// Модели, которые не умеют чат: эмбеддинги, распознавание речи, озвучка,
// картинки, модерация. Провайдеры отдают их в общем /v1/models (Zen, наоборот,
// прячет сам), и без отсева человек выбирает из списка то, что даёт 400.
const NON_CHAT_MODEL_RE = /(?:^|[-/_.])(embed|embedding|embeddings|whisper|tts|dall-e|moderation|rerank|audio|transcribe|image)(?:[-/_.]|$)/i;

export function isChatModelId(id) {
  const value = String(id ?? '').trim();
  if (!value) return false;
  return !NON_CHAT_MODEL_RE.test(value);
}

/** Человеческая подпись модели: имя от провайдера, иначе id. */
export function modelLabel(model) {
  const id = String(model?.id ?? '').trim();
  if (!id) return '';
  const name = String(model?.label ?? '').trim();
  return name && name !== id ? name : id;
}

/** Сколько токенов модель держит в одном запросе, или 0 — если не знаем. */
export function contextWindowOf(model) {
  const value = Number(model?.contextWindow);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
