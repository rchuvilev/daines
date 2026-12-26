# node-boilerplate

A minimal, **zero-dependency** Node.js starter. ESM modules, the built-in test
runner, a small HTTP server, and CI — nothing to audit, nothing to upgrade.

## Why no dependencies

Modern Node covers what a starter used to need a toolchain for:

| Instead of | Use |
|---|---|
| jest / mocha | `node --test` (built in) |
| nodemon | `node --watch` (built in) |
| dotenv | `node --env-file=.env` (built in, Node ≥ 20.6) |
| supertest | `fetch` against `listen(0)` (built in) |

`npm install` installs nothing. There is no lockfile churn and no transitive
supply chain.

## Requirements

Node **≥ 20.6** (for `--env-file`). Developed and tested on Node 22.

## Quick start

```bash
git clone https://github.com/rchuvilev/node-boilerplate.git
cd node-boilerplate
npm start
```

Then:

```bash
curl localhost:3000/health
# {"status":"ok","uptime":3}
```

## Scripts

| Command | Does |
|---|---|
| `npm start` | Run the server |
| `npm run dev` | Run with auto-restart on file changes |
| `npm test` | Run the test suite |
| `npm run test:watch` | Re-run tests on change |
| `npm run test:coverage` | Tests with a coverage report |

## Configuration

Copy `.env.example` to `.env`, then run with `node --env-file=.env src/index.js`.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to bind |
| `HOST` | `127.0.0.1` | Interface to bind (`0.0.0.0` in containers) |
| `NODE_ENV` | `development` | Environment label |

An unset or empty `PORT` falls back to the default; a non-integer `PORT`
throws at startup rather than silently binding a random port.

## Layout

```
src/
  index.js    entry point — config, listen, graceful shutdown
  app.js      route table + server factory (no side effects on import)
  config.js   environment parsing
test/
  app.test.js     routing + a real HTTP round trip
  config.test.js  env parsing and its edge cases
```

`app.js` exports `createServer()` without starting it, so tests bind port `0`
and let the OS pick a free port — the suite never collides with a running
dev server.

## Adding a route

```js
// src/app.js
export const routes = {
  'GET /version': () => ({ status: 200, body: { version: '0.1.0' } }),
};
```

Routes are plain data, so a test can assert the surface without HTTP.

## License

MIT — see [LICENSE](LICENSE).
