/**
 * Structured JSON logger using pino.
 * Outputs JSON on production (Cloud Run → Cloud Logging),
 * pretty-prints in development.
 */

import pino from 'pino';

const isDev = process.env.NODE_ENV !== 'production';

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  ...(isDev
    ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
    : {
        // Cloud Logging severity mapping
        messageKey: 'message',
        formatters: {
          level(label) {
            const severityMap = {
              trace: 'DEBUG',
              debug: 'DEBUG',
              info: 'INFO',
              warn: 'WARNING',
              error: 'ERROR',
              fatal: 'CRITICAL',
            };
            return { severity: severityMap[label] || 'DEFAULT' };
          },
        },
      }),
});
