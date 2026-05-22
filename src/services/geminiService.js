/**
 * Gemini Service
 * - Upload video to Gemini Files API
 * - Poll until file is ACTIVE
 * - Call Gemini model with rubric prompt
 * - Parse and return structured evaluation with per-factor detail
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';

// Resolve project root so knowledge/ is found regardless of cwd
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const DEFAULT_MODEL   = 'gemini-2.5-pro';

const POLL_INTERVAL_MS  = 5000;
const POLL_MAX_ATTEMPTS = 60; // up to 5 minutes

/** Maximum characters from all knowledge files combined. */
const KNOWLEDGE_BUDGET = 35_000;

/**
 * Ordered list of knowledge files.
 * Priority = order: higher entries survive budget cuts first.
 */
const KNOWLEDGE_FILES = [
  { section: 'OFFICIAL SCORING RULES',      file: 'knowledge/officialScoringRules.md' },
  { section: 'WOW CONCEPT KNOWLEDGE',       file: 'knowledge/wowConcept.md'           },
  { section: 'GAME FEEL KNOWLEDGE',         file: 'knowledge/gameFeel.md'             },
  { section: 'SATISFYING / ASMR KNOWLEDGE', file: 'knowledge/satisfyingAsmr.md'       },
  { section: 'THEME KNOWLEDGE',             file: 'knowledge/theme.md'                },
  { section: 'HEADLINE KNOWLEDGE',          file: 'knowledge/headline.md'             },
  { section: 'HOOK KNOWLEDGE',              file: 'knowledge/hook.md'                 },
  { section: 'MECHANIC KNOWLEDGE',          file: 'knowledge/mechanic.md'             },
  { section: 'VOICE OVER KNOWLEDGE',        file: 'knowledge/voiceOver.md'            },
  { section: 'OPTIMIZATION RULES',          file: 'knowledge/optimizationRules.md'    },
];

/**
 * Canonical render order for the 8 factors.
 * Used in validation and ClickUp comment ordering.
 */
export const FACTOR_ORDER = [
  'feel_game',
  'asmr_satisfying',
  'coregame',
  'theme',
  'headline',
  'mechanic',
  'hook',
  'voice_over',
];

/**
 * Factors that must always be present=true regardless of video content.
 * Gemini must always score these — they are never optional.
 */
const REQUIRED_FACTORS = ['feel_game', 'asmr_satisfying', 'coregame'];

// =============================================================================
// Public exports
// =============================================================================

/**
 * Upload a video buffer to the Gemini Files API via multipart upload.
 *
 * @param {Buffer} videoBuffer
 * @param {string} displayName
 * @param {string} mimeType   - e.g. "video/mp4"
 * @returns {Promise<{name: string, uri: string, state: string}>}
 */
export async function uploadToGemini(videoBuffer, displayName, mimeType) {
  const apiKey    = process.env.GEMINI_API_KEY;
  const uploadUrl = `${GEMINI_API_BASE}/upload/v1beta/files?uploadType=multipart&key=${apiKey}`;

  const boundary     = `----GeminiBoundary${Date.now()}`;
  const metadataPart = JSON.stringify({ file: { display_name: displayName } });

  const metaBytes       = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n`);
  const mediaHeader     = Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`);
  const closingBoundary = Buffer.from(`\r\n--${boundary}--`);
  const body            = Buffer.concat([metaBytes, mediaHeader, videoBuffer, closingBoundary]);

  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`,
      'Content-Length': body.length,
    },
    body,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini upload failed: HTTP ${res.status} — ${errText}`);
  }

  const data = await res.json();
  return data.file;
}

/**
 * Poll Gemini Files API until the file reaches ACTIVE state.
 *
 * @param {string} fileName - e.g. "files/abc123"
 * @returns {Promise<object>}
 */
export async function waitForGeminiFile(fileName) {
  const apiKey = process.env.GEMINI_API_KEY;

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    const res = await fetch(`${GEMINI_API_BASE}/v1beta/${fileName}?key=${apiKey}`);

    if (!res.ok) {
      throw new Error(`Gemini file status check failed: HTTP ${res.status}`);
    }

    const file = await res.json();
    logger.debug({ fileName, state: file.state, attempt }, 'Gemini file state check');

    if (file.state === 'ACTIVE') return file;
    if (file.state === 'FAILED') throw new Error(`Gemini file processing failed: ${fileName}`);

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(`Gemini file ${fileName} did not become ACTIVE within timeout`);
}

