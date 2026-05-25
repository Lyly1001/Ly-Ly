/**
 * ClickUp Attachment Service
 * - Fetch task + comments
 * - Collect video attachments from both
 * - Download attachment binary using CLICKUP_API_TOKEN (with anonymous fallback for signed URLs)
 *
 * Used by the ClickUp webhook flow to locate the video attachment to evaluate.
 */

import { logger } from '../utils/logger.js';

const CLICKUP_API_BASE = 'https://api.clickup.com/api/v2';

const VIDEO_MIME_ALLOWLIST = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/mov',
]);

// Extensions accepted when mime is missing or unrecognized.
const VIDEO_EXT_ALLOWLIST = new Set([
  'mp4',
  'mov',
  'webm',
  'm4v',
  'quicktime',
]);

const VIDEO_EXT_TO_MIME = {
  mp4:       'video/mp4',
  mov:       'video/quicktime',
  webm:      'video/webm',
  m4v:       'video/mp4',
  quicktime: 'video/quicktime',
};

// =============================================================================
// Public exports
// =============================================================================

export async function getClickUpTask(taskId) {
  const token = process.env.CLICKUP_API_TOKEN;
  const url   = `${CLICKUP_API_BASE}/task/${taskId}`;

  const res = await fetch(url, { headers: { Authorization: token } });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ClickUp get task failed: HTTP ${res.status} — ${errText}`);
  }
  return res.json();
}

export async function getClickUpTaskComments(taskId) {
  const token = process.env.CLICKUP_API_TOKEN;
  const url   = `${CLICKUP_API_BASE}/task/${taskId}/comment`;

  const res = await fetch(url, { headers: { Authorization: token } });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ClickUp get comments failed: HTTP ${res.status} — ${errText}`);
  }
  const data = await res.json();
  return Array.isArray(data.comments) ? data.comments : [];
}

/**
 * Download an attachment binary. ClickUp attachments may live behind:
 *   - api.clickup.com URLs that require the API token
 *   - signed S3/CloudFront URLs that REJECT the Authorization header
 * Try authed first, fall back to anonymous on 401/403.
 *
 * @param {string} url
 * @returns {Promise<Buffer>}
 */
export async function downloadClickUpAttachment(url) {
  const token = process.env.CLICKUP_API_TOKEN;

  logger.info({ url }, 'ClickUp attachment download — attempt 1 (authed)');
  let res = await fetch(url, { headers: { Authorization: token } });

  if (res.status === 401 || res.status === 403) {
    logger.warn({ url, status: res.status }, 'Authed ClickUp attachment download rejected, retrying anonymously');
    res = await fetch(url);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    logger.error({ url, status: res.status, errText }, 'ClickUp attachment download failed');
    throw new Error(`ClickUp attachment download failed: HTTP ${res.status}`);
  }

  const arrayBuf = await res.arrayBuffer();
  const buf      = Buffer.from(arrayBuf);
  logger.info({ url, bytes: buf.length }, 'ClickUp attachment download succeeded');
  return buf;
}

/**
 * True when the mime type belongs to the supported video allowlist or starts with "video/".
 * @param {string|null|undefined} mime
 */
export function isVideoMime(mime) {
  if (!mime || typeof mime !== 'string') return false;
  if (VIDEO_MIME_ALLOWLIST.has(mime)) return true;
  return mime.startsWith('video/');
}

/**
 * True when an attachment is detected as video by EITHER mime or extension.
 * Used to avoid silently dropping attachments where ClickUp omits mimetype.
 *
 * @param {{ mime?: string|null, mimetype?: string|null, extension?: string|null }} att
 */
export function isVideoAttachment(att) {
  if (!att || typeof att !== 'object') return false;
  const mime = String(att.mime || att.mimetype || '').toLowerCase();
  if (mime && (VIDEO_MIME_ALLOWLIST.has(mime) || mime.startsWith('video/'))) return true;
  const ext = String(att.extension || '').toLowerCase().replace(/^\./, '');
  return VIDEO_EXT_ALLOWLIST.has(ext);
}

/**
 * Walk the task + its comments, return all video attachments sorted newest-first.
 * Each entry is normalized to:
 *   { id, name, mime, extension, url, date, source: 'task'|'comment', commentId? }
 *
 * Logs the full attachment inventory before filtering so rejection reasons
 * are visible in production logs.
 *
 * @param {string} taskId
 * @returns {Promise<Array<object>>}
 */
export async function collectVideoAttachments(taskId) {
  const [task, comments] = await Promise.all([
    getClickUpTask(taskId),
    getClickUpTaskComments(taskId).catch((err) => {
      logger.warn({ err: err.message, taskId }, 'ClickUp comments fetch failed, continuing with task attachments only');
      return [];
    }),
  ]);

  const taskAttachments    = Array.isArray(task.attachments) ? task.attachments : [];
  const commentAttachments = [];
  for (const comment of comments) {
    const arr = comment.comment_attachments || comment.attachments || [];
    for (const att of arr) commentAttachments.push({ att, commentId: comment.id });
  }

  logger.info(
    {
      taskId,
      taskAttachmentCount:    taskAttachments.length,
      commentAttachmentCount: commentAttachments.length,
      commentCount:           comments.length,
    },
    'ClickUp raw attachment inventory',
  );

  const collected = [];

  for (const att of taskAttachments) {
    const n = normalizeAttachment(att, 'task');
    if (n) collected.push(n);
  }
  for (const { att, commentId } of commentAttachments) {
    const n = normalizeAttachment(att, 'comment', commentId);
    if (n) collected.push(n);
  }

  // Per-attachment debug line — exposes name/mime/extension/url presence for every candidate.
  for (const a of collected) {
    logger.info(
      {
        taskId,
        attachmentId: a.id,
        name:         a.name,
        mime:         a.mime,
        extension:    a.extension,
        hasUrl:       !!a.url,
        source:       a.source,
        commentId:    a.commentId,
      },
      'ClickUp attachment candidate',
    );
  }

  const videos = [];
  for (const a of collected) {
    if (!a.url) {
      logger.warn({ taskId, attachmentId: a.id, name: a.name }, 'ClickUp attachment skipped — no usable URL');
      continue;
    }
    if (!isVideoAttachment(a)) {
      logger.info(
        { taskId, attachmentId: a.id, name: a.name, mime: a.mime, extension: a.extension },
        'ClickUp attachment skipped — unsupported file type (not a video)',
      );
      continue;
    }
    videos.push(a);
  }

  videos.sort((a, b) => (b.date || 0) - (a.date || 0));

  logger.info(
    { taskId, videoCount: videos.length, videoNames: videos.map((v) => v.name) },
    'ClickUp video attachments selected',
  );

  return videos;
}

// =============================================================================
// Helpers
// =============================================================================

function normalizeAttachment(att, source, commentId) {
  if (!att || typeof att !== 'object') return null;

  const ext  = String(att.extension || '').toLowerCase().replace(/^\./, '');
  const mime = att.mimetype || VIDEO_EXT_TO_MIME[ext] || (ext ? `video/${ext}` : null);

  // Try every URL field ClickUp may return for the attachment binary.
  const url =
    att.url_w_query  ||
    att.url          ||
    att.download_url ||
    att.url_w_host   ||
    att.thumbnail_large  ||
    att.thumbnail_medium ||
    null;

  return {
    id:        att.id,
    name:      att.title || att.name || `attachment_${att.id}`,
    mime,
    extension: ext || null,
    url,
    date:      Number(att.date) || 0,
    source,
    commentId: commentId || null,
  };
}
