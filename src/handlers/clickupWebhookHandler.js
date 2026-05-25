/**
 * ClickUp Webhook Handler
 *
 * Receives ClickUp events (attachment/comment/task changes) and runs the pipeline:
 *   verify (optional) → enumerate task attachments → pick newest video
 *   → download → Gemini upload → wait → evaluate → ClickUp field + comment.
 *
 * Awaits the pipeline before responding 200 so serverless containers don't get
 * recycled mid-flight. Always returns 200 — internal errors are logged + deduped.
 */

import crypto from 'crypto';

import { deduplicator } from '../utils/deduplicator.js';
import { logger } from '../utils/logger.js';
import {
  collectVideoAttachments,
  downloadClickUpAttachment,
} from '../services/clickupAttachmentService.js';
import {
  uploadToGemini,
  waitForGeminiFile,
  evaluateVideoWithGemini,
} from '../services/geminiService.js';
import {
  setClickUpCustomField,
  createClickUpComment,
} from '../services/clickupService.js';

/**
 * Express handler — verify signature (if configured), AWAIT pipeline, then respond 200.
 *
 * We intentionally do NOT fire-and-forget: on serverless platforms (Cloud Run,
 * Lambda, etc.) the container can be recycled the moment res.send() fires,
 * killing any in-flight async work. Awaiting keeps the request open until the
 * pipeline finishes.
 *
 * Always responds 200 — errors are logged internally and dedupe handles retries.
 */
export async function handleClickUpEvent(req, res) {
  // Optional HMAC verification. Skipped when CLICKUP_WEBHOOK_SECRET is not set
  // (so local testing works out of the box).
  const secret = process.env.CLICKUP_WEBHOOK_SECRET;
  if (secret) {
    const signature = req.headers['x-signature'];
    const expected  = crypto
      .createHmac('sha256', secret)
      .update(req.rawBody || Buffer.alloc(0))
      .digest('hex');

    if (!signature || signature !== expected) {
      logger.warn({ signature }, 'ClickUp webhook signature mismatch — rejecting');
      return res.status(401).send();
    }
  }

  try {
    await processClickUpEvent(req.body);
  } catch (err) {
    logger.error({ err }, 'ClickUp webhook processing crashed');
  }

  // Always 200 so ClickUp does not retry — internal errors are logged + deduped.
  return res.status(200).send();
}

// =============================================================================
// Pipeline
// =============================================================================

