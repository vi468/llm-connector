// llm/providers.js — каталог провайдеров: только про то, КАК подключиться.
//
// Списков моделей здесь намеренно нет. Каталоги у провайдеров меняются
// постоянно: у OpenCode Zen 17–19 ноября 2026 разом ушли GLM 5.2, GLM 5.1,
// Gemini 3.1 Pro и Gemini 3 Flash, а депрекации публикуются датами каждую
// неделю. Захардкоженный список моделей через месяц предлагает то, чего уже
// нет, и человек получает 404 вместо саммари. Поэтому модели спрашиваются у
// провайдера через modelsUrl и кешируются в настройках.
//
// Моделей «по умолчанию» здесь нет вовсе: какую модель предлагать — решает
// приложение (ai-config.js). Модуль умеет подключиться и поговорить, а не
// выбирать за человека.
//
// Два адреса, а не один baseUrl. У OpenCode Zen чат и список моделей живут по
// разным путям: /inference/openai/v1/chat/completions и /inference/v1/models.
// «Дописать путь к baseUrl» — не правило, а совпадение, поэтому chatUrl и
// modelsUrl стоят отдельно, ровно как в доках провайдера.
//
// Протоколов два: 'openai' (/chat/completions + Bearer) и 'anthropic'
// (/messages + x-api-key). Всё остальное — те же два протокола с другим
// адресом, поэтому нового файла на провайдера не нужно.

// Провайдер, который предлагается, когда человек ничего не выбирал: прежнее
// поведение расширения было именно таким, и обновление не должно менять
// настройки молча.
export const DEFAULT_PROVIDER = 'openai';

export const PROVIDERS = [
  {
    id: 'openai',
    label: 'OpenAI (ChatGPT)',
    protocol: 'openai',
    chatUrl: 'https://api.openai.com/v1/chat/completions',
    modelsUrl: 'https://api.openai.com/v1/models',
    needsKey: true,
    docs: 'https://platform.openai.com/docs/api-reference/chat'
  },
  {
    id: 'anthropic',
    label: 'Claude (Anthropic)',
    protocol: 'anthropic',
    chatUrl: 'https://api.anthropic.com/v1/messages',
    modelsUrl: 'https://api.anthropic.com/v1/models',
    needsKey: true,
    docs: 'https://docs.anthropic.com/en/api/messages'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    chatUrl: 'https://api.deepseek.com/v1/chat/completions',
    modelsUrl: 'https://api.deepseek.com/v1/models',
    needsKey: true,
    docs: 'https://api-docs.deepseek.com/'
  },
  {
    id: 'openrouter',
    label: 'OpenRouter (много моделей)',
    protocol: 'openai',
    chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    needsKey: true,
    docs: 'https://openrouter.ai/docs/quickstart'
  },
  {
    id: 'opencode',
    label: 'OpenCode Zen',
    protocol: 'openai',
    // Пути несимметричны: чат — по /inference/openai/v1/chat/completions,
    // список моделей — по /inference/v1/models. Проверено по докам
    // https://opencode.ai/docs/console/models/ (22.11.2026).
    chatUrl: 'https://opencode.ai/inference/openai/v1/chat/completions',
    modelsUrl: 'https://opencode.ai/inference/v1/models',
    needsKey: true,
    // OpenCode просит стабильный id беседы: у Go он обязателен, у Console
    // помогает кэшу промпта. Заголовок ставит index.js, если передан sessionId.
    sessionHeader: 'x-opencode-session',
    docs: 'https://opencode.ai/docs/console/models/'
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    protocol: 'openai',
    // Go — отдельная подписка OpenCode и отдельный путь: и чат, и список
    // моделей живут под /inference/go/... (доки, 25.12.2026).
    chatUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
    modelsUrl: 'https://opencode.ai/inference/go/v1/models',
    needsKey: true,
    // Go без x-opencode-session отвечает 400 MissingSessionID и не маршрутизирует
    // запрос. Один стабильный id на беседу — его передаёт приложение.
    sessionHeader: 'x-opencode-session',
    docs: 'https://opencode.ai/docs/console/go/'
  },
  {
    id: 'groq',
    label: 'Groq',
    protocol: 'openai',
    chatUrl: 'https://api.groq.com/openai/v1/chat/completions',
    modelsUrl: 'https://api.groq.com/openai/v1/models',
    needsKey: true,
    docs: 'https://console.groq.com/docs/openai'
  },
  {
    id: 'grok',
    label: 'Grok (xAI)',
    protocol: 'openai',
    chatUrl: 'https://api.x.ai/v1/chat/completions',
    modelsUrl: 'https://api.x.ai/v1/models',
    needsKey: true,
    docs: 'https://docs.x.ai/docs/api-reference'
  },
  {
    id: 'gemini',
    label: 'Gemini (Google)',
    protocol: 'openai',
    // OpenAI-совместимый слой Google: чат — по этому адресу (проверено живьём
    // 22.11.2026: POST без ключа отвечает 400 «Missing or invalid Authorization
    // header», то есть путь верный).
    chatUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    // А списка моделей в OpenAI-слое НЕТ: GET /v1beta/openai/models отдаёт 404.
    // Поэтому список берём с родного эндпоинта, а он требует ключ в query
    // (?key=…), а не в заголовке — отсюда modelsAuth/modelsParam.
    modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
    modelsAuth: 'query',
    modelsParam: 'key',
    // Родной ответ зовёт модели 'models/gemini-3.6-flash', а в запросе нужен
    // id без префикса.
    modelsIdPrefix: 'models/',
    needsKey: true,
    docs: 'https://ai.google.dev/gemini-api/docs/openai'
  },
  {
    id: 'mistral',
    label: 'Mistral',
    protocol: 'openai',
    chatUrl: 'https://api.mistral.ai/v1/chat/completions',
    modelsUrl: 'https://api.mistral.ai/v1/models',
    needsKey: true,
    docs: 'https://docs.mistral.ai/api/'
  },
  {
    id: 'ollama',
    label: 'Ollama (локально)',
    protocol: 'openai',
    // Ключ не нужен; адрес можно переопределить, если Ollama не на этой машине.
    chatUrl: 'http://localhost:11434/v1/chat/completions',
    modelsUrl: 'http://localhost:11434/v1/models',
    needsKey: false,
    local: true,
    docs: 'https://docs.ollama.com/api/openai-compatibility'
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (локально)',
    protocol: 'openai',
    chatUrl: 'http://localhost:1234/v1/chat/completions',
    modelsUrl: 'http://localhost:1234/v1/models',
    needsKey: false,
    local: true,
    docs: 'https://lmstudio.ai/docs/app/api/endpoints/openai'
  },
  {
    id: 'custom',
    label: 'Свой шлюз (OpenAI-совместимый)',
    protocol: 'openai',
    // Адреса вводит человек: прокси, корпоративный шлюз, Ollama на другой
    // машине. Для чужого хоста приложение спрашивает разрешение отдельно.
    chatUrl: '',
    modelsUrl: '',
    needsKey: true,
    // Ключ спрашиваем, но не требуем: половина своих шлюзов (llama.cpp, vLLM,
    // LiteLLM за VPN) работает без авторизации. Требовать ключ там значило бы
    // не дать подключиться вовсе.
    keyOptional: true,
    editable: true,
    docs: ''
  }
];

