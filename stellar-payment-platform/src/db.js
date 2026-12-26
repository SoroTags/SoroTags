const crypto = require('crypto');
const { Pool } = require('pg');
const { logger } = require('./logger');
const dotenv = require('dotenv');

dotenv.config();

// Pre-flight check: Prisma and pg both surface an opaque internal error when
// DATABASE_URL is absent. Catch this early and emit a clear, actionable
// message so a developer setting up the project for the first time knows
// exactly what to fix without digging into library internals.
if (!process.env.DATABASE_URL) {
  const message =
    'DATABASE_URL is not set — see README for database setup. ' +
    'Copy .env.example to .env and set DATABASE_URL to a valid PostgreSQL connection string.';
  logger.error(message);
  throw new Error(message);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: parseInt(process.env.DB_POOL_MAX, 10) || 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => {
  logger.error(err, 'Unexpected error on idle PostgreSQL client');
});

(async () => {
  let retries = 5;
  while (retries > 0) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS username_registry (
          username TEXT PRIMARY KEY,
          address TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS webhooks (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          url TEXT NOT NULL,
          secret TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_sent_at TIMESTAMPTZ,
          failing_since TIMESTAMPTZ,
          UNIQUE(username, url),
          FOREIGN KEY (username) REFERENCES username_registry(username) ON DELETE CASCADE
        )
      `);
      await pool.query(`ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS previous_secret TEXT`);
      await pool.query(`ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS previous_secret_expires_at TIMESTAMPTZ`);
      await pool.query(`CREATE INDEX IF NOT EXISTS webhooks_username_idx ON webhooks(username)`).catch(() => {});
      await pool.query(`CREATE INDEX IF NOT EXISTS webhooks_last_sent_at_idx ON webhooks(last_sent_at)`).catch(() => {});
      logger.info(`PostgreSQL pool initialised — max ${pool.options.max} connections`);
      return;
    } catch (err) {
      if (process.env.NODE_ENV === 'test') {
        logger.warn('PostgreSQL schema init skipped in test environment');
        return;
      }
      retries -= 1;
      logger.error(err, `Failed to initialise PostgreSQL schema. Retries left: ${retries}`);
      if (retries === 0) {
        process.exit(1);
      }
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
})();

const poolGet = async (sql, params = []) => {
  const { rows } = await pool.query(sql, params);
  return rows[0] || null;
};

const poolRun = async (sql, params = []) => {
  const result = await pool.query(sql, params);
  return { changes: result.rowCount };
};

const poolAll = async (sql, params = []) => {
  const { rows } = await pool.query(sql, params);
  return rows;
};

const { USER_DATABASE, normalizeNameTag } = require('./utils');

const etagCache = (req, res, next) => {
  const originalJson = res.json.bind(res);

  res.json = (body) => {
    const bodyString = JSON.stringify(body);
    const hash = crypto.createHash('sha256').update(bodyString).digest('hex');
    const etag = `"${hash}"`;

    res.set('ETag', etag);

    const clientEtag = req.get('If-None-Match');
    if (clientEtag && clientEtag === etag) {
      return res.status(304).end();
    }

    return originalJson(body);
  };

  next();
};

module.exports = {
  poolGet,
  poolRun,
  poolAll,
  pool,
  USER_DATABASE,
  normalizeNameTag,
  etagCache,
};
