/**
 * Middleware: Verify that incoming requests are genuinely from Slack
 * using HMAC-SHA256 signature validation.
 */

import crypto from 'crypto';
import { logger } from '../utils/logger.js';

export function verifySlackSignature(req, res, next) {
  const signingSecret = process.env.SLACK_SIGNING_SECRET;
  if (!signingSecret) {
    logger.error('SLACK_SIGNING_SECRET is not set');
    return res.status(500).json({ error: 'Server misconfiguration' });
  }

  const slackSignature = req.headers['x-slack-signature'];
  const timestamp = req.headers['x-slack-request-timestamp'];

  if (!slackSignature || !timestamp) {
    logger.warn('Missing Slack signature headers');
    return res.status(400).json({ error: 'Missing signature headers' });
  }

  // Reject requests older than 5 minutes to prevent replay attacks
  const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
  if (parseInt(timestamp, 10) < fiveMinutesAgo) {
    logger.warn({ timestamp }, 'Slack request timestamp too old');
    return res.status(400).json({ error: 'Request timestamp too old' });
  }

  const sigBaseString = `v0:${timestamp}:${req.rawBody}`;
  const expectedSig = `v0=${crypto
    .createHmac('sha256', signingSecret)
    .update(sigBaseString, 'utf8')
    .digest('hex')}`;

  if (!crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(slackSignature))) {
    logger.warn('Invalid Slack signature');
    return res.status(401).json({ error: 'Invalid signature' });
  }

  next();
}
