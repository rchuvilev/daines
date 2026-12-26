import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, intFromEnv } from '../src/config.js';

test('defaults apply when the environment is empty', () => {
  const config = loadConfig({});
  assert.equal(config.port, 3000);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.nodeEnv, 'development');
});

test('environment overrides the defaults', () => {
  const config = loadConfig({ PORT: '8080', HOST: '0.0.0.0', NODE_ENV: 'production' });
  assert.equal(config.port, 8080);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.nodeEnv, 'production');
});

test('an empty string falls back instead of becoming 0', () => {
  // `Number('')` is 0, which would silently bind port 0 (a random port).
  assert.equal(intFromEnv('PORT', 3000, { PORT: '' }), 3000);
});

test('a non-integer port fails loudly rather than defaulting', () => {
  assert.throws(() => intFromEnv('PORT', 3000, { PORT: 'abc' }), TypeError);
  assert.throws(() => intFromEnv('PORT', 3000, { PORT: '1.5' }), TypeError);
});
