import { createServer } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const server = createServer();

server.listen(config.port, config.host, () => {
  console.log(
    `[${config.nodeEnv}] listening on http://${config.host}:${config.port}`,
  );
});

/** Shut down cleanly so containers and `--watch` restarts don't leak the port. */
function shutdown(signal) {
  console.log(`\n${signal} received, closing server...`);
  server.close(() => process.exit(0));
  // Don't hang forever on keep-alive connections.
  setTimeout(() => process.exit(1), 5000).unref();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(signal));
}
