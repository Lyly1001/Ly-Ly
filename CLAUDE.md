# IMPORTANT RULES

Do not rewrite architecture.

Do not change exported function names or signatures.

Do not switch SDK/library.

Keep current fetch-based Gemini implementation.

Source: video is taken ONLY from ClickUp task attachments via the ClickUp webhook. The Slack flow has been removed; do not re-introduce a Slack handler or `/slack/events` route.

Current signatures MUST stay unchanged:

geminiService.js
- uploadToGemini(videoBuffer, displayName, mimeType)
- waitForGeminiFile(fileName)
- evaluateVideoWithGemini(fileUri, mimeType)

clickupService.js
- setClickUpCustomField(taskId, wowScore)
- createClickUpComment(taskId, evaluation, sourceMeta)

Only patch existing logic.