// Границы модуля: что он не имеет права знать и что обещает наружу.
//
// Тихие поломки, которые здесь ловятся:
//   1. модуль узнал про chrome/DOM — переиспользовать и тестировать без браузера
//      уже нельзя;
//   2. в модуль просочились имена полей настроек приложения — подключившее
//      расширение получит чужую настройку и выключит себе функцию чужой галочкой;
//   3. модуль тянет файлы извне себя — копия в чужом расширении не соберётся;
//   4. набор экспортов разъехался с договором — потребитель узнает об этом
//      в рантайме;
//   5. версия в VERSION и package.json разъехалась — при вендоринге не понять,
//      что именно скопировано.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const llmDir = join(here, '..');

function llmFiles() {
  return readdirSync(llmDir).filter(name => name.endsWith('.js'));
}

// Комментарии выкидываем: в них слово «chrome.» встречается как объяснение
// («ни сети, ни chrome»), и тест не должен на этом падать.
function codeOnly(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

test('LLM-BOUND #1: в llm/ нет chrome, DOM и хранилища', () => {
  for (const name of llmFiles()) {
    const source = codeOnly(readFileSync(join(llmDir, name), 'utf8'));

    for (const forbidden of ['chrome.', 'document.', 'window.', 'localStorage']) {
      assert.equal(
        source.includes(forbidden),
        false,
        `llm/${name} трогает ${forbidden} — модуль должен быть переиспользуемым`
      );
    }
  }
});

test('LLM-BOUND #2: все относительные импорты модуля с явным .js', () => {
  // Требование ESM в браузере: без расширения service worker не загрузит модуль.
  for (const name of llmFiles()) {
    const source = readFileSync(join(llmDir, name), 'utf8');
    const imports = source.matchAll(/from\s+'(\.[^']+)'/g);

    for (const [, path] of imports) {
      assert.ok(path.endsWith('.js'), `llm/${name}: импорт ${path} без .js`);
    }
  }
});


test('LLM-BOUND #5: модуль не знает имён полей настроек расширения', () => {
  // Политика расширения живёт в ai-config.js и settings.js. Имя поля здесь
  // означало бы, что модуль читает чужие настройки — а он их не читает вовсе.
  const forbidden = ['LLM_KEYS', 'LLM_URLS', 'LLM_PROVIDER', 'LLM_MODEL', 'TEXT_MODE', 'OPENAI_API_KEY', 'OPENAI_URL'];

  for (const name of llmFiles()) {
    const source = codeOnly(readFileSync(join(llmDir, name), 'utf8'));

    for (const field of forbidden) {
      assert.equal(
        source.includes(field),
        false,
        `llm/${name} упоминает поле настроек ${field} — это дело расширения, а не модуля`
      );
    }
  }
});

test('LLM-BOUND #6: модуль не импортирует ничего за своими пределами', () => {
  // Признак готовности к выносу: папку можно перенести целиком, и она соберётся.
  for (const name of llmFiles()) {
    const source = readFileSync(join(llmDir, name), 'utf8');

    for (const [, path] of source.matchAll(/from\s+'([^']+)'/g)) {
      assert.ok(
        path.startsWith('./') && !path.startsWith('../'),
        `llm/${name} импортирует ${path} — модуль должен быть самодостаточным`
      );
    }
  }
});

test('LLM-BOUND #7: публичный договор — ровно перечисленные экспорты', () => {
  // Список намеренно закреплён: добавление экспорта — это изменение API, и
  // узнать о нём лучше в тесте, чем у второго потребителя.
  const expected = [
    'DEFAULT_PROVIDER',
    'DEFAULT_TIMEOUT_MS',
    'ERROR_CODES',
    'LOCAL_TIMEOUT_MS',
    'MAX_MODEL_LIST',
    'PROVIDERS',
    'STREAM_TIMEOUT_MS',
    'codeForStatus',
    'complete',
    'createSseParser',
    'createStreamCollector',
    'describeError',
    'extractMessageText',
    'getProvider',
    'isKeylessProvider',
    'isRetryable',
    'listModels',
    'normalizeUsage',
    'parseModelsResponse',
    'providerIssues',
    'retryAfterMs',
    'stream'
  ];

  return import('../index.js').then(module => {
    assert.deepEqual(Object.keys(module).sort(), expected);
  });
});

test('LLM-BOUND #8: версия модуля одна — в VERSION и package.json', () => {
  const version = readFileSync(join(llmDir, 'VERSION'), 'utf8').trim();
  const manifest = JSON.parse(readFileSync(join(llmDir, 'package.json'), 'utf8'));

  assert.match(version, /^\d+\.\d+\.\d+$/, 'версия — по semver');
  assert.equal(manifest.version, version, 'две версии разъедутся при вендоринге');
  assert.equal(manifest.exports, './index.js', 'входная точка одна');
});

test('LLM-BOUND #9: у модуля есть README с границей ответственности', () => {
  const readme = readFileSync(join(llmDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('Чего модуль не делает'), 'без границы README не README');
  assert.ok(readme.includes('complete('), 'договор вызова должен быть описан');
});

