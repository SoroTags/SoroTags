const { parentPort } = require('node:worker_threads');
const { prisma } = require('../prismaClient');
const { runCleanup } = require('./cleanup-cron');

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await prisma.$disconnect().catch(() => {});
  parentPort?.close();
  process.exit(0);
}

process.once('SIGTERM', () => {
  void shutdown();
});

if (parentPort) {
  parentPort.on('message', (message) => {
    if (message === 'shutdown') {
      void shutdown();
    }
  });
}

runCleanup(prisma)
  .then((result) => {
    parentPort?.postMessage({ type: 'cleanup:complete', ...result });
  })
  .catch((error) => {
    parentPort?.postMessage({
      type: 'cleanup:error',
      error: error instanceof Error ? error.message : String(error),
    });
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
  });
