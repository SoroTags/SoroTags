'use strict';

/**
 * The logger writes straight to file descriptor 1 and picks its format when it
 * is loaded, so these tests run it in a child process and read real stdout.
 */

const path = require('path');
const { execFileSync } = require('child_process');
const { version } = require('../package.json');

const ROOT = path.join(__dirname, '..');

const runScript = (script, env = {}) => {
  const childEnv = { ...process.env, NODE_ENV: 'production', ...env };
  if (!env.LOG_LEVEL) delete childEnv.LOG_LEVEL;

  return execFileSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: childEnv,
    encoding: 'utf8',
  });
};

const parseLines = (output) =>
  output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

describe('logger in production', () => {
  it('writes newline-delimited JSON with the standard fields on every line', () => {
    const records = parseLines(
      runScript(`
        const { logger } = require('./src/logger');
        logger.info('plain message');
        logger.warn({ userId: 7 }, 'with fields');
        logger.info({ userId: 8 });
      `),
    );

    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(new Date(record.timestamp).toISOString()).toBe(record.timestamp);
      expect(record.service).toBe('stellar-payment-platform');
      expect(record.version).toBe(version);
      expect(typeof record.message).toBe('string');
    }
    expect(records[0]).toMatchObject({ level: 'info', message: 'plain message' });
    expect(records[1]).toMatchObject({ level: 'warn', message: 'with fields', userId: 7 });
  });

  it.each(['info', 'debug'])('puts errors under "error" for every call style at level %s', (level) => {
    const records = parseLines(
      runScript(
        `
          const { logger } = require('./src/logger');
          const err = new Error('boom');
          logger.error(err);
          logger.error(err, 'failed');
          logger.error({ err }, 'failed');
          logger.error('failed', err);
        `,
        { LOG_LEVEL: level },
      ),
    );

    expect(records.map((record) => record.message)).toEqual(['boom', 'failed', 'failed', 'failed']);
    for (const record of records) {
      expect(record.error).toMatchObject({ type: 'Error', message: 'boom' });
      expect(record.error.stack).toContain('Error: boom');
    }
  });

  it('tags request logs with a traceId matching X-Request-ID', () => {
    const records = parseLines(
      runScript(`
        const http = require('http');
        const express = require('express');
        const { correlationId } = require('./middleware/correlation');
        const { logger } = require('./src/logger');

        const app = express();
        app.use(correlationId);
        app.get('/ping', async (req, res) => {
          await new Promise((resolve) => setImmediate(resolve));
          logger.info('inside handler');
          res.send('pong');
        });

        const server = app.listen(0, '127.0.0.1', () => {
          http.get(
            {
              port: server.address().port,
              host: '127.0.0.1',
              path: '/ping',
              agent: false,
              headers: { 'X-Request-ID': 'req-123' },
            },
            (res) => {
              res.resume();
              res.on('end', () => server.close());
            },
          );
        });
      `),
    );

    expect(records.map((record) => record.message)).toEqual(['inside handler', 'GET /ping 200']);
    for (const record of records) {
      expect(record.traceId).toBe('req-123');
    }
    expect(records[1]).toMatchObject({ method: 'GET', url: '/ping', statusCode: 200 });
  });
});