async function processClickUpEvent(body) {
  if (!body || typeof body !== 'object') {
    logger.warn('ClickUp webhook body missing or not an object — ignoring');
    return;
  }

  // Log full payload shape early so misformatted bodies are diagnosable.
  logger.info(
    {
      event:        body.event,
      bodyKeys:     Object.keys(body),
      hasHistory:   Array.isArray(body.history_items),
      historyCount: Array.isArray(body.history_items) ? body.history_items.length : 0,
    },
    'ClickUp webhook received — payload shape',
  );

  const taskId         = extractTaskId(body);
  const webhookEventId = pickWebhookEventId(body);

  const logCtx = { event: body.event, taskId, webhookEventId };

  if (!taskId) {
    logger.error(
      { event: body.event, bodyKeys: Object.keys(body) },
      'ClickUp webhook missing taskId — cannot process (checked task_id, taskId, task.id, history_items[].parent_id)',
    );
    return;
  }

  // Event-level dedupe — ClickUp may retry a webhook delivery.
  const eventKey = `clickup-event:${webhookEventId}`;
  if (deduplicator.has(eventKey)) {
    logger.info(logCtx, 'Duplicate ClickUp webhook event ignored');
    return;
  }
  deduplicator.add(eventKey);

  logger.info(logCtx, 'Processing ClickUp webhook event');

  let videos;
  try {
    videos = await collectVideosWithRetry(taskId);
  } catch (err) {
    logger.error({ err, taskId }, 'Failed to enumerate ClickUp attachments');
    return;
  }

  if (videos.length === 0) {
    logger.warn({ ...logCtx }, 'No video attachment found for task');
    return;
  }

  const newest = videos[0];
  logger.info(
    {
      ...logCtx,
      attachmentId: newest.id,
      fileName:     newest.name,
      mime:         newest.mime,
      extension:    newest.extension,
      source:       newest.source,
      hasUrl:       !!newest.url,
    },
    'Selected newest video attachment',
  );

  // Strong dedupe per task + attachment so re-fired webhooks don't spam comments.
  const reviewKey = `review:clickup:${taskId}:${newest.id}`;
  if (deduplicator.has(reviewKey)) {
    logger.info({ ...logCtx, reviewKey }, 'Duplicate ClickUp review ignored');
    return;
  }
  deduplicator.add(reviewKey);

  const sourceMeta = {
    clickupTaskId:       taskId,
    clickupAttachmentId: newest.id,
    clickupFileName:     newest.name,
    source:              'clickup',
  };

  try {
    logger.info({ taskId, attachmentId: newest.id }, 'Downloading ClickUp attachment');
    const videoBuffer = await downloadClickUpAttachment(newest.url);
    logger.info({ taskId, attachmentId: newest.id, bytes: videoBuffer.length }, 'Attachment downloaded');

    const mimeType = newest.mime || 'video/mp4';
    const fileName = newest.name;

    logger.info({ fileName, mimeType }, 'Uploading video to Gemini Files API');
    const geminiFile = await uploadToGemini(videoBuffer, fileName, mimeType);
    logger.info({ geminiFileUri: geminiFile.uri }, 'Video uploaded to Gemini');

    const readyFile = await waitForGeminiFile(geminiFile.name);
    logger.info({ geminiFileUri: readyFile.uri }, 'Gemini file is ready');

    logger.info({ taskId }, 'Sending video to Gemini for evaluation');
    const evaluation = await evaluateVideoWithGemini(readyFile.uri, mimeType);
    logger.info({ taskId, evaluation }, 'Gemini evaluation complete');

    logger.info({ taskId, wowScore: evaluation.wow_score }, 'Setting ClickUp Wow Score field');
    await setClickUpCustomField(taskId, evaluation.wow_score);

    logger.info({ taskId }, 'Creating ClickUp comment');
    await createClickUpComment(taskId, evaluation, sourceMeta);

    logger.info(
      { taskId, attachmentId: newest.id, wowScore: evaluation.wow_score, decision: evaluation.decision },
      'ClickUp pipeline completed successfully — wow score + comment posted',
    );
  } catch (err) {
    logger.error({ err, taskId, attachmentId: newest.id }, 'ClickUp pipeline failed');
  }
}

/**
 * ClickUp webhooks sometimes fire before the attachment is queryable on the task.
 * Retry the enumeration a few times to ride out the eventual-consistency window.
 */
async function collectVideosWithRetry(taskId, attempts = 3, delayMs = 2000) {
  let last = [];
  for (let i = 0; i < attempts; i++) {
    last = await collectVideoAttachments(taskId);
    if (last.length > 0) return last;
    if (i < attempts - 1) {
      logger.info(
        { taskId, attempt: i + 1, attempts, delayMs },
        'No video attachments yet — waiting and retrying (ClickUp eventual consistency)',
      );
      await sleep(delayMs);
    }
  }
  return last;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// =============================================================================
// Helpers
// =============================================================================

function pickWebhookEventId(body) {
  // Prefer explicit IDs from ClickUp; fall back to history item or timestamp.
  if (body.webhook_id && body.id) return `${body.webhook_id}:${body.id}`;
  if (body.webhook_id && body.history_items?.[0]?.id) return `${body.webhook_id}:${body.history_items[0].id}`;
  if (body.history_items?.[0]?.id) return `hist:${body.history_items[0].id}`;
  return `clickup:${body.task_id || 'no-task'}:${Date.now()}`;
}

/**
 * ClickUp webhook payloads vary in where the task ID lives.
 * Try every known location before giving up.
 */
function extractTaskId(body) {
  if (body.task_id)     return body.task_id;
  if (body.taskId)      return body.taskId;
  if (body.task?.id)    return body.task.id;
  const hist = Array.isArray(body.history_items) ? body.history_items : [];
  for (const item of hist) {
    if (item?.parent_id) return item.parent_id;
    if (item?.parent)    return item.parent;
  }
  return null;
}
