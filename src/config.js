/**
 * Configuration resolved from the environment.
 *
 * Node >= 20.6 can load a .env file natively:
 *   node --env-file=.env src/index.js
 * so there is no dotenv dependency here.
 */

/**
 * Read an integer from the environment, falling back to a default.
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
export function intFromEnv(name, fallback, env = process.env) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new TypeError(`${name} must be an integer, got: ${raw}`);
  }
  return parsed;
}

/**
 * Build the application config.
 * @param {NodeJS.ProcessEnv} env
 */
export function loadConfig(env = process.env) {
  return {
    port: intFromEnv('PORT', 3000, env),
    host: env.HOST ?? '127.0.0.1',
    nodeEnv: env.NODE_ENV ?? 'development',
  };
}
