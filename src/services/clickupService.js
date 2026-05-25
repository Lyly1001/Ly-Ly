/**
 * ClickUp Service
 * - Set the AI Wow Score custom field on a task
 * - Create a formatted Vietnamese evaluation comment with per-factor detail
 */

import { logger } from '../utils/logger.js';
import { FACTOR_ORDER } from './geminiService.js';

const CLICKUP_API_BASE = 'https://api.clickup.com/api/v2';

// Display labels for each factor (shown in comment headings)
const FACTOR_LABELS = {
  feel_game:       'Feel Game',
  asmr_satisfying: 'ASMR / Satisfying',
  coregame:        'Coregame',
  theme:           'Theme',
  headline:        'Headline',
  mechanic:        'Mechanic',
  hook:            'Hook',
  voice_over:      'Voice Over',
};

// =============================================================================
// Public exports
// =============================================================================

/**
 * Set the AI Wow Score custom field on a ClickUp task.
 *
 * @param {string} taskId
 * @param {number} wowScore
 */
export async function setClickUpCustomField(taskId, wowScore) {
  const token   = process.env.CLICKUP_API_TOKEN;
  const fieldId = process.env.CLICKUP_AI_WOW_SCORE_FIELD_ID;

  if (!fieldId) throw new Error('CLICKUP_AI_WOW_SCORE_FIELD_ID is not set');

  const url = `${CLICKUP_API_BASE}/task/${taskId}/field/${fieldId}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: wowScore }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ClickUp set custom field failed: HTTP ${res.status} — ${errText}`);
  }

  logger.info({ taskId, fieldId, wowScore }, 'ClickUp custom field updated');
}

/**
 * Create an evaluation comment on a ClickUp task.
 *
 * @param {string} taskId
 * @param {import('./geminiService.js').EvaluationResult} evaluation
 * @param {{ clickupTaskId?: string, clickupAttachmentId?: string, clickupFileName?: string, source?: 'clickup' }} sourceMeta
 */
export async function createClickUpComment(taskId, evaluation, sourceMeta) {
  const token       = process.env.CLICKUP_API_TOKEN;
  const commentText = formatComment(evaluation, sourceMeta);

  const url = `${CLICKUP_API_BASE}/task/${taskId}/comment`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ comment_text: commentText, notify_all: false }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ClickUp create comment failed: HTTP ${res.status} — ${errText}`);
  }

  logger.info({ taskId }, 'ClickUp comment created');
}

// =============================================================================
// Formatting
// =============================================================================

/**
 * Build the full Vietnamese ClickUp comment from an evaluation result.
 *
 * Structure:
 *   🤖 header
 *   Score / Decision / Confidence / Version
 *   Core Gameplay
 *   Primary / Secondary Feel
 *   Tổng quan điểm mạnh & điểm yếu
 *   Ưu tiên sửa lớn nhất
 *   ── per-factor sections (only present=true factors) ──
 *   Source
 *
 * @param {import('./geminiService.js').EvaluationResult} evaluation
 * @param {{ clickupTaskId?: string, clickupAttachmentId?: string, clickupFileName?: string, source?: 'clickup' }} sourceMeta
 * @returns {string}
 */
function formatComment(evaluation, sourceMeta) {
  const {
    wow_score,
    decision,
    core_gameplay,
    must_have_score,
    common_score,
    factor_scores,
    primary_feel,
    secondary_feel,
    summary_strengths,
    summary_weaknesses,
    top_priority_fix,
    confidence,
  } = evaluation;

  const { clickupTaskId, clickupAttachmentId, clickupFileName } = sourceMeta || {};

  // Detect version tag in the attachment file name (e.g. "video_v2.mp4", "Game_ver3.mov")
  const versionMatch = clickupFileName?.match(/\b(?:v|ver(?:sion)?\s*)(\d+(?:\.\d+)?)\b/i);
  const version      = versionMatch ? `v${versionMatch[1]}` : null;

  // Decision badge
  const decisionBadge = {
    Pass:   '✅ Pass',
    Revise: '🔄 Revise',
    Reject: '❌ Reject',
  }[decision] ?? `❓ ${decision}`;

  const L = []; // lines accumulator

  // ── Header ─────────────────────────────────────────────────────────────────
  L.push('🤖 AI Video Review');
  L.push('');

  // ── Score block ────────────────────────────────────────────────────────────
  L.push(`AI Wow Score: ${wow_score}/100`);
  L.push(`Decision: ${decisionBadge}`);
  L.push(`Confidence: ${Math.round(confidence * 100)}%`);
  if (version) L.push(`Version: ${version}`);
  L.push('');

  // ── Core Gameplay ──────────────────────────────────────────────────────────
  L.push('Core Gameplay:');
  L.push(`- Loop: ${core_gameplay.loop}`);
  L.push(`- Unique Point: ${core_gameplay.unique_point}`);
  L.push('');

  // ── Feel ───────────────────────────────────────────────────────────────────
  L.push(`Primary Feel: ${primary_feel}`);
  L.push(`Secondary Feel: ${secondary_feel}`);
  L.push('');

  // ── Summary strengths ─────────────────────────────────────────────────────
  L.push('Tổng quan điểm mạnh:');
  renderBulletList(L, summary_strengths);
  L.push('');

  // ── Summary weaknesses ────────────────────────────────────────────────────
  L.push('Tổng quan điểm yếu:');
  renderBulletList(L, summary_weaknesses);
  L.push('');

  // ── Top priority fix ──────────────────────────────────────────────────────
  L.push('Ưu tiên sửa lớn nhất:');
  L.push(top_priority_fix);
  L.push('');

  // ── Must-have & Common (compact, below summary) ───────────────────────────
  L.push(`Must-have Score: ${must_have_score}/100`);
  L.push(`Common Score: ${common_score}/100`);
  L.push('');
  L.push('---');
  L.push('');

  // ── Per-factor sections (only present=true, in canonical order) ────────────
  for (const key of FACTOR_ORDER) {
    const factor = factor_scores?.[key];
    if (!factor?.present) continue; // skip absent factors entirely

    const label = FACTOR_LABELS[key] ?? key;
    L.push(`## ${label} — ${factor.score}/100`);
    L.push('');

    L.push('Bằng chứng:');
    renderBulletList(L, factor.evidence);
    L.push('');

    L.push('Điểm mạnh:');
    renderBulletList(L, factor.strengths);
    L.push('');

    L.push('Điểm yếu:');
    renderBulletList(L, factor.weaknesses);
    L.push('');

    L.push('Gợi ý tối ưu:');
    renderBulletList(L, factor.suggested_edits);
    L.push('');
  }

  // ── Source ─────────────────────────────────────────────────────────────────
  L.push('---');
  L.push('Nguồn:');
  if (clickupTaskId)       L.push(`- ClickUp task: ${clickupTaskId}`);
  if (clickupFileName)     L.push(`- File: ${clickupFileName}`);
  if (clickupAttachmentId) L.push(`- Attachment ID: ${clickupAttachmentId}`);
  L.push('');
  L.push('_Đánh giá tự động bởi Gemini AI — kết quả mang tính tham khảo._');

  return L.join('\n');
}

/**
 * Render an array as bullet points into the lines accumulator.
 * If the array is empty, writes a placeholder line instead.
 *
 * @param {string[]} lines - accumulator to push into
 * @param {string[]} items
 */
function renderBulletList(lines, items) {
  if (!Array.isArray(items) || items.length === 0) {
    lines.push('• Không có ghi nhận nổi bật.');
    return;
  }
  for (const item of items) {
    lines.push(`• ${item}`);
  }
}