/**
 * Evaluate a video using Gemini and return a structured per-factor result.
 *
 * @param {string} fileUri  - Gemini file URI from waitForGeminiFile
 * @param {string} mimeType
 * @returns {Promise<EvaluationResult>}
 *
 * @typedef {object} FactorDetail
 * @property {boolean}  present
 * @property {number}   score           0-100; must be 0 when present=false
 * @property {string[]} evidence        concrete observations; required when present=true, [] when present=false
 * @property {string[]} strengths
 * @property {string[]} weaknesses
 * @property {string[]} suggested_edits
 *
 * @typedef {object} EvaluationResult
 * @property {number}   wow_score
 * @property {"Pass"|"Revise"|"Reject"} decision
 * @property {{loop: string, unique_point: string}} core_gameplay
 * @property {number}   must_have_score
 * @property {number}   common_score
 * @property {Record<string, FactorDetail>} factor_scores
 * @property {string}   primary_feel
 * @property {string}   secondary_feel
 * @property {string[]} summary_strengths
 * @property {string[]} summary_weaknesses
 * @property {string}   top_priority_fix
 * @property {number}   confidence
 */
export async function evaluateVideoWithGemini(fileUri, mimeType) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model  = process.env.GEMINI_MODEL || DEFAULT_MODEL;

  const { prompt, knowledgeChars, loadedFiles } = await buildEvaluationPrompt();
  logger.info(
    {
      loadedFiles,
      knowledgeChars,
      promptChars: prompt.length,
      hasExtra: !!process.env.EVALUATOR_PROMPT?.trim(),
    },
    'Evaluation prompt built',
  );

  const requestBody = {
    contents: [
      {
        parts: [
          { file_data: { mime_type: mimeType, file_uri: fileUri } },
          { text: prompt },
        ],
      },
    ],
    generationConfig: {
      response_mime_type: 'application/json',
      temperature: 0.2,
      maxOutputTokens: 8192,
    },
  };

  const url = `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini generateContent failed: HTTP ${res.status} — ${errText}`);
  }

  const data    = await res.json();
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!rawText) {
    logger.error({ geminiResponse: data }, 'Empty Gemini response');
    throw new Error('Gemini returned empty response');
  }

  return parseEvaluation(rawText);
}

// =============================================================================
// Knowledge loading
// =============================================================================

/**
 * Load knowledge files in priority order, respecting the character budget.
 * Missing or empty files → warn and skip (never crash).
 * A file that alone exceeds the remaining budget → drop entirely (no partial truncation).
 */
async function loadKnowledgeFiles() {
  const loaded    = [];
  let   remaining = KNOWLEDGE_BUDGET;

  for (const { section, file } of KNOWLEDGE_FILES) {
    if (remaining <= 0) break;

    const absPath = path.join(PROJECT_ROOT, file);
    let raw;

    try {
      raw = fs.readFileSync(absPath, 'utf8').trim();
    } catch (err) {
      const reason = err.code === 'ENOENT' ? 'not found' : err.message;
      logger.warn({ file, reason }, 'Knowledge file skipped');
      continue;
    }

    if (!raw) {
      logger.warn({ file }, 'Knowledge file is empty — skipping');
      continue;
    }

    if (raw.length > remaining) {
      logger.warn({ file, fileChars: raw.length, remaining }, 'Knowledge file exceeds budget — dropping');
      continue; // shorter lower-priority file might still fit
    }

    loaded.push({ section, content: raw });
    remaining -= raw.length;
  }

  const totalChars  = KNOWLEDGE_BUDGET - remaining;
  const loadedFiles = loaded.map((k) => k.section);
  return { loaded, totalChars, loadedFiles };
}

// =============================================================================
// Prompt building
// =============================================================================

/**
 * Build the final prompt in three immutable layers:
 *   1. Base   — JSON schema, present/absent rules, scoring thresholds
 *   2. Knowledge files — capped at KNOWLEDGE_BUDGET chars
 *   3. EVALUATOR_PROMPT — env var, append only, never replaces base
 *
 * @returns {Promise<{prompt: string, knowledgeChars: number, loadedFiles: string[]}>}
 */
