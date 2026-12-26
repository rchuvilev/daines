import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { handle, createServer } from '../src/app.js';

test('GET / returns the index payload', () => {
  const res = handle('GET', '/');
  assert.equal(res.status, 200);
  assert.equal(res.body.message, 'node-boilerplate');
});

test('GET /health reports ok with a numeric uptime', () => {
  const res = handle('GET', '/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
  assert.equal(typeof res.body.uptime, 'number');
});

test('unknown path returns 404 and echoes the path', () => {
  const res = handle('GET', '/nope');
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'not_found');
  assert.equal(res.body.path, '/nope');
});

test('query strings do not affect routing', () => {
  assert.equal(handle('GET', '/health?verbose=1').status, 200);
});

test('a known path with the wrong method is a 404, not a 200', () => {
  assert.equal(handle('POST', '/health').status, 404);
});

test('server answers a real HTTP request', async (t) => {
  const server = createServer();
  // Port 0 => OS picks a free port, so tests never collide with a dev server.
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/health`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal((await response.json()).status, 'ok');
});
