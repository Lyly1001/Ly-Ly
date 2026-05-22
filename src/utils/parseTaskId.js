/**
 * Parse ClickUp task ID from message text.
 * Supports:
 *   - https://app.clickup.com/t/{task_id}
 *   - Task: https://app.clickup.com/t/{task_id}
 *   - Bare task IDs like "abc123" are NOT matched to avoid false positives.
 */

/**
 * @param {string} text - Slack message text
 * @returns {string|null} task ID or null
 */
export function parseClickUpTaskId(text) {
  if (!text) return null;

  // Match ClickUp task URL: https://app.clickup.com/t/{task_id}
  // task_id can be alphanumeric with hyphens, e.g. "86cxxxxxxx" or "abc-123"
  const urlPattern = /https?:\/\/app\.clickup\.com\/t\/([a-zA-Z0-9\-_]+)/;
  const match = text.match(urlPattern);

  if (match) return match[1];

  return null;
}