async function buildEvaluationPrompt() {
  // ── Layer 1: Base prompt (never modified) ─────────────────────────────────
  const base = `Bạn là chuyên gia creative director video quảng cáo game mobile. Đánh giá video được cung cấp và trả về DUY NHẤT một JSON object hợp lệ — không markdown, không giải thích, không text thừa.

QUAN TRỌNG: Toàn bộ giá trị string trong JSON phải viết bằng tiếng Việt tự nhiên. JSON keys giữ nguyên tiếng Anh.

════════════════════════════════════════
JSON SCHEMA BẮT BUỘC
════════════════════════════════════════

{
  "wow_score": <số nguyên 0-100>,
  "decision": "<Pass|Revise|Reject>",
  "core_gameplay": {
    "loop": "<mô tả vòng lặp gameplay cốt lõi>",
    "unique_point": "<điểm độc đáo của gameplay>"
  },
  "must_have_score": <số nguyên 0-100>,
  "common_score": <số nguyên 0-100>,
  "factor_scores": {
    "feel_game":       <FactorDetail>,
    "asmr_satisfying": <FactorDetail>,
    "theme":           <FactorDetail>,
    "headline":        <FactorDetail>,
    "mechanic":        <FactorDetail>,
    "coregame":        <FactorDetail>,
    "hook":            <FactorDetail>,
    "voice_over":      <FactorDetail>
  },
  "primary_feel": "<cảm nhận cảm xúc/giác quan chủ đạo>",
  "secondary_feel": "<cảm nhận cảm xúc/giác quan thứ hai>",
  "summary_strengths": ["<điểm mạnh tổng thể 1>", ...],
  "summary_weaknesses": ["<điểm yếu tổng thể 1>", ...],
  "top_priority_fix": "<ưu tiên sửa lớn nhất — 1 câu cụ thể>",
  "confidence": <số thực 0.0-1.0>
}

FactorDetail = {
  "present": <true|false>,
  "score": <số nguyên 0-100>,
  "evidence": ["<bằng chứng cụ thể quan sát được trong video>", ...],
  "strengths": ["<điểm mạnh>", ...],
  "weaknesses": ["<điểm yếu>", ...],
  "suggested_edits": ["<gợi ý cụ thể>", ...]
}

════════════════════════════════════════
QUY TẮC PRESENT / ABSENT
════════════════════════════════════════

REQUIRED — luôn present = true, bắt buộc chấm điểm và BẮT BUỘC có evidence:
  - feel_game
  - asmr_satisfying
  - coregame

OPTIONAL — chỉ present = true khi thật sự xuất hiện rõ ràng, và khi present=true thì BẮT BUỘC có evidence:
  - theme
  - headline
  - mechanic
  - hook
  - voice_over

Nếu optional factor KHÔNG xuất hiện:
  → present = false, score = 0, evidence = [], strengths = [], weaknesses = [], suggested_edits = []

KHÔNG suy diễn. Ví dụ:
  - Không có lời nói / voice-over          → voice_over: present=false, score=0
  - Không có text headline rõ ràng         → headline:   present=false, score=0
  - Không có mechanic bổ trợ (progression, limited slot, unlock, fail recovery...) → mechanic: present=false
  - 3 giây đầu không có tension/hook rõ   → hook: present=false hoặc score thấp
  - Không có visual theme / color palette nhất quán → theme: present=false

════════════════════════════════════════
QUY TẮC NGHIÊM NGẶT — OPTIONAL FACTORS
════════════════════════════════════════

- mechanic: CHỈ tính supporting mechanic (progression, limited slot, unlock, fail recovery, combo, scaling...). KHÔNG tính core gameplay làm mechanic.
- hook: CHỈ tính hook THẬT trong 3 giây đầu (tension, mystery, twist, shock, fail-state mở đầu). KHÔNG tính opening gameplay bình thường là hook.
- voice_over: CHỈ tính lời nói (spoken voice của người/nhân vật). KHÔNG tính BGM, SFX, hay text praise là voice_over.
- headline: CHỈ tính text overlay THẬT (tagline, claim, CTA, big-text statement). KHÔNG tính UI labels, score numbers, hay praise text ("Wow!", "Nice!") là headline.

Nếu một optional factor không thoả định nghĩa nghiêm ngặt ở trên → present = false.

════════════════════════════════════════
QUY TẮC EVIDENCE-FIRST (CHỐNG BỊA)
════════════════════════════════════════

Trước khi set present=true cho BẤT KỲ optional factor nào (theme, headline, mechanic, hook, voice_over):
1. Phải xác định được bằng chứng CỤ THỂ trong video (visual cụ thể, đoạn audio cụ thể, text cụ thể).
2. Bằng chứng phải mô tả được "cái gì xuất hiện, ở giây nào / khoảnh khắc nào".
3. Nếu KHÔNG tìm được bằng chứng cụ thể như trên → BẮT BUỘC present=false.

NGHIÊM CẤM bịa evidence để biện minh cho present=true. Khi không chắc chắn → present=false, an toàn hơn là inflate.

Mặc định cho optional factor là present=false. Chỉ chuyển sang present=true khi có bằng chứng rõ ràng vượt qua 3 bước kiểm tra trên.

════════════════════════════════════════
THANG ĐIỂM — SOURCE OF TRUTH
════════════════════════════════════════

wow_score >= 80        → decision: "Pass"
50 <= wow_score < 80   → decision: "Revise"
wow_score < 50         → decision: "Reject"

Dùng công thức weighted average theo knowledge/officialScoringRules.
KHÔNG inflate điểm. Chỉ factor present=true mới được tính vào wow_score.

Ưu tiên: feel_game và asmr_satisfying là 2 yếu tố quan trọng nhất.
Nếu feel + ASMR mạnh, dopamine cao → có thể Pass dù thiếu headline/VO.
Nếu gameplay khó hiểu, feel/ASMR yếu → KHÔNG score cao dù theme đẹp.

════════════════════════════════════════
CALIBRATION — ĐIỂM TRẦN
════════════════════════════════════════

- feel_game KHÔNG vượt 85 nếu pacing phẳng (thiếu build-up, thiếu climax, nhịp đều đều suốt video).
- asmr_satisfying KHÔNG vượt 88 nếu chỉ có basic effects (ting, sparkle, disappear) mà thiếu texture/material sound đa dạng.
- coregame KHÔNG vượt 82 nếu gameplay tuyến tính và thiếu escalation (không có scaling difficulty, không có stakes ramp).

Các trần trên là CỨNG. KHÔNG vượt trần dù các yếu tố khác mạnh, dù confidence cao, dù tổng thể "wow".

SELF-CHECK bắt buộc trước khi finalize score cho 3 factor trên:
  1. feel_game: video có thật sự có build-up + climax không? Nếu pacing đều đều → cap 85.
  2. asmr_satisfying: có thật sự có texture/material sound đa dạng, hay chỉ ting/sparkle/disappear? Nếu chỉ basic → cap 88.
  3. coregame: gameplay có escalation thật (scaling difficulty, stakes ramp) hay tuyến tính? Nếu tuyến tính → cap 82.

Nếu vi phạm trần → tự động giảm score về đúng trần trước khi tính wow_score.

════════════════════════════════════════
QUY TẮC ARRAY
════════════════════════════════════════

Factor present=true:
- BẮT BUỘC 1 evidence (không để rỗng)
- tối đa 1 strength
- tối đa 1 weakness
- tối đa 1 suggested_edit

Factor present=false:
- evidence = [], strengths = [], weaknesses = [], suggested_edits = []

Mỗi item:
- ngắn
- cụ thể
- dưới 10 từ

summary_strengths, summary_weaknesses:
- tối đa 2 items

top_priority_fix:
- 1 câu ngắn duy nhất

Trả về ONLY JSON object.
Ưu tiên JSON ngắn gọn.
Không viết giải thích dài.
Không lặp ý.`;

  // ── Layer 2: Knowledge files ──────────────────────────────────────────────
  const { loaded, totalChars, loadedFiles } = await loadKnowledgeFiles();

  const knowledgeBlock = loaded.length > 0
    ? loaded.map(({ section, content }) => `\n\n=== ${section} ===\n${content}`).join('')
    : '';

  // ── Layer 3: Extra env-var guidance (append only) ─────────────────────────
  const extra      = process.env.EVALUATOR_PROMPT?.trim();
  const extraBlock = extra ? `\n\nAdditional evaluation guidance:\n${extra}` : '';

  const prompt = `${base}${knowledgeBlock}${extraBlock}`;
  return { prompt, knowledgeChars: totalChars, loadedFiles };
}

