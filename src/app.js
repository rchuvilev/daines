import http from 'node:http';

/**
 * Route table: method + path -> handler returning { status, body }.
 * Kept as plain data so tests can assert the surface without HTTP.
 */
export const routes = {
  'GET /': () => ({
    status: 200,
    body: { message: 'node-boilerplate', docs: '/health' },
  }),
  'GET /health': () => ({
    status: 200,
    body: { status: 'ok', uptime: Math.round(process.uptime()) },
  }),
};

/**
 * Resolve a request to a response payload.
 * @param {string} method
 * @param {string} url
 */
export function handle(method, url) {
  const path = new URL(url, 'http://localhost').pathname;
  const route = routes[`${method} ${path}`];
  if (!route) {
    return { status: 404, body: { error: 'not_found', path } };
  }
  return route();
}

/**
 * Create an HTTP server wired to the router.
 * Not started — the caller decides when and where to listen.
 */
export function createServer() {
  return http.createServer((req, res) => {
    const { status, body } = handle(req.method, req.url);
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  });
}
