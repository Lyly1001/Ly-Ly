/**
 * Slack Event Handler
 * Orchestrates: verify → parse → download → Gemini score → ClickUp post
 */

import { deduplicator } from '../utils/deduplicator.js';
import { getSlackFileInfo, downloadSlackFile } from '../services/slackService.js';
import {
  uploadToGemini,
  waitForGeminiFile,
  evaluateVideoWithGemini,
} from '../services/geminiService.js';
import {
  setClickUpCustomField,
  createClickUpComment,
} from '../services/clickupService.js';
import { parseClickUpTaskId } from '../utils/parseTaskId.js';
import { logger } from '../utils/logger.js';

export async function handleSlackEvent(req, res) {
  const body = req.body;

  // Ignore Slack retry requests to avoid duplicate reviews/comments
  if (req.headers['x-slack-retry-num']) {
    logger.info(
      {
        retryNum: req.headers['x-slack-retry-num'],
        retryReason: req.headers['x-slack-retry-reason'],
      },
      'Ignoring Slack retry event',
    );

    return res.status(200).send();
  }

  // Slack URL verification challenge
  if (body.type === 'url_verification') {
    logger.info('Handling Slack URL verification challenge');
    return res.json({ challenge: body.challenge });
  }

  try {
    await processEvent(body);
    return res.status(200).send();
  } catch (err) {
    logger.error({ err }, 'Unhandled error in processEvent');
    return res.status(500).json({ error: 'Internal server error' });
  }
}

async function processEvent(body) {
  const event = body.event;
  if (!event) return;

  const eventId = body.event_id || `${event.channel || 'unknown'}-${event.ts || Date.now()}`;
  const logCtx = {
    eventId,
    eventType: event.type,
    subtype: event.subtype,
    channel: event.channel,
    ts: event.ts,
  };

  // Only process message events. Ignore file_shared / app_mention / others.
  if (event.type !== 'message') {
    logger.info(logCtx, 'Ignoring non-message event');
    return;
  }

  // Ignore bot messages and message changes/deletes to avoid loops/duplicates.
  if (event.bot_id || event.subtype === 'bot_message') {
    logger.info(logCtx, 'Ignoring bot message');
    return;
  }

  if (event.subtype === 'message_changed' || event.subtype === 'message_deleted') {
    logger.info(logCtx, 'Ignoring message update/delete event');
    return;
  }

  // Event-level dedupe.
  if (deduplicator.has(`event:${eventId}`)) {
    logger.info(logCtx, 'Duplicate Slack event ignored');
    return;
  }
  deduplicator.add(`event:${eventId}`);

  // Extract video file.
  const videoFile = extractVideoFile(event);
  if (!videoFile) {
    logger.info(logCtx, 'No video file found in event, skipping');
    return;
  }

  const fileId = videoFile.id;
  logger.info({ ...logCtx, fileId }, 'Video file detected');

  // Parse ClickUp task ID from message text.
  const messageText = event.text || '';
  const taskId = parseClickUpTaskId(messageText);

  if (!taskId) {
    logger.warn({ ...logCtx, fileId, messageText }, 'No ClickUp task ID found in message, skipping');
    return;
  }

  logger.info({ ...logCtx, taskId, fileId }, 'Parsed ClickUp task ID');

  // Strong dedupe: one task + one file = one evaluation/comment.
  const reviewKey = `review:${taskId}:${fileId}`;

  if (deduplicator.has(reviewKey)) {
    logger.info({ ...logCtx, taskId, fileId, reviewKey }, 'Duplicate review ignored');
    return;
  }

  deduplicator.add(reviewKey);

  const sourceMeta = {
    slackChannel: event.channel,
    slackTs: event.ts,
    slackUser: event.user,
    slackFileId: fileId,
    messageText,
  };

  try {
    logger.info({ fileId }, 'Fetching Slack file info');
    const fileInfo = await getSlackFileInfo(fileId);

    const downloadUrl = fileInfo.url_private_download || fileInfo.url_private;
    const fileName = fileInfo.name || `video_${fileId}`;
    const mimeType = fileInfo.mimetype || videoFile.mimetype || 'video/mp4';

    if (!downloadUrl) {
      logger.error({ fileId }, 'No download URL available for file');
      return;
    }

    if (!mimeType.startsWith('video/')) {
      logger.info({ fileId, mimeType }, 'File is not video, skipping');
      return;
    }

    logger.info({ fileId, fileName, mimeType }, 'Downloading video from Slack');
    const videoBuffer = await downloadSlackFile(downloadUrl);
    logger.info({ fileId, bytes: videoBuffer.length }, 'Video downloaded');

    logger.info({ fileName, mimeType }, 'Uploading video to Gemini Files API');
    const geminiFile = await uploadToGemini(videoBuffer, fileName, mimeType);
    logger.info({ geminiFileUri: geminiFile.uri }, 'Video uploaded to Gemini');

    const readyFile = await waitForGeminiFile(geminiFile.name);
    logger.info({ geminiFileUri: readyFile.uri }, 'Gemini file is ready');

    logger.info({ taskId, fileId }, 'Sending video to Gemini for evaluation');
    const evaluation = await evaluateVideoWithGemini(readyFile.uri, mimeType);
    logger.info({ taskId, fileId, evaluation }, 'Gemini evaluation complete');

    logger.info({ taskId, wowScore: evaluation.wow_score }, 'Setting ClickUp Wow Score field');
    await setClickUpCustomField(taskId, evaluation.wow_score);

    logger.info({ taskId }, 'Creating ClickUp comment');
    await createClickUpComment(taskId, evaluation, sourceMeta);

    logger.info({ taskId, fileId, eventId }, 'Pipeline completed successfully');
  } catch (err) {
    logger.error({ err, eventId, taskId, fileId }, 'Pipeline failed');
  }
}

/**
 * Extract the first video file from a Slack message event.
 */
function extractVideoFile(event) {
  const files = event.files || (event.file ? [event.file] : []);
  return files.find((f) => f.mimetype?.startsWith('video/')) || null;
}