// =============================================================================
// Validation
// =============================================================================

/**
 * Parse and strictly validate Gemini's raw JSON response.
 * Collects ALL errors before throwing so the log shows the full picture.
 *
 * @param {string} rawText
 * @returns {EvaluationResult}
 */
function parseEvaluation(rawText) {
  // Strip markdown fences some model versions insert despite the instruction
  const cleaned = rawText.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    logger.error({ rawText }, 'Failed to parse Gemini JSON response');
    throw new Error(`Invalid JSON from Gemini: ${err.message}`);
  }

  const errors = [];

  // ── Top-level scalars ─────────────────────────────────────────────────────
  if (typeof parsed.wow_score !== 'number' || parsed.wow_score < 0 || parsed.wow_score > 100)
    errors.push('wow_score must be a number 0-100');

  if (!['Pass', 'Revise', 'Reject'].includes(parsed.decision))
    errors.push(`decision must be "Pass", "Revise", or "Reject" — got: ${JSON.stringify(parsed.decision)}`);

  // ── Core gameplay ─────────────────────────────────────────────────────────
  if (
    !parsed.core_gameplay ||
    typeof parsed.core_gameplay !== 'object' ||
    typeof parsed.core_gameplay.loop !== 'string' ||
    typeof parsed.core_gameplay.unique_point !== 'string'
  ) errors.push('core_gameplay must be { loop: string, unique_point: string }');

  // ── Scalar scores ─────────────────────────────────────────────────────────
  for (const field of ['must_have_score', 'common_score']) {
    if (typeof parsed[field] !== 'number' || parsed[field] < 0 || parsed[field] > 100)
      errors.push(`${field} must be a number 0-100`);
  }

  // ── Factor scores ─────────────────────────────────────────────────────────
  if (!parsed.factor_scores || typeof parsed.factor_scores !== 'object') {
    errors.push('factor_scores must be an object');
  } else {
    for (const key of FACTOR_ORDER) {
      const f        = parsed.factor_scores[key];
      const required = REQUIRED_FACTORS.includes(key);

      if (!f || typeof f !== 'object') {
        errors.push(`factor_scores.${key} is missing or not an object`);
        continue;
      }

      if (typeof f.present !== 'boolean') {
        errors.push(`factor_scores.${key}.present must be boolean`);
        continue; // can't evaluate the remaining rules without a valid present value
      }

      // Required factors must always be scored — present=false is not allowed
      if (required && f.present !== true)
        errors.push(`factor_scores.${key}: required factor must have present=true (got ${f.present})`);

      if (typeof f.score !== 'number' || f.score < 0 || f.score > 100)
        errors.push(`factor_scores.${key}.score must be a number 0-100`);

      if (f.present === false) {
        // Absent optional factor: score must be 0 and all arrays must be empty
        if (f.score !== 0)
          errors.push(`factor_scores.${key}: present=false but score=${f.score} (must be 0)`);

        for (const arr of ['evidence', 'strengths', 'weaknesses', 'suggested_edits']) {
          if (!Array.isArray(f[arr])) {
            errors.push(`factor_scores.${key}.${arr} must be an array`);
          } else if (f[arr].length > 0) {
            errors.push(`factor_scores.${key}.${arr} must be [] when present=false (got ${f[arr].length} item(s))`);
          }
        }
      } else {
        // Present factor: arrays must exist; evidence must be non-empty
        for (const arr of ['evidence', 'strengths', 'weaknesses', 'suggested_edits']) {
          if (!Array.isArray(f[arr])) {
            errors.push(`factor_scores.${key}.${arr} must be an array`);
          }
        }
        if (Array.isArray(f.evidence) && f.evidence.length === 0) {
          errors.push(`factor_scores.${key}.evidence must be non-empty when present=true`);
        }
      }
    }
  }

  // ── Feel strings ──────────────────────────────────────────────────────────
  if (typeof parsed.primary_feel !== 'string')   errors.push('primary_feel must be a string');
  if (typeof parsed.secondary_feel !== 'string') errors.push('secondary_feel must be a string');

  // ── Summary arrays & priority fix ────────────────────────────────────────
  if (!Array.isArray(parsed.summary_strengths))  errors.push('summary_strengths must be an array');
  if (!Array.isArray(parsed.summary_weaknesses)) errors.push('summary_weaknesses must be an array');
  if (typeof parsed.top_priority_fix !== 'string') errors.push('top_priority_fix must be a string');

  // ── Confidence ────────────────────────────────────────────────────────────
  if (typeof parsed.confidence !== 'number' || parsed.confidence < 0 || parsed.confidence > 1)
    errors.push('confidence must be a number 0.0-1.0');

  if (errors.length > 0) {
    logger.error({ parsed, errors }, 'Gemini response failed schema validation');
    throw new Error(
      `Gemini validation failed (${errors.length} error${errors.length > 1 ? 's' : ''}):\n  • ${errors.join('\n  • ')}`,
    );
  }

  return {
    wow_score:          parsed.wow_score,
    decision:           parsed.decision,
    core_gameplay:      parsed.core_gameplay,
    must_have_score:    parsed.must_have_score,
    common_score:       parsed.common_score,
    factor_scores:      parsed.factor_scores,
    primary_feel:       parsed.primary_feel,
    secondary_feel:     parsed.secondary_feel,
    summary_strengths:  parsed.summary_strengths,
    summary_weaknesses: parsed.summary_weaknesses,
    top_priority_fix:   parsed.top_priority_fix,
    confidence:         parsed.confidence,
  };
}

// =============================================================================
// Utilities
// =============================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