export function getProvider(id) {
  const want = String(id ?? '').trim();
  if (!want) return null;
  return PROVIDERS.find(provider => provider.id === want) || null;
}

/** Провайдер без ключа — локальный сервер: ключ ему не нужен и не спрашивается. */
export function isKeylessProvider(id) {
  const provider = getProvider(id);
  return Boolean(provider) && !provider.needsKey;
}

/**
 * Что не так с записью каталога. Нужно тесту: пропущенный адрес не падает, а
 * молча превращает провайдера в нерабочий пункт списка.
 */
export function providerIssues() {
  const issues = [];
  const seen = new Set();

  for (const provider of PROVIDERS) {
    const where = `провайдер ${provider.id || '(без id)'}`;

    if (!provider.id) issues.push(`${where}: нет id`);
    if (seen.has(provider.id)) issues.push(`${where}: id повторяется`);
    seen.add(provider.id);

    if (!provider.label) issues.push(`${where}: нет подписи`);
    if (provider.protocol !== 'openai' && provider.protocol !== 'anthropic') {
      issues.push(`${where}: неизвестный протокол ${provider.protocol}`);
    }
    if (!provider.editable) {
      if (!provider.chatUrl) issues.push(`${where}: нет chatUrl`);
      if (!provider.modelsUrl) issues.push(`${where}: нет modelsUrl`);
    }
    if (provider.modelsAuth && !['header', 'query'].includes(provider.modelsAuth)) {
      issues.push(`${where}: неизвестный modelsAuth ${provider.modelsAuth}`);
    }
    if (provider.modelsAuth === 'query' && !provider.modelsParam) {
      issues.push(`${where}: modelsAuth: query без modelsParam`);
    }
    if (typeof provider.needsKey !== 'boolean') issues.push(`${where}: needsKey не задан`);
  }

  return issues;
}
