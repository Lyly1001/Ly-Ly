/**
 * Slack Service
 * - Fetch file metadata via files.info API
 * - Download file using bot token authentication
 */

import { logger } from '../utils/logger.js';

const SLACK_API_BASE = 'https://slack.com/api';

/**
 * Get full file metadata from Slack files.info API.
 * @param {string} fileId
 * @returns {Promise<object>} Slack file object
 */
export async function getSlackFileInfo(fileId) {
  const token = process.env.SLACK_BOT_TOKEN;
  const url = `${SLACK_API_BASE}/files.info?file=${fileId}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    throw new Error(`Slack files.info HTTP error: ${res.status}`);
  }

  const data = await res.json();
  if (!data.ok) {
    logger.error({ slackError: data.error, fileId }, 'Slack files.info returned error');
    throw new Error(`Slack files.info error: ${data.error}`);
  }

  return data.file;
}

/**
 * Download a private Slack file using the bot token.
 * @param {string} url - url_private_download or url_private
 * @returns {Promise<Buffer>}
 */
export async function downloadSlackFile(url) {
  const token = process.env.SLACK_BOT_TOKEN;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'follow',
  });

  if (!res.ok) {
    throw new Error(`Failed to download Slack file: HTTP ${res.status} from ${url}`);
  }

  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}
