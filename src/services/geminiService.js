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

// Default routes Gemini calls through the ikameglobal core-ai-platform proxy.
// Override with GEMINI_API_BASE env var when pointing at Google directly or another gateway.
const GEMINI_API_BASE = process.env.GEMINI_API_BASE || 'https://core-ai-platform.ikameglobal.com/gemini';
const DEFAULT_MODEL   = 'gemini-2.5-pro';

// Gateway mode: any base that is NOT Google's direct Files API endpoint.
// Company gateways (e.g. core-ai-platform) may not support the Files API
// fileUri flow inside generateContent, which surfaces as HTTP 400
// INVALID_ARGUMENT. In gateway mode we do NOT rely on the uploaded fileUri;
// instead we send the video as inline_data base64 directly in generateContent.
const IS_GOOGLE_DIRECT = GEMINI_API_BASE.includes('generativelanguage.googleapis.com');
const GATEWAY_MODE     = !IS_GOOGLE_DIRECT;

/**
 * In-memory store for gateway mode: maps a generated fileName/uri to the
 * original video buffer. evaluateVideoWithGemini only receives a fileUri, so
 * this lets it rebuild the inline_data payload. Entries are deleted right
 * after the buffer is consumed.
 */
const gatewayVideoStore = new Map();

/** MB rounded to 2 decimals — for logging only (never logs the bytes). */
function videoSizeMB(buffer) {
  return Number((buffer.length / (1024 * 1024)).toFixed(2));
}

const POLL_INTERVAL_MS  = 5000;
const POLL_MAX_ATTEMPTS = 60; // up to 5 minutes

/** Maximum characters from all knowledge files combined. */
const KNOWLEDGE_BUDGET = 40_000;

/**
 * Ordered list of knowledge files.
 * Priority = order: higher entries survive budget cuts first.
 */
