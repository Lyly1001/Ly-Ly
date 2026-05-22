# IMPORTANT RULES

Do not rewrite architecture.

Do not change exported function names or signatures.

Keep current Slack handler compatibility.

Do not switch SDK/library.

Keep current fetch-based Gemini implementation.

Current signatures MUST stay unchanged:

geminiService.js
- uploadToGemini(videoBuffer, displayName, mimeType)
- waitForGeminiFile(fileName)
- evaluateVideoWithGemini(fileUri, mimeType)

clickupService.js
- setClickUpCustomField(taskId, wowScore)
- createClickUpComment(taskId, evaluation, sourceMeta)

Only patch existing logic.