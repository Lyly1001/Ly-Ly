/**
 * ClickUp Video Reviewer Service
 * Receives ClickUp webhooks, downloads video attachment from the task,
 * scores with Gemini, then posts the wow score + detailed comment back to the same task.
 */

import express from 'express';
import { handleClickUpEvent } from './handlers/clickupWebhookHandler.js';
import { logger } from './utils/logger.js';

const app = express();
const PORT = process.env.PORT || 8080;

// Capture raw body — used for ClickUp HMAC signature verification (CLICKUP_WEBHOOK_SECRET).
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));

// Health check for Cloud Run
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

// ClickUp Webhook endpoint — signature verified inside the handler when CLICKUP_WEBHOOK_SECRET is set
app.post('/clickup/events', handleClickUpEvent);

// Global error handler
app.use((err, req, res, _next) => {
  logger.error({ err, path: req.path }, 'Unhandled error');
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  logger.info(`Server listening on port ${PORT}`);
});
