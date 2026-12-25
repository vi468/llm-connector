// Каталог провайдеров: то, что не падает при поломке, а молча перестаёт работать.
//
// Пропущенный адрес не даёт исключения — провайдер просто превращается в
// нерабочий пункт списка, и человек видит «модель не найдена» вместо причины.

import test from 'node:test';
import assert from 'node:assert/strict';

const { PROVIDERS, DEFAULT_PROVIDER, getProvider, isKeylessProvider, providerIssues } =
  await import('../providers.js');

test('LLM-PROVIDERS #1: в каталоге нет битых записей', () => {
  assert.deepEqual(providerIssues(), []);
});

test('LLM-PROVIDERS #2: провайдер по умолчанию существует и с ним работает OpenAI', () => {
  const provider = getProvider(DEFAULT_PROVIDER);
  assert.ok(provider, 'провайдер по умолчанию обязан быть в каталоге');
  assert.equal(provider.protocol, 'openai');
});

test('LLM-PROVIDERS #2б: каталог не решает, какую модель предлагать', () => {
  // Модель по умолчанию — политика расширения (ai-config.js, DEFAULT_MODELS).
  // В модуле её нет: второе расширение не должно получать чужой выбор.
  for (const provider of PROVIDERS) {
    assert.equal('defaultModel' in provider, false, `${provider.id}: модель по умолчанию не дело каталога`);
  }
});

test('LLM-PROVIDERS #3: у каждого провайдера протокол из двух известных', () => {
  for (const provider of PROVIDERS) {
    assert.ok(
      provider.protocol === 'openai' || provider.protocol === 'anthropic',
      `${provider.id}: незнакомый протокол ${provider.protocol}`
    );
  }
});

test('LLM-PROVIDERS #4: локальные серверы не требуют ключа, облачные требуют', () => {
  assert.equal(isKeylessProvider('ollama'), true);
  assert.equal(isKeylessProvider('lmstudio'), true);
  assert.equal(isKeylessProvider('openai'), false);
  assert.equal(isKeylessProvider('нет-такого'), false);

  for (const provider of PROVIDERS) {
    if (provider.local) assert.equal(provider.needsKey, false, `${provider.id}: локальный, но с ключом`);
  }
});

test('LLM-PROVIDERS #5: у Zen разные пути для чата и списка моделей', () => {
  // Именно из-за этого в каталоге два адреса, а не один baseUrl: у Zen чат
  // живёт по /inference/openai/v1/…, а список моделей — по /inference/v1/…
  const zen = getProvider('opencode');
  assert.ok(zen);
  assert.match(zen.chatUrl, /\/inference\/openai\/v1\/chat\/completions$/);
  assert.match(zen.modelsUrl, /\/inference\/v1\/models$/);
});

test('LLM-PROVIDERS #7: у OpenCode Go свои пути под /inference/go', () => {
  // У Go отдельная подписка и отдельный шлюз: чат — OpenAI-совместимый
  // /inference/go/openai/v1/chat/completions, список — /inference/go/v1/models.
  // Смешать с Zen (opencode) значило бы получить 404 вместо ответа.
  const go = getProvider('opencode-go');
  assert.ok(go);
  assert.equal(go.protocol, 'openai');
  assert.equal(go.needsKey, true);
  assert.match(go.chatUrl, /\/inference\/go\/openai\/v1\/chat\/completions$/);
  assert.match(go.modelsUrl, /\/inference\/go\/v1\/models$/);
});

test('LLM-PROVIDERS #6: незнакомый id не подменяется молча', () => {
  assert.equal(getProvider('nope'), null);
  assert.equal(getProvider(''), null);
  assert.equal(getProvider(null), null);
  assert.equal(getProvider(' opencode ')?.id, 'opencode', 'пробелы вокруг id не мешают');
});
