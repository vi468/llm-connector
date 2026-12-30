# llm-connector

Подключение к LLM-провайдерам для расширений Chrome (MV3): один код на все
провайдеры, список моделей с самого провайдера, ошибки по кодам.

Без сборки, без зависимостей, без `node_modules`: файлы как есть, ESM, работает
в service worker. 13 провайдеров — OpenAI, Claude, DeepSeek, OpenRouter,
OpenCode Zen, OpenCode Go, Groq, Grok, Gemini, Mistral, Ollama, LM Studio и свой
OpenAI-совместимый шлюз.

```js
import { complete, listModels } from './llm/index.js';

const { text } = await complete({
  provider: 'openai',
  apiKey: 'sk-…',
  model: 'gpt-4o-mini',
  system: 'Ты редактор новостей',
  prompt: 'Текст новости',
  maxTokens: 4096
});

const models = await listModels({ provider: 'openai', apiKey: 'sk-…' });
```

## Быстро подключить к расширению

```sh
cp -r llm-connector ~/dev/<расширение>/llm
```

1. скопировать папку в расширение;
2. объявить хосты в `host_permissions` манифеста;
3. позвать `complete()`.

Подробно — [`examples/README.md`](examples/README.md), готовый клей с разбором
настроек и повторами — [`examples/glue.js`](examples/glue.js).

## Договор

Входная точка одна — `index.js`. Набор экспортов закреплён тестом
(`tests/boundaries.test.mjs`), поэтому «что модуль обещает» — это список, а не
догадка.

### `complete({ provider, apiKey, model, system, prompt, messages, maxTokens, chatUrl, timeoutMs, fetchImpl })`

Возвращает `{ text, usage, finishReason, truncated }`.

| параметр | по умолчанию | зачем |
|---|---|---|
| `system` | `''` | у Anthropic уходит в поле `system`, у OpenAI — сообщением с ролью |
| `prompt` / `messages` | — | что спросить; `messages` — для диалога. У OpenAI-совместимых `content` может быть массивом частей `{type:'text', text}` и `{type:'image_url', image_url:{url}}` — он уходит провайдеру как есть, а не строкой `[object Object]` |
| `maxTokens` | 0 (не отправлять) | у Claude подставится 4096, поле обязательно |
| `timeoutMs` | 60 000 облако, 180 000 локально | холодный старт локальной модели — десятки секунд |
| `sessionId` | `''` | стабильный id беседы; у OpenCode Go уходит в `x-opencode-session` (обязателен), у Zen помогает кэшу. Один id на беседу, не новый на каждый запрос |
| `fetchImpl` | `globalThis.fetch` | подмена для тестов |

### Модель

`model` обязателен для облачных провайдеров: пустая модель — это недонастройка,
и модуль говорит об этом сразу (`config`), а не отправляет запрос в никуда. Для
локальных (Ollama, LM Studio) пустое имя допустимо: LM Studio отвечает той
моделью, что загружена.

### `stream({ ...то же, onEvent })`

Тот же запрос, но текст приходит по мере генерации: панель показывает «пишу…» и
живой текст вместо спиннера. Возвращает `{ text, usage, finishReason, toolCalls, truncated }`.

```js
const { text } = await stream({
  provider: 'openrouter',
  apiKey,
  model,
  prompt,
  extra: { usage: { include: true } },   // расход в потоке просят только так
  onEvent: (event) => {
    // {type: 'text' | 'tool' | 'usage' | 'finish' | 'error'}
    if (event.type === 'text') paint(event.text);
  }
});
```

События нейтральные: рисовать из них интерфейс — дело приложения. Таймаут потока
180 000 мс (ответ может честно писаться минутами), переопределяется `timeoutMs`.

### Инструменты

```js
await complete({ ... , tools: [{ type: 'function', function: { name, description, parameters } }] });
// → { text: '', toolCalls: [{ id, name, arguments }], finishReason: 'tool_calls' }
```

Поддержаны у OpenAI-совместимых провайдеров. У Anthropic свой формат описания
инструментов, и притворяться, что он такой же, модуль не станет: вызов с `tools`
для него — ошибка `config`, а не молча сломанный запрос.

Поля конкретного шлюза (`session_id` у OpenRouter, `reasoning`, `stream_options`)
передаются через `extra` — модуль их не выдумывает.

### `listModels({ provider, apiKey, modelsUrl, timeoutMs, fetchImpl })`

Возвращает `[{ id, label, contextWindow }]`. Это подсказка, а не гарантия: у
провайдера бывают модели, недоступные тарифу.

