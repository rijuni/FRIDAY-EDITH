import { app } from './app.js';
import { config } from './config/index.js';
import { prisma } from './repositories/prisma.js';
import { logger } from './utils/logger.js';
import { attachVoiceWebSocketServer } from './modules/voice/voiceSessionManager.js';

const server = app.listen(config.PORT, config.HOST, () => {
  logger.info(`🚀 F.R.I.D.A.Y. + E.D.I.T.H. API Server running on http://${config.HOST}:${config.PORT}`);
  logger.info(`Environment: ${config.NODE_ENV}`);
});

const voiceWs = attachVoiceWebSocketServer(server);

// Large, streamed knowledge-base uploads can take longer than Node's 5 minute default.
server.requestTimeout = 2 * 60 * 60 * 1000;

// Graceful shutdown handling
async function shutdown(signal) {
  logger.info(`${signal} signal received: closing HTTP server...`);
  try {
    await voiceWs.close();
  } catch {
    // Ignore WS close failure during forced teardown
  }
  server.close(async () => {
    try {
      await prisma.$disconnect();
    } catch (err) {
      logger.error({ err: err?.message }, 'Error disconnecting Prisma client during shutdown');
    }
    logger.info('HTTP server and database connections closed cleanly.');
    process.exit(0);
  });

  // Force shutdown after 10s timeout
  setTimeout(() => {
    logger.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

