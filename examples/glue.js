// Пример клея между настройками расширения и модулем llm/.
//
// Это НЕ часть модуля — это образец того, что пишется на стороне расширения.
// Модуль не знает, где у вас лежат ключи и какая модель по умолчанию; здесь
// ровно эти два решения и приняты. Копируйте как есть или правьте под себя.

import { getProvider, complete, isRetryable, listModels } from '../index.js';

// Имена полей — ваши. Модуль их не читает.
export const DEFAULTS = {
  provider: 'openai',
  models: { openai: 'gpt-4o-mini' } // только там, где модель точно есть
};

/** Кто отвечает и чем зовём: провайдер из настроек, ключ, адрес, модель. */
export function resolveTarget(settings = {}) {
  const asked = String(settings.llmProvider || '').trim();
  const provider = getProvider(asked) ? asked : DEFAULTS.provider;
  const def = getProvider(provider);

  const keys = settings.llmKeys && typeof settings.llmKeys === 'object' ? settings.llmKeys : {};
  const urls = settings.llmUrls && typeof settings.llmUrls === 'object' ? settings.llmUrls : {};
  const override = urls[provider] && typeof urls[provider] === 'object' ? urls[provider] : {};

  const apiKey = String(keys[provider] || '').trim();
  const model = String(settings.llmModel || '').trim() || DEFAULTS.models[provider] || '';

  const missingKey = def.needsKey && !apiKey;
  const missingModel = !model;

  return {
    provider,
    label: def.label,
    apiKey,
    model,
    chatUrl: String(override.chatUrl || '').trim() || def.chatUrl,
    ready: !missingKey && !missingModel,
    problem: missingKey
      ? `${def.label}: нет ключа`
      : missingModel ? `${def.label}: не выбрана модель` : ''
  };
}

/**
 * Один вопрос модели с повторами. Повторы — решение приложения, а не модуля:
 * поэтому здесь, а не в llm/.
 */
export async function ask(settings, { system = '', prompt, maxTokens = 4096, retries = 3 } = {}) {
  const target = resolveTarget(settings);
  if (!target.ready) {
    return { ok: false, text: '', error: target.problem };
  }

  let lastError = '';

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const result = await complete({
        provider: target.provider,
        apiKey: target.apiKey,
        chatUrl: target.chatUrl,
        model: target.model,
        system,
        prompt,
        maxTokens
      });
      return { ok: true, text: result.text, usage: result.usage };
    } catch (error) {
      lastError = error.userMessage || error.message;

      // Отказ по ключу и отсутствие модели от повтора не меняются.
      if (!isRetryable(error.code) || attempt === retries) break;

      const pause = error.retryAfterMs || 2000 * attempt;
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }

  return { ok: false, text: '', error: lastError };
}

/**
 * Список моделей для выпадающего списка в настройках.
 * Кешировать — дело приложения: у OpenRouter это больше четырёхсот строк.
 */
export async function loadModels(settings, provider) {
  // Импорт статический, не динамический: в service worker MV3 динамический
  // import() запрещён спецификацией — модуль должен быть в графе с самого старта.
  const target = resolveTarget({ ...settings, llmProvider: provider });
  return listModels({ provider: target.provider, apiKey: target.apiKey, modelsUrl: '' });
}