### Ошибки

`Error` с полями `code`, `message` (по-русски), `detail` (ответ провайдера как
есть), `status`, `retryAfterMs`, `local`.

| `code` | что значит |
|---|---|
| `config` | провайдер/модель/ключ не настроены — это не сбой сети |
| `auth` | ключ не принят (401/403) |
| `model` | модели нет или адрес не найден (404) |
| `rate` | лимит или баланс (429), смотрите `retryAfterMs` |
| `server` | 5xx |
| `network` | нет связи; у локального сервера фраза другая — «проверьте, что он запущен» |
| `timeout` | не ответил вовремя |
| `empty` | ответ без текста: вероятно, весь лимит ушёл на размышления |
| `http` | прочее |

`isRetryable(code)` — повторять ли запрос. Решение о повторах остаётся у
приложения: это про деньги, а не про протокол.

У ошибки `empty` есть `usage` и `finishReason`: токены за пустой ответ провайдер
уже списал, и без них приложение не посчитает, сколько стоил сбой. Повторять
пустой ответ имеет смысл один раз — он не редкость у «думающих» моделей.

`usage` в ответе: `{ input, output, cached, reasoning, cacheKnown, cost? }`.
`cacheKnown: false` значит «провайдер о кэше промолчал», а не «кэш не работал»;
`cost` приходит только у OpenRouter — остальные цену не сообщают вовсе, и
подставлять ноль вместо «неизвестно» нельзя.

## Чего модуль не делает

| не здесь | где |
|---|---|
| промпты | приложение |
| что делать с текстом (перевести, сжать, не трогать) | приложение |
| в каких полях настроек ключи | приложение |
| повторы, таймауты под задачу | приложение |
| `chrome.storage`, DOM, попап | приложение |
| логирование | приложение |

Границу сторожит `tests/boundaries.test.mjs`: в файлах нет `chrome.`,
`document.`, `window.`, `localStorage`, имён полей настроек и импортов за
пределы модуля.

## Провайдеры

| id | протокол | ключ | особенности |
|---|---|---|---|
| `openai` | openai | да | — |
| `anthropic` | anthropic | да | свой формат: `/v1/messages`, `x-api-key`, `max_tokens` обязателен |
| `deepseek` | openai | да | — |
| `openrouter` | openai | да | 465 моделей в списке; окно контекста приходит в `context_length` |
| `opencode` | openai | да | Zen: чат — `/inference/openai/v1/chat/completions`, список — `/inference/v1/models` |
| `opencode-go` | openai | да | Go: отдельная подписка, пути под `/inference/go/…`; обязателен `x-opencode-session` (через `sessionId`) |
| `groq` | openai | да | — |
| `grok` | openai | да | — |
| `gemini` | openai | да | у OpenAI-слоя **нет** списка моделей; список с родного `/v1beta/models`, ключ в `?key=` |
| `mistral` | openai | да | — |
| `ollama` | openai | нет | `http://localhost:11434/v1` |
| `lmstudio` | openai | нет | `http://localhost:1234/v1` |
| `custom` | openai | по желанию | адреса вводит человек; у шлюза авторизация может быть выключена (`keyOptional`), для чужого хоста нужно разрешение |

Адреса сняты с документации и проверены запросами без ключа (22.11.2026):
401/403 — путь верный, 200 — список пришёл. **Списков моделей в каталоге нет
намеренно**: они устаревают за месяц (у OpenCode Zen 17–19 ноября 2026 разом
ушли GLM 5.2, GLM 5.1, Gemini 3.1 Pro и Gemini 3 Flash), поэтому модели всегда
спрашиваются у провайдера.

## Обновление копии в расширении

Модуль живёт отдельным репозиторием, а в расширениях лежит копией. Обновление:

```sh
cp -r <путь>/llm-connector/* <расширение>/llm/
```

Если расширение ведёт запись источника (у `project-news` это `llm/SOURCE.json`),
перенесите туда новую версию из `VERSION` — иначе не будет видно, что именно
скопировано.

## Тесты

```sh
node --test
```

Встроенный раннер Node, без зависимостей. Сеть не нужна: `fetch` подменяется.

## Ограничения

- инструменты только у OpenAI-совместимых провайдеров: у Anthropic свой формат,
  и он честно не поддержан, а не «примерно работает»;
- текст и изображения у OpenAI-совместимых провайдеров (Anthropic пока только
  текст); аудио не поддерживается;
- нет своего кеша моделей и политики повторов — это дело приложения.
