/**
 * Slack Video Reviewer Service
 * Receives Slack Events, downloads video, scores with Gemini, posts result to ClickUp.
 */

import express from 'express';
import { handleSlackEvent } from './handlers/slackHandler.js';
import { verifySlackSignature } from './middleware/slackVerify.js';
import { logger } from './utils/logger.js';

const app = express();
const PORT = process.env.PORT || 8080;

// Parse raw body first (needed for Slack signature verification)
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));

// Health check for Cloud Run
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

// Slack Events API endpoint
app.post('/slack/events', verifySlackSignature, handleSlackEvent);

// Global error handler
app.use((err, req, res, _next) => {
  logger.error({ err, path: req.path }, 'Unhandled error');
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  logger.info(`Server listening on port ${PORT}`);
});
