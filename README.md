# Slack Video Reviewer

Tự động nhận video từ Slack, chấm điểm bằng Gemini AI, và cập nhật kết quả lên ClickUp.

```
Slack Upload → Cloud Run → Gemini AI → ClickUp (Custom Field + Comment)
```

## Luồng hoạt động

1. Nhân viên upload video lên `#concept-ai-review` kèm link ClickUp task
2. Slack gửi event POST đến service
3. Service verify signature, download video
4. Upload video lên Gemini Files API
5. Gemini phân tích và trả về JSON điểm số
6. Cập nhật Wow Score field và tạo comment chi tiết trên ClickUp task

---

## Yêu cầu

- Node.js >= 20
- Google Cloud project với billing enabled
- Slack App với bot token
- Gemini API key (Google AI Studio)
- ClickUp API token

---

## Cấu trúc project

```
src/
├── index.js                    # Express server entry point
├── handlers/
│   └── slackHandler.js         # Điều phối toàn bộ pipeline
├── middleware/
│   └── slackVerify.js          # Xác thực Slack signature
├── services/
│   ├── slackService.js         # Download file từ Slack
│   ├── geminiService.js        # Upload + evaluate video
│   └── clickupService.js       # Cập nhật ClickUp
└── utils/
    ├── deduplicator.js         # Chống xử lý trùng Slack retry
    ├── logger.js               # Structured JSON logging
    └── parseTaskId.js          # Parse ClickUp task ID từ text
```

---

## Hướng dẫn deploy

### Bước 1: Chuẩn bị Slack App

1. Vào https://api.slack.com/apps → **Create New App** → From scratch
2. **OAuth & Permissions** → Bot Token Scopes, thêm:
   - `files:read` — đọc file info và download
   - `channels:history` — đọc message trong channel
3. **Install App** vào workspace → copy **Bot User OAuth Token** (`xoxb-...`)
4. **Basic Information** → copy **Signing Secret**
5. Mời bot vào channel `#concept-ai-review`: `/invite @your-bot-name`

### Bước 2: Lấy ClickUp Custom Field ID

1. Mở ClickUp task bất kỳ trong project → **Customize** → tìm field "AI Wow Score"
2. Nếu chưa có: tạo field type **Number**, đặt tên "AI Wow Score"
3. Copy field ID từ URL hoặc dùng API:
   ```bash
   curl -H "Authorization: YOUR_TOKEN" \
     "https://api.clickup.com/api/v2/list/LIST_ID/field"
   ```

### Bước 3: Thiết lập Google Cloud

```bash
# Đăng nhập
gcloud auth login
gcloud config set project YOUR_PROJECT_ID

# Bật các APIs cần thiết
gcloud services enable run.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  secretmanager.googleapis.com
```

### Bước 4: Lưu secrets vào Secret Manager

```bash
# Tạo từng secret (thay YOUR_VALUE bằng giá trị thực)
echo -n "xoxb-your-token" | \
  gcloud secrets create SLACK_BOT_TOKEN --data-file=-

echo -n "your-signing-secret" | \
  gcloud secrets create SLACK_SIGNING_SECRET --data-file=-

echo -n "your-gemini-key" | \
  gcloud secrets create GEMINI_API_KEY --data-file=-

echo -n "your-clickup-token" | \
  gcloud secrets create CLICKUP_API_TOKEN --data-file=-

echo -n "your-field-uuid" | \
  gcloud secrets create CLICKUP_AI_WOW_SCORE_FIELD_ID --data-file=-
```

### Bước 5: Build và push Docker image

```bash
# Tạo Artifact Registry repo (chỉ cần làm 1 lần)
gcloud artifacts repositories create slack-video-reviewer \
  --repository-format=docker \
  --location=asia-southeast1

# Build và push (chạy từ thư mục gốc project)
gcloud builds submit \
  --tag asia-southeast1-docker.pkg.dev/YOUR_PROJECT_ID/slack-video-reviewer/app:latest
```

### Bước 6: Deploy lên Cloud Run