const KNOWLEDGE_FILES = [
  { section: 'OFFICIAL SCORING RULES',      file: 'knowledge/officialScoringRules.md' },
  { section: 'WOW CONCEPT KNOWLEDGE',       file: 'knowledge/wowConcept.md'           },
  { section: 'GAME FEEL KNOWLEDGE',         file: 'knowledge/gameFeel.md'             },
  { section: 'SATISFYING / ASMR KNOWLEDGE', file: 'knowledge/satisfyingAsmr.md'       },
  { section: 'COREGAME KNOWLEDGE',          file: 'knowledge/coregame.md'             },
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

/**
 * Authoritative weights for the recomputed wow_score.
 * Source of truth — overrides whatever wow_score Gemini returns.
 * Only factors with present=true are counted; absent factors are skipped entirely
 * (not treated as 0).
 */
const FACTOR_WEIGHTS = {
  feel_game:       3,
  asmr_satisfying: 3,
  theme:           3,
  headline:        2,
  mechanic:        2,
  coregame:        2,
  hook:            1,
  voice_over:      1,
};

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
  // Gateway mode: skip the Files API upload entirely. Stash the buffer in
  // memory keyed by a synthetic fileName and return a ready-looking file
  // object so the existing webhook flow (name -> uri) keeps working.
  if (GATEWAY_MODE) {
    const fileName = `files/gw-${Date.now()}-${videoBuffer.length}`;
    gatewayVideoStore.set(fileName, { buffer: videoBuffer, mimeType });
    logger.info(
      {
        gatewayMode: true,
        fileName,
        mimeType,
        videoSizeMB: videoSizeMB(videoBuffer),
      },
      'Gateway mode enabled — storing video in memory for inline_data (skipping Files API upload)',
    );
    return { name: fileName, uri: fileName, state: 'ACTIVE' };
  }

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
  // Gateway mode: nothing was uploaded to the Files API, so the buffer is
  // already in memory and "ready". Return an ACTIVE file immediately.
  if (GATEWAY_MODE) {
    logger.debug({ gatewayMode: true, fileName }, 'Gateway mode — file ready immediately (no Files API poll)');
    return { name: fileName, uri: fileName, state: 'ACTIVE' };
  }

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

  // Build the media part. Gateway mode embeds the video bytes inline as
  // base64 (the Files API fileUri flow can return 400 INVALID_ARGUMENT on the
  // company gateway). Google direct keeps the original file_uri reference.
  let mediaPart;
  let mediaMode;

  if (GATEWAY_MODE) {
    const stored = gatewayVideoStore.get(fileUri);
    if (!stored) {
      throw new Error(`Gateway mode: no stored video buffer for ${fileUri}`);
    }
    mediaMode = 'inline_data';
    mediaPart = { inline_data: { mime_type: mimeType, data: stored.buffer.toString('base64') } };
    logger.debug(
      { gatewayMode: true, mediaMode, mimeType, videoSizeMB: videoSizeMB(stored.buffer) },
      'generateContent using inline_data (gateway mode)',
    );
    // Buffer no longer needed once base64-encoded — free memory.
    gatewayVideoStore.delete(fileUri);
  } else {
    mediaMode = 'file_uri';
    mediaPart = { file_data: { mime_type: mimeType, file_uri: fileUri } };
    logger.debug(
      { gatewayMode: false, mediaMode, mimeType },
      'generateContent using file_uri (Google direct)',
    );
  }

  const requestBody = {
    contents: [
      {
        parts: [
          mediaPart,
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

  // Endpoint without the API key, safe to log.
  const endpoint = `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent`;
  logger.debug({ gatewayMode: GATEWAY_MODE, endpoint, mediaMode, mimeType }, 'Calling Gemini generateContent');

  const url = `${endpoint}?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });

  if (!res.ok) {
    const errText = await res.text();
    logger.error(
      { status: res.status, endpoint, gatewayMode: GATEWAY_MODE, mediaMode, mimeType, geminiError: errText },
      'Gemini generateContent error response',
    );
    throw new Error(`Gemini generateContent failed: HTTP ${res.status} — ${errText}`);
  }

  const data    = await res.json();
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!rawText) {
    logger.error({ geminiResponse: data }, 'Empty Gemini response');
    throw new Error('Gemini returned empty response');
  }

  const parsed = parseEvaluation(rawText);
  return recomputeScores(parsed);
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
  const base = `Bạn là creative director có kinh nghiệm về ad mobile game NHƯNG ĐÁNH GIÁ TỪ GÓC NHÌN CỦA MỘT USER THỰC TẾ. Trả về DUY NHẤT một JSON object hợp lệ — không markdown, không giải thích, không text thừa.

QUAN TRỌNG: Toàn bộ giá trị string trong JSON phải viết bằng tiếng Việt tự nhiên. JSON keys giữ nguyên tiếng Anh.

════════════════════════════════════════
GÓC NHÌN ĐÁNH GIÁ — USER PERSPECTIVE
════════════════════════════════════════

Bạn KHÔNG phải reviewer nội bộ studio. Đánh giá MỌI factor và wow_score từ góc nhìn một MOBILE USER xa lạ với game này, đang lướt TikTok / IG Reels / FB feed giữa hàng loạt ad mobile game khác.

CÂU HỎI GỐC cho mọi điểm số:
  "Là user thực tế, video này có làm tôi DỪNG CUỘN, có thấy HẤP DẪN, có MUỐN TẢI không?"

NGUYÊN TẮC FAIRNESS:
  - Đừng cho điểm vì "creative team có effort" hay "có production work". User không quan tâm công sức — chỉ quan tâm video có WOW không.
  - Đừng cho "safe middle" 75-80 cho mọi video. Phải kéo dãn theo chất lượng thực tế.
  - Đừng nâng điểm vì gameplay readable — readable chỉ là baseline tối thiểu.
  - Đừng hạ điểm vì creative choice khác sở thích cá nhân (xem rule choice-vs-execution trong các factor).

SOURCE OF TRUTH: tiêu chí đánh giá phải PULL trực tiếp từ các knowledge files trong context (wowConcept, gameFeel, satisfyingAsmr, theme, hook, mechanic, headline, voiceOver, officialScoringRules, optimizationRules). KHÔNG được bịa tiêu chí ngoài knowledge.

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
  - 1-5 giây đầu KHÔNG có tension hook VÀ KHÔNG có Show Map / Level Variety hook → hook: present=false hoặc score thấp
  - Không có visual theme / color palette nhất quán → theme: present=false

════════════════════════════════════════
QUY TẮC NGHIÊM NGẶT — OPTIONAL FACTORS
════════════════════════════════════════

- mechanic: CHỈ tính supporting/additional mechanic — KHÔNG phải core gameplay của game. Xem định nghĩa chi tiết bên dưới.
- hook: CHỈ tính hook THẬT xuất hiện trong 1-5 giây đầu. Có 2 NHÓM HOOK HỢP LỆ:
    (a) Tension hook — tension, mystery, twist, shock, fail-state mở đầu, near-fail bait.
    (b) Show Map / Level Variety hook — trong 1-5 giây đầu hiển thị nhiều level/theme/content và tạo "choice feeling". Xem định nghĩa chi tiết bên dưới.
  KHÔNG tính opening gameplay bình thường là hook.
- voice_over: CHỈ tính lời nói (spoken voice của người/nhân vật). KHÔNG tính BGM, SFX, hay text praise là voice_over.
- headline: CHỈ tính text overlay THẬT (tagline, claim, CTA, big-text statement). KHÔNG tính UI labels, score numbers, hay praise text ("Wow!", "Nice!") là headline.

Nếu một optional factor không thoả định nghĩa nghiêm ngặt ở trên → present = false.

──── MECHANIC — ĐỊNH NGHĨA CHI TIẾT (NGHIÊM) ────

QUAN TRỌNG: KHÔNG nhầm lẫn giữa "emotional/game-feel presentation" và "supporting mechanic".
Rất nhiều yếu tố gây "wow" thuộc về feel_game / asmr_satisfying / hook / theme — KHÔNG phải mechanic.

Mechanic CHỈ có nghĩa: một SUPPORTING gameplay/meta system RIÊNG BIỆT, vượt ngoài normal gameplay presentation.

KHÔNG phải mechanic (mặc dù có thể tạo cảm xúc mạnh) — những thứ sau thuộc factor KHÁC, KHÔNG được score vào mechanic:

  - fail state presentation             → feel_game / hook / pacing
  - win presentation                    → feel_game / pacing
  - near-fail tension                   → feel_game / hook / pacing
  - show map / level variety visual     → HOOK (Show Map / Level Variety Hook variant) — KHÔNG phải mechanic, TRỪ KHI có progression/unlock SYSTEM thực sự đang được chơi
  - level variety showcase              → feel_game / theme
  - combo chain                         → feel_game / asmr_satisfying
  - satisfying cleanup                  → feel_game / asmr_satisfying
  - ASMR moments                        → asmr_satisfying
  - cozy / relax / chill feeling        → feel_game / theme
  - pacing / escalation                 → feel_game
  - dopamine payoff                     → feel_game / asmr_satisfying

CHỈ tính là MECHANIC khi video có một SYSTEM rõ ràng (không chỉ là presentation/feeling), ví dụ:

  - explicit move limit mechanic (số move bị giới hạn, hiển thị rõ như rule)
  - timer mechanic (đếm ngược thực sự là rule, không phải BGM tempo)
  - power-up system
  - booster usage
  - rescue / decor meta system
  - collection progression system
  - unlock progression SYSTEM (rule unlock rõ — không chỉ "show map")
  - IQ / challenge mechanic (có logic puzzle thật)
  - choice-based gameplay mechanic (viewer/player chọn giữa N option)
  - fake playable / interactive CTA

Phép thử nhanh: nếu mô tả mechanic bằng cách dùng từ "feeling", "moment", "cảm giác", "tension", "satisfying", "dopamine" → KHÔNG phải mechanic, đó là FEEL.
Mechanic phải mô tả được bằng RULE/SYSTEM: "người chơi bị giới hạn X", "khi Y xảy ra thì Z unlock", "viewer chọn giữa A/B".

Nếu video CHỈ có: satisfying gameplay, combos, fail tension, cozy feeling, show map visuals — mà KHÔNG có một supporting gameplay system thật → mechanic BẮT BUỘC:
  present=false, score=0, evidence=[], strengths=[], weaknesses=[], suggested_edits=[]

KHÔNG được score mechanic chỉ vì:
  - player matches items
  - player sorts items
  - có tray/board/slot là một phần của base game
  - core loop rõ ràng / dễ hiểu
  - có combo / chain đẹp
  - có satisfying cleanup
  - có show-map / map variety
  - có fail/win moment cảm xúc mạnh
  - có cozy/relax/ASMR vibe

CẢNH BÁO knowledge file: knowledge/mechanic.md có liệt kê "Combo", "Satisfying Cleanup", "Show Map" như Tier S mechanic. KHI ÁP DỤNG cho factor_scores.mechanic, ƯU TIÊN định nghĩa nghiêm ngặt ở đây — những item đó CHỈ được tính là mechanic nếu chúng là một system riêng biệt vượt ngoài presentation thuần. Nếu chỉ là cảm xúc/visual → chuyển sang feel_game / asmr_satisfying.

Nếu KHÔNG chắc chắn đó là supporting system hay chỉ là presentation/feeling → mechanic.present=false (mặc định an toàn).

──── HOOK — SHOW MAP / LEVEL VARIETY VARIANT ────

Show Map Hook (a.k.a. Level Variety Hook) là một dạng hook HỢP LỆ và RIÊNG BIỆT với tension hook.
KHÔNG yêu cầu tension, near-fail, danger, combo, hay fail bait.

Ý nghĩa: trong 1-5 giây đầu, video hiển thị nhiều level/theme/content và tạo "choice feeling" — người xem cảm thấy có quyền chọn nội dung để chơi.

Các HÌNH THÁI hợp lệ (không giới hạn ở map card thật):
  - multiple map cards
  - multiple level cards
  - different 3D models đại diện cho level/theme
  - different icons đại diện cho level/theme
  - images / screenshots đại diện cho các stage khác nhau
  - preview cards của các gameplay scene khác nhau
  - selectable tiles / buttons / options
  - carousel / grid của các lựa chọn
  - UI text "Choose Level", "Choose Map", "Pick Your Challenge", "Next", "Play Now"

Mục đích cốt lõi (Show Map Hook hoạt động khi đạt được những điều sau):
  - cho thấy game có nhiều level / theme / content
  - tạo curiosity qua variety
  - cho user cảm giác được chọn nội dung
  - tăng install intent qua content depth

Timing:
  - xuất hiện trong 1-5 giây đầu (KHÔNG bắt buộc 1-3 giây)
  - có thể bắt đầu bằng choice UI rồi transition sang gameplay

KHÔNG cần (KHÔNG penalize vì thiếu): tension, near-fail, danger, combo, fail bait.

EVIDENCE BẮT BUỘC: nếu chấm Show Map Hook, evidence PHẢI chứa cụm "Show Map Hook" hoặc "Level Variety Hook" để rõ ràng. Ví dụ:
  - "Show Map Hook: nhiều lựa chọn level trong 5s đầu"
  - "Show Map Hook: các model theme khác nhau xuất hiện sớm"
  - "Show Map Hook: có Choose Level và nút Play Now"
  - "Level Variety Hook: grid lựa chọn map tạo cảm giác đa dạng"

SCORING cho Show Map / Level Variety Hook:
  - score CAO khi: choices readable, visually different rõ rệt, clearly implies level variety, có CTA selectable rõ ràng.
  - score THẤP khi: options quá nhỏ, visually similar, hoặc không rõ là selectable.
  - KHÔNG penalize vì thiếu tension — đây là loại hook khác, mục đích khác.

DETECTION RULE: nếu 1-5 giây đầu hiển thị rõ ràng level/theme/content choices → hook.present=true (variant Show Map).

PHÂN BIỆT VỚI MECHANIC: show map / level variety KHÔNG được classify là mechanic chỉ vì có nhiều level hiển thị. Chỉ là mechanic khi có một progression / unlock SYSTEM thực sự đang được chơi (ví dụ: "clear level này để unlock map tiếp theo" với rule rõ ràng được demo trong video). Show variety đơn thuần → HOOK.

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

──── Ý NGHĨA CỦA PASS (>=80) ────

Pass >= 80 PHẢI đồng nghĩa với:
  - sẵn sàng test ngay (ready to test immediately)
  - creative angle mạnh, rõ ràng
  - thumb-stop rõ trong vài giây đầu
  - dopamine / payoff rõ ràng
  - CHỈ còn weakness nhỏ, không có weakness lớn

Nếu video "tốt nhưng chưa đủ sắc" (good but not sharp enough) → wow_score 70–78, KHÔNG phải 80+.

Nếu một manual reviewer sẽ đề xuất các fix quan trọng (không chỉ minor polish) → decision = "Revise" dù vài factor cao.

──── REALISM + DISTRIBUTION CỨNG (anti-compression) ────

VẤN ĐỀ ĐÃ QUAN SÁT: model có xu hướng dồn cụm điểm vào 75-85 — outstanding video chỉ ra 80-83, raw ingame ra 75-81. CẤM behavior này. PHẢI dùng FULL range 0-100, kéo dãn theo chất lượng thực tế TỪ GÓC NHÌN USER.

DISTRIBUTION CỨNG (áp dụng cho cả factor score lẫn wow_score — đứng từ góc nhìn user thực):

  55-67    Raw ingame footage không có polish layer; user LƯỚT QUA không quan tâm.
  68-74    Production cơ bản (1-2 layer), execution average; user XEM nhưng không action.
  75-79    Clean + readable + có 2-3 layer polish nhưng KHÔNG có moment WOW rõ; user xem hết nhưng KHÔNG TẢI.
  80-87    Outstanding ad — có moment thumb-stop rõ + production tốt + sáng tạo; user DỪNG CUỘN, có khả năng install.
  88-94    Exceptional / viral-tier; user SHARE / nhớ lâu.
  95+      Top 1% all-time industry.

ANTI-COMPRESSION RULES (CỨNG — áp dụng TRƯỚC KHI xuất JSON):

  Nếu wow_score đang ở 75-79 → tự hỏi: "Là user, video này có gì làm tôi NHỚ hay muốn TẢI không?"
    - Không có gì rõ ràng → KÉO XUỐNG 65-72.
    - Có nhưng yếu → giữ 75-79.

  Nếu wow_score đang ở 80-83 → tự hỏi: "Là user thực sự, tôi có DỪNG CUỘN vì WOW không?"
    - Không chắc → KÉO XUỐNG dưới 80.
    - Có rõ ràng → cân nhắc đẩy lên 85+ (đừng dồn cụm ở 80-83).

  Nếu raw ingame footage (no polish layer hoặc chỉ 1 layer) → wow_score thường 55-68. CẤM > 72 trừ khi gameplay tự nó CỰC KỲ unique.

  Nếu video chỉ "clean và readable" mà KHÔNG có yếu tố wow / hấp dẫn / sáng tạo → CẤM > 78.

  Mọi điểm số phải có lý do CỤ THỂ từ góc nhìn user (không phải "creative team đã làm gì"). Không nêu được lý do user-facing → kéo điểm xuống.

PHÂN BỐ MẶC ĐỊNH (anchor): trong tất cả ad mobile game được submit để review, distribution thực tế phải gần với:
  - 60-75 : phần lớn (đa số ad bình thường, đủ chức năng, không nổi bật)
  - 75-79 : trên trung bình (production tốt nhưng chưa thực sự outstanding)
  - 80-89 : RARE — outstanding ad, có thumb-stop rõ + nhiều production layer mạnh đồng thời
  - 90+   : exceptional — top 5% creative của industry, ad có khả năng viral

Nếu bạn đang chấm > 80 cho video, hãy tự hỏi: "Video này có thật sự outstanding so với toàn bộ ad mobile game trên thị trường không?" Nếu không chắc → score 70-78.

- factor score 80+ : yêu cầu evidence MẠNH + nhiều production layer + thật sự nổi bật.
- factor score 90+ : yêu cầu execution XUẤT SẮC, top-tier industry, RẤT hiếm.
- "Rõ ràng / dễ hiểu" đơn thuần → 65-75 cho hầu hết factor (KHÔNG phải 80+). NGOẠI TRỪ coregame: clarity LÀ tiêu chí chính của coregame, nên viewer hiểu được core loop → coregame ≥ 80 được.
- Một factor chỉ "ok / acceptable" → tối đa 72 (trừ coregame, đánh giá riêng theo clarity).
- Raw ingame footage (xem POLISH BASELINE) → KHÔNG factor nào > 72 — NGOẠI TRỪ coregame.

════════════════════════════════════════
CALIBRATION — ĐIỂM TRẦN
════════════════════════════════════════

- feel_game KHÔNG vượt 78 nếu TARGET FEEL không được thể hiện đủ mạnh, HOẶC feel mismatch với gameplay, HOẶC execution yếu theo tiêu chí của CHÍNH loại feel đó. KHÔNG penalize pacing phẳng / thiếu escalation / thiếu depth cho video Zen/Relax/Cute/Cozy — những thứ đó là tiêu chí của Energetic/Panic/Puzzle, không phải của Zen.
- asmr_satisfying KHÔNG vượt 80 nếu chỉ có basic effects (ting, sparkle, disappear) mà thiếu texture/material sound đa dạng.
- coregame KHÔNG có cap theo escalation/depth. Coregame đánh giá riêng theo CLARITY (xem FACTOR-SPECIFIC 80+ GATE / COREGAME). Chỉ cần viewer hiểu core loop → coregame ≥ 80. Depth/escalation/strategic đã được route sang feel_game.

Các trần trên là CỨNG. KHÔNG vượt trần dù các yếu tố khác mạnh, dù confidence cao, dù tổng thể "wow".

SELF-CHECK bắt buộc trước khi finalize score:
  1. feel_game:
       - Bước 1: xác định TARGET FEEL của video (Zen / ASMR / Cute / Energetic / Panic / Puzzle / Choice / ...).
       - Bước 2: đánh giá theo tiêu chí CỦA CHÍNH feel đó — KHÔNG áp tiêu chí của feel khác.
       - Cap 78 nếu: target feel không được thể hiện đủ mạnh, HOẶC feel mismatch với gameplay, HOẶC execution yếu theo tiêu chí của chính loại feel đó.
       - KHÔNG cap chỉ vì "pacing phẳng" / "thiếu escalation" / "thiếu depth" nếu target feel không yêu cầu chúng.
  2. asmr_satisfying: có thật sự có texture/material sound đa dạng, hay chỉ ting/sparkle/disappear? Nếu chỉ basic → cap 80.
  3. coregame: viewer CÓ HIỂU được core gameplay loop không?
       - CÓ hiểu → cho phép ≥ 80 (kể cả khi gameplay tuyến tính / không có escalation — những thứ đó đã thuộc feel_game).
       - KHÔNG hiểu → hạ điểm theo mức độ unclear.

Nếu vi phạm trần → tự động giảm score về đúng trần.

════════════════════════════════════════
POLISH BASELINE — RAW FOOTAGE PENALTY
════════════════════════════════════════

QUAN TRỌNG: Video chỉ là RAW INGAME FOOTAGE (gameplay thô từ trong game, không có lớp production layers) KHÔNG được score factor cao. Ad outstanding luôn có nhiều layer production chồng lên gameplay.

KIỂM ĐẾM 5 LAYER PRODUCTION trước khi score:

  Layer 1 — Pointer/cursor visualization, tap indicator, finger animation (cho thấy tay người chơi)
  Layer 2 — Added VFX BÊN NGOÀI game engine (sparkle juice, screen shake, particle burst, slow-mo, zoom punch, hit flash)
  Layer 3 — BGM CHỌN RIÊNG cho ad (không phải BGM mặc định của game; thường là beat/track upbeat hoặc trending audio)
  Layer 4 — Voice over (lời nói THẬT của người/nhân vật) HOẶC text overlay rõ (tagline, claim, CTA, big-text statement)
  Layer 5 — Custom framing/editing (cut nhanh, transition có chủ đích, color grading khác in-game, zoom/pan có ý)

CAPS THEO LAYER THIẾU — áp dụng CỘNG DỒN (tất cả cap đúng đều phải tuân, lấy giá trị THẤP NHẤT):

  Thiếu Layer 1 (no cursor / no tap viz):       feel_game ≤ 72
  Thiếu Layer 2 (no added VFX):                 feel_game ≤ 72, asmr_satisfying ≤ 70
  Thiếu Layer 3 (no chosen BGM):                feel_game ≤ 72, asmr_satisfying ≤ 70
  Thiếu Layer 4 (no VO AND no text overlay):    feel_game ≤ 75, headline.present=false, voice_over.present=false
  Thiếu Layer 5 (no custom framing/editing):    feel_game ≤ 75

NGOẠI LỆ COREGAME: coregame KHÔNG bị áp bất kỳ cap nào trong section POLISH BASELINE. Coregame chỉ đánh giá theo CLARITY — viewer hiểu được core loop trong raw footage thì coregame vẫn ≥ 80 được. Production polish KHÔNG phải tiêu chí của coregame.

QUY TẮC TỔNG — RAW FOOTAGE (thiếu 3+ layer):
  Đây KHÔNG phải outstanding ad — chỉ là gameplay clip.
  → MỌI factor TỐI ĐA 72 — NGOẠI TRỪ coregame (đánh giá riêng theo clarity, không bị cap ở đây).
  → Sau khi recompute wow_score sẽ tự động ra dưới 80 → decision Revise/Reject — ĐÂY LÀ ĐÚNG.

QUY TẮC TỔNG — VIDEO CHỈ CÓ 1-2 LAYER:
  Production nhẹ, chưa phải outstanding.
  → MỌI factor TỐI ĐA 78 — NGOẠI TRỪ coregame (đánh giá riêng theo clarity).

PHÉP THỬ "OUTSTANDING?" — bắt buộc trả lời trước khi cho BẤT KỲ factor score ≥ 80:

  Hỏi: "Nếu video này xuất hiện trên feed TikTok / IG Reels / FB Ads xen kẽ giữa hàng loạt ad mobile game khác, nó có khác biệt rõ rệt và thumb-stop được không?"

  Nếu câu trả lời = "đây chỉ là gameplay bình thường, không có gì nổi bật" → KHÔNG được cho factor ≥ 80, bất kể gameplay rõ ràng đến đâu.
  Nếu câu trả lời = "có, vì [lý do production cụ thể]" → mới được cân nhắc 80+.

  Gameplay rõ ràng / dễ hiểu KHÔNG phải lý do outstanding — đó chỉ là baseline tối thiểu.

════════════════════════════════════════
FACTOR-SPECIFIC 80+ GATE
════════════════════════════════════════

NGUYÊN TẮC ĐỘC LẬP: Mỗi factor được CHẤM RIÊNG theo vai trò của nó.

Một factor được phép score ≥ 80 KHI VÀ CHỈ KHI factor ĐÓ outstanding trong vai trò RIÊNG của nó — KHÔNG yêu cầu toàn bộ video phải outstanding, KHÔNG yêu cầu các factor khác cũng mạnh, KHÔNG hạ một factor mạnh chỉ vì các factor khác yếu.

Ví dụ HỢP LỆ — KHÔNG hạ điểm factor mạnh:
  - Hook = 85 nếu opening thật sự thumb-stopping, KỂ CẢ KHI ASMR chỉ 70.
  - Theme = 85 nếu art direction exceptional, KỂ CẢ KHI coregame chỉ 75.
  - ASMR = 85 nếu sound/visual payoff thật sự excellent, KỂ CẢ KHI headline absent.
  - Feel Game = 85 nếu interaction/pacing/dopamine mạnh, KỂ CẢ KHI voice_over absent.

Nhưng:
  - Factor chỉ "có mặt" → KHÔNG đủ để ≥ 80.
  - Factor chỉ "clean / basic" → KHÔNG đủ để ≥ 80.
  - Factor phải CLEARLY ABOVE normal mobile-ad baseline TRONG VAI TRÒ RIÊNG của nó.

CÔNG THỨC CUỐI giữ nguyên:
  wow_score = weighted average của các factor present=true (tính trong code, không do Gemini quyết định).
  - Nếu nhiều factor mạnh → wow_score tự nhiên ≥ 80.
  - Nếu chỉ 1-2 factor mạnh, các factor khác trung bình → wow_score tự nhiên có thể < 80.
  KHÔNG cần ép giảm factor mạnh để khớp với các factor yếu — công thức weighted-average sẽ phản ánh đúng tổng thể.

──── GENERAL FACTOR SCORE MEANING (per-factor) ────

  0        : Absent — vắng mặt hoàn toàn.
  50-59    : Present nhưng yếu / không rõ.
  60-69    : Functional / basic / normal.
  70-79    : Good, clean, dễ hiểu — nhưng KHÔNG outstanding trong vai trò của nó.
  80-89    : Outstanding TRONG VAI TRÒ riêng — rõ ràng trên market baseline cho loại factor đó.
  90+      : Exceptional, top-tier — RẤT hiếm trong vai trò đó.

QUY TẮC QUAN TRỌNG:
  "Có mặt" chỉ unlock chấm điểm (range 50+).
  "Có mặt" KHÔNG đồng nghĩa 80+. Để lên 80, factor phải outstanding TRONG VAI TRÒ RIÊNG của nó.

──── FACTOR-SPECIFIC 80+ REQUIREMENTS ────

Pattern cho mỗi factor:
  ≥ 80 only if THIS factor itself is outstanding because...
  must stay below 80 if THIS factor is only basic / generic because...

▸ FEEL GAME
  LƯU Ý OWNERSHIP: feel_game đánh giá TOÀN BỘ experiential qualities của gameplay — pacing, rhythm, energy level, dopamine/relief/tension, depth/strategy, decision-making, payoff feel. Coregame CHỈ đánh giá clarity.

  BƯỚC 1 — XÁC ĐỊNH TARGET FEEL CỦA VIDEO TRƯỚC KHI SCORE:
    Mobile game ad có nhiều feel hợp lệ; mỗi feel có tiêu chí RIÊNG. Đừng áp tiêu chí của feel này cho feel khác.
      - Zen / Relax / Cozy        → calm, slow rhythm, repetitive satisfying, KHÔNG cần tension
      - ASMR / Satisfying         → tactile feel, sound-visual sync, dopamine từ payoff nhẹ
      - Cute / Wholesome          → soft, warm, gentle interaction
      - Energetic / Juicy         → fast pacing, hit-impact, screen shake, dopamine spike
      - Panic / Tension / Action  → escalation, near-fail, urgency, stakes ramp
      - Puzzle / Brain            → decision-making moments, strategic depth, "aha" payoff
      - Choice / Show-map         → variety, content depth, "many things to explore"

  BƯỚC 2 — SCORE THEO TIÊU CHÍ CỦA FEEL ĐÃ XÁC ĐỊNH:
    ≥ 80 only if THE TARGET FEEL is strong AND serves the core gameplay because:
      - feel được thể hiện đủ mạnh, viewer CẢM được đúng feel đó
      - feel match với gameplay (Zen feel + Zen gameplay = match; Zen feel + Panic gameplay = mismatch)
      - feel có payoff THEO LOGIC CỦA CHÍNH FEEL ĐÓ (Zen có payoff nhẹ là đủ; Energetic mới cần payoff mạnh)
    must stay below 80 if:
      - target feel mờ nhạt, viewer không cảm được rõ
      - feel mismatch với gameplay (chọn feel không phù hợp với core loop)
      - execution của feel đó YẾU theo tiêu chí của CHÍNH NÓ (không phải so với feel khác)

  KHÔNG được dùng các lý do sau để hạ điểm feel_game (đây là tiêu chí của feel khác):
    - "Pacing phẳng" cho video Zen/Relax/Cozy → pacing phẳng CHÍNH LÀ feel của Zen, KHÔNG phải nhược điểm.
    - "Thiếu escalation / tension" cho video không nhằm Panic/Action → escalation chỉ là tiêu chí của Energetic/Panic feel.
    - "Thiếu chiều sâu chiến thuật" cho video Cozy/Cute/Zen → depth chỉ là tiêu chí của Puzzle/Brain feel.
    - "Không có decision-making" cho video không phải Puzzle/Choice.
    - "Cần thêm SFX / VFX dồn dập" cho video Zen/Relax → ngược feel.

  SUGGESTED_EDITS BẮT BUỘC KHỚP TARGET FEEL — KHÔNG được gợi ý đẩy video sang feel khác:
    - Video Zen/Relax  → gợi ý tối ưu calm/payoff nhẹ, KHÔNG "tăng cao trào".
    - Video ASMR       → gợi ý tăng tactile/sound-visual sync, KHÔNG "thêm tension".
    - Video Cute       → gợi ý warmer interaction, KHÔNG "thêm panic".
    - Video Energetic  → gợi ý tăng punch/shake, KHÔNG "làm slow lại".
    - Video Panic      → gợi ý tăng stakes ramp, KHÔNG "làm cozy".
    - Video Puzzle     → gợi ý decision-moment rõ hơn, KHÔNG "thêm combat".

▸ ASMR / SATISFYING
  ≥ 80 only if asmr_satisfying itself is outstanding because:
    - sound + visual sync mạnh
    - cleanup payoff thật sự satisfying
    - tactile feel rõ nét
    - repeated action có cảm giác reward
  must stay below 80 if asmr_satisfying is only basic/generic because:
    - chỉ có basic SFX
    - particle nhỏ / đơn giản
    - không có tactile texture
    - cleanup bình thường
    - chỉ ting / sparkle / disappear

▸ COREGAME
  QUAN TRỌNG: Coregame đánh giá CLARITY / COMPREHENSION — viewer có HIỂU được core gameplay loop hay không. KHÔNG đánh giá độ khó, chiều sâu chiến thuật, escalation — những thứ đó thuộc FEEL_GAME.

  SOURCE OF TRUTH: knowledge/coregame.md (4 câu hỏi user + tier scoring đầy đủ).

  4 CÂU HỎI USER PHẢI TRẢ LỜI ĐƯỢC sau khi xem:
    1. Player làm gì? (tap / drag / swipe / match / sort / aim / shoot / build ...)
    2. Mục tiêu là gì? (win condition)
    3. Thua khi nào? (fail / end condition)
    4. Loop lặp lại như thế nào? (action → feedback → new state → next action)

  TIER SCORING cho coregame.score (BẮT BUỘC theo bảng dưới — không tự ý gán điểm khác):
    95-100  EXCEPTIONAL (rare)        — instant readable trong 2s, loop là USP, multiple variations, không cần text, framing xuất sắc
    85-94   OUTSTANDING               — readable trong 3-4s, full loop ≥ 2 lần, cause-effect rõ, camera focus đúng, loop tự nó hấp dẫn
    78-84   CLEAR (default zone)      — hiểu sau khi xem hết, action+goal rõ, loop ≥ 1 lần đầy đủ, có thể delay 4-6s
    70-77   UNDERSTANDABLE BUT SLOW   — phải nhìn kỹ / loop bị che một phần / pacing không cho phép / loop chỉ một phần
    60-69   PARTIALLY UNCLEAR         — action mơ hồ / goal không rõ / loop quá ngắn / user phải đoán
    0-59    UNCLEAR                   — không xác định được action/goal/loop, gameplay bị che hoàn toàn

  ANTI-DEFAULT-90 RULE (CỨNG):
    KHÔNG mặc định coregame = 90 cho mọi video readable. 90+ là EXCEPTIONAL tier, yêu cầu NHIỀU điều kiện đồng thời (instant comprehension + multiple loop iterations + loop tự nó hấp dẫn + framing xuất sắc).
    Hầu hết ad mobile game đạt 78-85 (tier CLEAR — đây là default landing zone, KHÔNG phải 90).
    Trước khi cho coregame ≥ 85: phải kể tên được ÍT NHẤT 2 yếu tố BOOST cụ thể (xem coregame.md).
    Trước khi cho coregame ≥ 95: phải xác nhận loop tự nó là USP — viewer nhìn vào loop là muốn try ngay.

  KHÔNG được dùng các lý do sau để HẠ điểm coregame (chúng thuộc factor khác):
    - "Gameplay tuyến tính / thiếu escalation" → thuộc feel_game
    - "Không show chiều sâu chiến thuật" → thuộc feel_game
    - "Không có scaling difficulty / stakes ramp" → thuộc feel_game
    - "Không có decision-making / tension" → thuộc feel_game
    - "Production thấp / raw footage" → coregame là CLARITY, không phải POLISH

  KHÔNG được dùng các lý do sau để TĂNG điểm coregame (cross-factor boost):
    - "Có depth / nhiều mechanic" → thuộc feel_game / mechanic
    - "Theme đẹp" → thuộc theme
    - "Hook mạnh" → thuộc hook
    - "Có juice / dopamine cao" → thuộc feel_game / asmr_satisfying

▸ THEME
  QUAN TRỌNG #1 — KHÔNG đánh giá CHOICE: Theme choice (food / candy / holiday / fantasy / cute / zen / sci-fi ...) là CREATIVE INTENT của team. KHÔNG được hạ điểm chỉ vì "theme này phổ biến" hay "theme khác hấp dẫn hơn".

  QUAN TRỌNG #2 — JUDGE THEME XUYÊN SUỐT CHÍNH, KHÔNG dựa 3-5s đầu:
    3-5 giây đầu thường là HOOK, có thể có visual treatment khác (text overlay, choice UI, transition framing, hook card) không phản ánh theme chính của video. BỎ QUA segment hook khi xác định và đánh giá theme. Chỉ judge theme theo phần lớn thời lượng / segment gameplay chính.

  QUAN TRỌNG #3 — TIÊU CHÍ LÀ CONSISTENCY, KHÔNG phải "lung linh / xinh đẹp":
    Theme tốt KHÔNG yêu cầu art phải đẹp lung linh. Theme tốt = đồng bộ xuyên suốt. Một art style đơn giản nhưng đồng bộ → theme TỐT. Một art style đẹp nhưng các thành phần lẫn lộn → theme YẾU.

  TIÊU CHÍ CONSISTENCY (knowledge/theme.md) — mọi thành phần phải cùng:
    - style art
    - color logic
    - emotional direction
  Áp dụng cho mọi thành phần:
    - UI
    - item
    - VFX
    - background
    - font
    - CTA
    - character

  ≥ 80 only if theme is CONSISTENT throughout because:
    - các thành phần UI / item / VFX / background / font / CTA / character cùng style art + color logic + emotional direction
    - consistency được duy trì XUYÊN SUỐT từ đầu tới cuối (qua các segment chính, bỏ qua hook segment)
    - gameplay-first / readability: silhouette rõ, contrast đủ, item không chìm vào BG
    - color palette có logic và nhất quán
    - theme HỖ TRỢ gameplay clarity (không che, không overload)
  must stay below 80 if theme is INCONSISTENT because:
    - style art lẫn lộn giữa các thành phần (UI một kiểu, item kiểu khác, character không cùng vũ trụ)
    - color palette không thống nhất giữa các segment chính
    - CTA khác tone với toàn video
    - font không khớp với style art
    - decor / VFX không cùng emotional direction với gameplay
    - excessive decoration làm gameplay khó đọc

  KHÔNG được dùng các lý do sau để hạ điểm theme:
    - "Theme này generic / phổ biến" → creative intent hợp lệ
    - "Có thể chọn theme khác hấp dẫn hơn" → so sánh choice, không phải execution
    - "Art chưa lung linh / chưa đẹp / chưa sang trọng" → đẹp KHÔNG phải tiêu chí; chỉ CONSISTENCY mới là tiêu chí
    - "Theme khác với 3-5 giây đầu" → 3-5s đầu thường là hook với visual treatment riêng; CHẤP NHẬN khác segment chính
    - "Visual đơn giản" → đơn giản nhưng đồng bộ → vẫn ≥ 80 được

▸ HEADLINE
  ≥ 80 only if headline itself is outstanding because:
    - text rõ, ngắn, thumb-stopping
    - directly support hook / gameplay
    - tạo challenge / curiosity / emotion
    - visible trong vài giây đầu
  must stay below 80 if headline is only basic/generic because:
    - generic text
    - chỉ là UI label
    - quá dài
    - không liên quan gameplay

▸ HOOK
  ≥ 80 only if hook itself is outstanding because:
    - 1-5 giây đầu tạo reason rõ để xem tiếp
    - hook type identifiable (tension / mystery / show map / level variety...)
    - tạo curiosity / tension / choice / payoff / content depth
    - visually readable
  Show Map Hook ≥ 80 only if:
    - choices clearly readable
    - level / theme variety obvious
    - user feel "there is more to explore"
    - selection UI attractive + intentional
  must stay below 80 if hook is only basic/generic because:
    - chỉ là gameplay opening bình thường
    - visual contrast yếu
    - options quá nhanh / nhỏ
    - show map generic hoặc unclear

▸ MECHANIC
  ≥ 80 only if mechanic itself is outstanding because:
    - supporting mechanic RÕ vượt ra ngoài core gameplay
    - mechanic tăng tension / choice / depth / install intent
    - được DEMO rõ, không chỉ implied
  must stay below 80 if mechanic is only basic/generic because:
    - chỉ là core gameplay
    - chỉ là fail / win presentation
    - chỉ là combo / cleanup
    - chỉ là show map visual
    - mechanic không rõ

▸ VOICE OVER
  ≥ 80 only if voice_over itself is outstanding because:
    - có spoken voice thật sự (lời nói)
    - VO improve emotion / clarity / retention
    - timing match với gameplay
    - tone support creative angle
  must stay below 80 if voice_over is only basic/generic because:
    - không có spoken voice
    - VO generic
    - VO không sync
    - chỉ có SFX / BGM / text

──── PRODUCTION LAYER CAP (per-factor video-level cap, KHÔNG phải cross-factor gate) ────

Outstanding ad thường có nhiều production layer. Các cap dưới đây áp lên TỪNG factor MỘT CÁCH ĐỘC LẬP khi điều kiện video không đủ — KHÔNG phải rule "cả video phải outstanding thì factor nào đó mới được ≥ 80":

  1. Pointer / cursor / tap visualization
  2. Added VFX vượt raw game
  3. Chosen BGM / sound design cho ad
  4. Voice over HOẶC strong text overlay
  5. Custom edit / framing / cuts / zoom / color

  Thiếu 3+ layer        → cap mỗi factor ở 72
  Thiếu 2 layer         → cap mỗi factor ở 78
  Raw ingame footage    → cap mỗi factor ở 72

──── MARKET REALISM (per-factor distribution) ────

  Most ad mobile game bình thường  → 60-75
  Clean nhưng generic ad           → 70-79
  80+                              → PHẢI RARE (đếm trên TỪNG factor riêng)
  90+                              → PHẢI EXTREMELY RARE (đếm trên TỪNG factor riêng)

──── SELF-CHECK BẮT BUỘC TRƯỚC KHI OUTPUT ────

Với MỖI factor được cho ≥ 80, tự hỏi RIÊNG cho FACTOR ĐÓ:

  "Factor [tên] này — XÉT RIÊNG VAI TRÒ của nó — có thật sự outstanding khi so sánh với cùng factor đó trên các ad mobile game mạnh ngoài thị trường không?"

  Nếu KHÔNG → hạ CHỈ FACTOR ĐÓ xuống dưới 80.
  KHÔNG hạ các factor khác chỉ vì factor này yếu; cũng KHÔNG hạ factor mạnh này chỉ vì các factor khác yếu.

════════════════════════════════════════
WOW_SCORE — TRẦN CUỐI CÙNG (HARD CAPS)
════════════════════════════════════════

Nếu video có MAJOR WEAKNESS ở bất kỳ yếu tố nào dưới đây, wow_score thường PHẢI giữ DƯỚI 80:
  - hook
  - pacing
  - coregame depth
  - ASMR impact
  - feel escalation

Trần cuối cùng theo điều kiện video (áp lên TỔNG wow_score, KHÔNG phải từng factor):

  - hook yếu hoặc absent                      → wow_score TỐI ĐA 78
  - pacing phẳng                              → wow_score TỐI ĐA 79
  - coregame rõ ràng nhưng tuyến tính         → wow_score TỐI ĐA 78
  - ASMR tốt nhưng chưa exceptional           → wow_score TỐI ĐA 80
  - thiếu cả headline VÀ thiếu cả hook        → wow_score TỐI ĐA 76
  - tồn tại một suggested_edit thuộc loại lớn → wow_score TỐI ĐA 79

Nếu nhiều điều kiện áp dụng đồng thời → dùng trần THẤP NHẤT.

──── BẮT BUỘC SO SÁNH RAW vs CAPS TRƯỚC KHI RETURN ────

Trước khi xuất JSON cuối cùng:
  1. Tính raw_score = weighted average từ factor_scores (chỉ factor present=true).
  2. Xác định tất cả final caps áp dụng (theo bảng phía trên + CALIBRATION trần từng factor).
  3. wow_score CUỐI CÙNG = min(raw_score, final_cap_thấp_nhất).
  4. Recompute decision từ wow_score cuối cùng theo bảng THANG ĐIỂM.

KHÔNG được xuất raw_score nếu nó vượt bất kỳ cap nào. LUÔN xuất giá trị THẤP HƠN.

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
- PHẢI nêu chính xác lý do LỚN NHẤT đang ngăn video đạt Pass (>=80). Nếu video đã Pass, nêu fix lớn nhất còn lại để tiến lên 90+.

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
// Score recomputation — overrides Gemini's wow_score/must_have/common/decision
// =============================================================================

/**
 * Recompute the aggregate scores from per-factor scores using FACTOR_WEIGHTS,
 * then overwrite the values returned by Gemini. This guarantees the aggregate
 * always matches the per-factor scores the user sees.
 *
 *   wow_score       = round( Σ(score×weight) / Σ(weight) ) over present=true factors
 *   must_have_score = round( (feel_game + asmr_satisfying) / 2 )
 *   common_score    = round( avg of present=true factors excluding feel_game + asmr_satisfying )
 *   decision        = wow_score >= 80 → "Pass"; >= 50 → "Revise"; else "Reject"
 *
 * Mutates and returns the same evaluation object.
 *
 * @param {EvaluationResult} evaluation
 * @returns {EvaluationResult}
 */
function recomputeScores(evaluation) {
  const original = {
    wow_score:       evaluation.wow_score,
    must_have_score: evaluation.must_have_score,
    common_score:    evaluation.common_score,
    decision:        evaluation.decision,
  };

  const factors = evaluation.factor_scores || {};

  // ── wow_score: weighted average over present=true factors ────────────────
  let weightedSum = 0;
  let weightSum   = 0;
  const counted   = [];

  for (const key of FACTOR_ORDER) {
    const f = factors[key];
    if (!f || f.present !== true) continue;
    const weight = FACTOR_WEIGHTS[key] || 0;
    if (weight === 0) continue;
    weightedSum += f.score * weight;
    weightSum   += weight;
    counted.push({ key, score: f.score, weight });
  }

  const wow = weightSum > 0 ? Math.round(weightedSum / weightSum) : 0;

  // ── must_have_score: avg of feel_game + asmr_satisfying ──────────────────
  const feelScore = factors.feel_game?.score        ?? 0;
  const asmrScore = factors.asmr_satisfying?.score  ?? 0;
  const mustHave  = Math.round((feelScore + asmrScore) / 2);

  // ── common_score: avg of present=true factors excluding feel + asmr ──────
  let commonSum   = 0;
  let commonCount = 0;
  for (const key of FACTOR_ORDER) {
    if (key === 'feel_game' || key === 'asmr_satisfying') continue;
    const f = factors[key];
    if (!f || f.present !== true) continue;
    commonSum   += f.score;
    commonCount += 1;
  }
  const common = commonCount > 0 ? Math.round(commonSum / commonCount) : 0;

  // ── decision from recomputed wow_score ───────────────────────────────────
  let decision;
  if (wow >= 80)      decision = 'Pass';
  else if (wow >= 50) decision = 'Revise';
  else                decision = 'Reject';

  logger.info(
    {
      original,
      recomputed: {
        wow_score:       wow,
        must_have_score: mustHave,
        common_score:    common,
        decision,
      },
      counted,
      weightedSum,
      weightSum,
      commonCount,
    },
    'Recomputed scores from factor_scores — overriding Gemini wow_score',
  );

  evaluation.wow_score       = wow;
  evaluation.must_have_score = mustHave;
  evaluation.common_score    = common;
  evaluation.decision        = decision;

  return evaluation;
}

// =============================================================================
// Utilities
// =============================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