```bash
gcloud run deploy slack-video-reviewer \
  --image asia-southeast1-docker.pkg.dev/YOUR_PROJECT_ID/slack-video-reviewer/app:latest \
  --platform managed \
  --region asia-southeast1 \
  --allow-unauthenticated \
  --memory 512Mi \
  --cpu 1 \
  --timeout 300 \
  --concurrency 10 \
  --set-secrets \
    SLACK_BOT_TOKEN=SLACK_BOT_TOKEN:latest,\
    SLACK_SIGNING_SECRET=SLACK_SIGNING_SECRET:latest,\
    GEMINI_API_KEY=GEMINI_API_KEY:latest,\
    CLICKUP_API_TOKEN=CLICKUP_API_TOKEN:latest,\
    CLICKUP_AI_WOW_SCORE_FIELD_ID=CLICKUP_AI_WOW_SCORE_FIELD_ID:latest \
  --set-env-vars \
    NODE_ENV=production,\
    GEMINI_MODEL=gemini-2.5-pro
```

Lấy URL service sau khi deploy:
```bash
gcloud run services describe slack-video-reviewer \
  --region asia-southeast1 \
  --format "value(status.url)"
```

### Bước 7: Cấu hình Slack Events API

1. Vào Slack App → **Event Subscriptions** → Enable Events
2. **Request URL**: `https://YOUR_CLOUD_RUN_URL/slack/events`
   - Slack sẽ gửi challenge verification — service tự xử lý
3. **Subscribe to bot events** → Add:
   - `message.channels` — nhận message trong public channels
4. **Save Changes**

---

## Chạy local (development)

```bash
# Cài dependencies
npm install

# Copy và điền env vars
cp .env.example .env

# Chạy server
npm run dev
```

Để test với Slack thật khi chạy local, dùng [ngrok](https://ngrok.com/):
```bash
ngrok http 8080
# Dùng URL ngrok làm Slack Event Subscriptions endpoint
```

---

## Environment Variables

| Variable | Bắt buộc | Mô tả |
|----------|----------|-------|
| `SLACK_BOT_TOKEN` | ✅ | Bot OAuth token (`xoxb-...`) |
| `SLACK_SIGNING_SECRET` | ✅ | Để verify request từ Slack |
| `GEMINI_API_KEY` | ✅ | Google AI Studio API key |
| `CLICKUP_API_TOKEN` | ✅ | ClickUp personal API token |
| `CLICKUP_AI_WOW_SCORE_FIELD_ID` | ✅ | UUID của custom field Wow Score |
| `GEMINI_MODEL` | ❌ | Default: `gemini-2.5-pro` |
| `EVALUATOR_PROMPT` | ❌ | Override prompt rubric chấm điểm |
| `LOG_LEVEL` | ❌ | `info` (default), `debug`, `warn` |
| `PORT` | ❌ | `8080` (default, Cloud Run tự set) |

---

## Tùy chỉnh prompt chấm điểm

Set env var `EVALUATOR_PROMPT` với nội dung prompt tùy chỉnh. Prompt phải yêu cầu model trả về JSON đúng format:

```json
{
  "wow_score": 7,
  "decision": "Revise",
  "reason": ["Lighting is inconsistent", "Audio cuts out at 0:23"],
  "suggested_edits": ["Re-shoot scene 2 with better lighting"],
  "confidence": 0.85
}
```

---

## Xử lý lỗi & Monitoring

- Tất cả errors được log với context đầy đủ (event_id, task_id, file_id)
- Slack retries được chặn bằng in-memory deduplicator (10 phút TTL)
- Pipeline lỗi ở bước nào đều log rõ bước đó và không block các event khác
- Xem logs trên Cloud Run:
  ```bash
  gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=slack-video-reviewer" \
    --limit 50 --format json
  ```

---

## Scale & Production notes

- **~20 video/ngày**: cấu hình hiện tại (1 CPU, 512Mi, concurrency 10) dư sức xử lý
- **Multi-instance**: nếu Cloud Run scale lên nhiều instance, deduplicator in-memory sẽ không đồng bộ → nâng cấp lên Redis/Cloud Memorystore nếu cần
- **Timeout**: Gemini processing video có thể mất 2-5 phút → Cloud Run timeout set 300s
- **Video size limit**: Gemini Files API hỗ trợ tối đa 2GB per file
