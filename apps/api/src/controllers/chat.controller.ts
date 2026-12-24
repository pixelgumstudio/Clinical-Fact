import { performance } from 'perf_hooks';
import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import ChatSession from '../models/ChatSession';
import Note from '../models/Note';
import File from '../models/File';
import chatService, { ChatStreamMetadata, WHOLE_DOCUMENT_INTENT } from '../services/chat.service';
import pdfService from '../services/pdf.service';
import ocrService from '../services/ocr.service';
import { checkQuota, incrementQuota, QuotaExceededError } from '../services/quota.service';
import notificationService from '../services/notification.service';
import { isGenericTitle } from '../utils/title';
import { resolveGenerationLanguage } from '../services/generationLanguage.service';

/**
 * Saves how far document indexing has got, so the chat screen's "Processing N%" moves instead of
 * sitting at 0% until the very end. The app polls the session for it. Throttled to one write
 * every ~1.5s, only ever moves forward, and never throws (progress is cosmetic).
 */
function embeddingProgressSaver(sessionId: string) {
  let lastPercent = 0;
  let lastSavedAt = 0;
  return (percent: number) => {
    const now = Date.now();
    if (percent <= lastPercent || now - lastSavedAt < 1500) return;
    lastPercent = percent;
    lastSavedAt = now;
    ChatSession.findByIdAndUpdate(sessionId, { embeddingProgress: percent }).catch(() => {});
  };
}

// Minimum extracted-text length for a chat source. Images (a lab table, a labelled diagram, a
// single clinical photo) legitimately carry far less text than a document, so they get a much
// lower bar instead of being rejected as "too short".
const MIN_SOURCE_CHARS = 100;
const MIN_IMAGE_SOURCE_CHARS = 20;

const MAX_PINNED_CHATS = 3;

class ChatController {
  /**
   * Create chat session from note
   */
  async createChatSessionFromNote(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { noteId, folderId } = req.body;

      // Smart Resume: return the existing session if one already exists for this note.
      const existingSession = await ChatSession.findOne({ userId, noteId }).sort({ createdAt: -1 });
      if (existingSession) {
        console.log(`♻️  Resuming existing chat session ${existingSession._id} for note ${noteId}`);
        return res.json({
          success: true,
          message: 'Chat session retrieved successfully',
          data: existingSession,
        });
      }

      try {
        checkQuota(req.user, 'chats');
      } catch (e) {
        if (e instanceof QuotaExceededError) {
          return res.status(402).json({ success: false, quotaExceeded: true, feature: e.feature, message: e.message });
        }
        throw e;
      }

      const note = await Note.findOne({ _id: noteId, userId });

      if (!note) {
        return res.status(404).json({
          success: false,
          message: 'Note not found',
          error: 'Note not found'
        });
      }

      const minNoteChars = note.sourceType === 'image' ? MIN_IMAGE_SOURCE_CHARS : MIN_SOURCE_CHARS;
      if (!note.content || note.content.trim().length < minNoteChars) {
        return res.status(400).json({
          success: false,
          message: `Note content is too short. Minimum ${minNoteChars} characters required.`,
          error: `Note content is too short. Minimum ${minNoteChars} characters required.`
        });
      }

      console.log(`💬 Creating chat session from note ${noteId}...`);

      // Prefer raw extracted content for RAG (avoid regenerating from enhanced note)
      const contentForEmbedding = note.extractedContent || note.transcriptText || note.content;

      // Create chat session
      const chatSession = await ChatSession.create({
        userId,
        noteId,
        folderId: folderId || null,
        title: `Chat with: ${note.title}`,
        sourceType: 'note',
        sourceContent: contentForEmbedding,
        messages: [],
        embeddingStatus: 'processing',
        embeddingProgress: 0,
      });

      incrementQuota(userId.toString(), 'chats');

      // Embed document in background using stored note content (if available)
      chatService.embedNoteDocument(note._id.toString(), chatSession._id.toString(), embeddingProgressSaver(chatSession._id.toString()))
        .then(async (result) => {
          await ChatSession.findByIdAndUpdate(chatSession._id, {
            embeddingStatus: 'completed',
            embeddingProgress: 100,
            'metadata.chunksCount': result.chunksCount || undefined,
          });
          console.log(`✅ Document embedding completed for session ${chatSession._id}`);
        })
        .catch(async (error) => {
          console.error('❌ Error embedding document:', error);
          await ChatSession.findByIdAndUpdate(chatSession._id, {
            embeddingStatus: 'failed',
          });
        });

      res.json({
        success: true,
        message: 'Chat session created successfully',
        data: chatSession
      });
    } catch (error: any) {
      console.error('❌ Error creating chat session:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to create chat session',
        error: 'Failed to create chat session'
      });
    }
  }

  /**
   * Create a standalone medical Q&A chat session — no note or document required.
   * This is the entry point for "ask anything" medical questions (sendMessage mode: 'medical_live').
   */
  async createMedicalChatSession(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;

      // Starting a session is free — the medicalChats quota is metered per query (message
      // sent) instead, checked/incremented in sendMessage. See the comment there for why.
      // No note/file/embedding for this session type — mark embedding as already "completed"
      // so nothing in the existing embeddingStatus-gated UI ever shows a stuck processing state.
      const chatSession = await ChatSession.create({
        userId,
        title: 'New medical question',
        sourceType: 'medical_qa',
        messages: [],
        embeddingStatus: 'completed',
        embeddingProgress: 100,
      });

      res.json({
        success: true,
        message: 'Medical chat session created successfully',
        data: chatSession,
      });
    } catch (error: any) {
      console.error('❌ Error creating medical chat session:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to create medical chat session',
        error: 'Failed to create medical chat session'
      });
    }
  }

  /**
   * Create chat session from document file
   */
  async createChatSessionFromDocument(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { fileId, folderId } = req.body;

      try {
        checkQuota(req.user, 'chats');
      } catch (e) {
        if (e instanceof QuotaExceededError) {
          return res.status(402).json({ success: false, quotaExceeded: true, feature: e.feature, message: e.message });
        }
        throw e;
      }

      const file = await File.findOne({ _id: fileId, userId });

      if (!file) {
        return res.status(404).json({
          success: false,
          message: 'File not found',
          error: 'File not found'
        });
      }

      if (file.uploadStatus === 'processing' || file.uploadStatus === 'failed') {
        const message = file.uploadStatus === 'failed' ? (file.metadata?.extractionError || 'File extraction failed.') : 'File extraction is still in progress.';
        return res.status(400).json({ success: false, message, error: message });
      }

      console.log(`💬 Creating chat session from file ${fileId}...`);

      let documentText = '';
      let sourceType: 'document' | 'image' | 'pdf' | 'audio' = 'document';

      // Extract text based on file type
      if (file.fileType === 'pdf') {
        // Check cache first from upload endpoint
        if (file.metadata?.ocrText) {
          documentText = file.metadata.ocrText;
        } else {
          const pdfResult = await pdfService.extractText(file.fileKey);
          documentText = pdfResult.text;
        }
        sourceType = 'pdf';
      } else if (file.fileType === 'image') {
        // Check cache first from upload endpoint
        if (file.metadata?.ocrText) {
          documentText = file.metadata.ocrText;
        } else {
          const ocrResult = await ocrService.extractTextFromImage(file.fileKey);
          documentText = ocrResult.text;
        }
        sourceType = 'image';
      } else if (file.fileType === 'document' && file.metadata?.ocrText) {
        // Plain text upload (see uploadController.uploadPDFWithExtraction) — already extracted
        // synchronously at upload time, nothing to do here.
        documentText = file.metadata.ocrText;
        sourceType = 'document';
      } else if (file.fileType === 'audio' && file.metadata?.ocrText) {
        // Background transcription (see uploadController.uploadAudioWithTranscription) already
        // completed and cached — if it hasn't finished yet, ocrText won't be set and this falls
        // through to the "unsupported/not ready" error below rather than blocking on it here.
        documentText = file.metadata.ocrText;
        sourceType = 'audio';
      } else {
        return res.status(400).json({
          success: false,
          message: 'Unsupported file type, or the file is still processing. PDF, image, text, and audio files are supported.',
          error: 'Unsupported file type, or the file is still processing. PDF, image, text, and audio files are supported.'
        });
      }

      const minDocChars = sourceType === 'image' ? MIN_IMAGE_SOURCE_CHARS : MIN_SOURCE_CHARS;
      if (documentText.trim().length < minDocChars) {
        return res.status(400).json({
          success: false,
          message: `Extracted text is too short. Minimum ${minDocChars} characters required.`,
          error: `Extracted text is too short. Minimum ${minDocChars} characters required.`
        });
      }

      // Keep the complete extraction for retrieval and skip synchronous note generation.
      // A filename provides an immediate title; the first exchange can generate a better one.
      const fallbackTitle = sourceType === 'image' ? 'Chat from image' : `Chat with: ${file.originalName}`;

      // Create chat session
      const chatSession = await ChatSession.create({
        userId,
        fileId,
        folderId: folderId || null,
        title: fallbackTitle,
        sourceType,
        sourceContent: documentText,
        messages: [],
        embeddingStatus: 'processing',
        embeddingProgress: 0,
      });

      incrementQuota(userId.toString(), 'chats');

      // Embed document in background
      chatService.embedDocument(documentText, chatSession._id.toString(), {
        fileId,
        fileName: file.originalName,
      }, embeddingProgressSaver(chatSession._id.toString()), file.fileType === 'pdf' ? file.metadata?.pageTexts : undefined)
        .then(async () => {
          await ChatSession.findByIdAndUpdate(chatSession._id, {
            embeddingStatus: 'completed',
            embeddingProgress: 100,
          });
          console.log(`✅ Document embedding completed for session ${chatSession._id}`);
        })
        .catch(async (error) => {
          console.error('❌ Error embedding document:', error);
          await ChatSession.findByIdAndUpdate(chatSession._id, {
            embeddingStatus: 'failed',
          });
        });

      res.json({
        success: true,
        message: 'Chat session created successfully from document',
        data: chatSession
      });
    } catch (error: any) {
      console.error('❌ Error creating chat session from document:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to create chat session from document',
        error: 'Failed to create chat session from document'
      });
    }
  }

  /**
   * Attach an additional note or file to an EXISTING chat session — embeds its content into
   * the same session's Qdrant space (additive, not a replacement) so subsequent messages can
   * draw on it alongside whatever the session already has. Works for any session type,
   * including medical_qa sessions (see chatService.chatMedicalLive's sessionId param, which
   * merges any attached-source context in alongside the live medical literature search).
   */
  async attachSourceToSession(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;
      const { noteId, fileId } = req.body;

      if (!noteId && !fileId) {
        return res.status(400).json({ success: false, message: 'noteId or fileId is required' });
      }

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId });
      if (!chatSession) {
        return res.status(404).json({ success: false, message: 'Chat session not found' });
      }

      let content = '';
      let title = '';
      let sourceType: 'note' | 'file';
      let refId: string;
      let isImageSource = false;
      let pageTexts: string[] | undefined;

      if (noteId) {
        const note = await Note.findOne({ _id: noteId, userId });
        if (!note) {
          return res.status(404).json({ success: false, message: 'Note not found' });
        }
        content = note.extractedContent || note.transcriptText || note.content || '';
        title = note.title;
        isImageSource = note.sourceType === 'image';
        sourceType = 'note';
        refId = note._id.toString();
      } else {
        const file = await File.findOne({ _id: fileId, userId });
        if (!file) {
          return res.status(404).json({ success: false, message: 'File not found' });
        }

        if (file.uploadStatus === 'processing' || file.uploadStatus === 'failed') {
          const message = file.uploadStatus === 'failed' ? (file.metadata?.extractionError || 'File extraction failed.') : 'File extraction is still in progress.';
          return res.status(400).json({ success: false, message, error: message });
        }

        if (file.fileType === 'pdf') {
          pageTexts = file.metadata?.pageTexts;
          if (file.metadata?.ocrText) {
            content = file.metadata.ocrText;
          } else {
            const pdfResult = await pdfService.extractText(file.fileKey);
            content = pdfResult.text;
          }
        } else if (file.fileType === 'image') {
          if (file.metadata?.ocrText) {
            content = file.metadata.ocrText;
          } else {
            const ocrResult = await ocrService.extractTextFromImage(file.fileKey);
            content = ocrResult.text;
          }
        } else if (file.fileType === 'document' && file.metadata?.ocrText) {
          // Plain text upload — already extracted synchronously at upload time.
          content = file.metadata.ocrText;
        } else if (file.fileType === 'audio' && file.metadata?.ocrText) {
          // Background transcription already completed and cached.
          content = file.metadata.ocrText;
        } else {
          return res.status(400).json({
            success: false,
            message: 'Unsupported file type. PDF, image, and text files are supported.',
          });
        }

        // Raw device filenames (UUIDs etc.) aren't something to show as the source's name.
        title = isGenericTitle(file.originalName) && file.fileType === 'image' ? 'Image' : file.originalName;
        isImageSource = file.fileType === 'image';
        sourceType = 'file';
        refId = file._id.toString();
      }

      const minAttachChars = isImageSource ? MIN_IMAGE_SOURCE_CHARS : MIN_SOURCE_CHARS;
      if (!content || content.trim().length < minAttachChars) {
        return res.status(400).json({
          success: false,
          message: `Extracted content is too short. Minimum ${minAttachChars} characters required.`,
        });
      }

      chatSession.attachedSources.push({ type: sourceType, refId: refId as any, title, attachedAt: new Date() });
      chatSession.embeddingStatus = 'processing';
      chatSession.embeddingProgress = 0;
      await chatSession.save();

      res.json({
        success: true,
        message: 'Source attached, embedding in progress',
        data: chatSession,
      });

      // Embed in background — client polls GET /chat/:sessionId, same mechanism used for the
      // session's initial source (see pollEmbeddingStatus on the mobile side).
      chatService.embedDocument(content, sessionId, { attachedTitle: title, attachedType: sourceType, ...(sourceType === 'file' ? { fileId: refId } : {}) }, embeddingProgressSaver(sessionId), pageTexts)
        .then(async (result) => {
          await ChatSession.findByIdAndUpdate(sessionId, {
            embeddingStatus: 'completed',
            embeddingProgress: 100,
            $inc: { 'metadata.chunksCount': result.chunksCount || 0 },
          });
          console.log(`✅ Attached-source embedding completed for session ${sessionId}`);
        })
        .catch(async (error) => {
          console.error('❌ Error embedding attached source:', error);
          await ChatSession.findByIdAndUpdate(sessionId, { embeddingStatus: 'failed' });
        });
    } catch (error: any) {
      console.error('❌ Error attaching source to session:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to attach source',
      });
    }
  }

  /**
   * Send message in chat session — streams the AI response back over Server-Sent Events
   * instead of the old 202+job-polling flow. Events emitted, in order:
   *   - `metadata` — citations/sources/images, sent once retrieval finishes, before generation.
   *   - `chunk`    — one per text delta as the LLM generates them ({ text }).
   *   - `done`     — sent once, after the assistant reply is persisted ({ messageIndex,
   *                  messageCount, title, followUpQuestions, status }).
   *   - `error`    — sent instead of `done` if generation fails after streaming has started.
   * Pre-stream validation errors (auth/not-found/still-embedding) are still plain JSON, since
   * SSE headers aren't sent until validation passes.
   *
   * Note: chat messages have no persisted `_id` (ChatMessageSchema uses `_id: false`), so
   * `messageIndex` is the assistant message's position in the `messages` array, not a document id.
   */
  async sendMessage(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;
      const { deepResearch = false, mode, filters, excludeImageUrls, attachmentFileId, documentOnly } = req.body;
      let message = typeof req.body.message === 'string' ? req.body.message.trim() : '';

      if (!message && !attachmentFileId) {
        return res.status(400).json({
          success: false,
          message: 'Message cannot be empty',
          error: 'Message cannot be empty'
        });
      }

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId });

      if (!chatSession) {
        return res.status(404).json({
          success: false,
          message: 'Chat session not found',
          error: 'Chat session not found'
        });
      }

      if (!message) message = 'Summarize the attached document and explain its key clinical points.';

      // Verify ownership before storing the attachment or using its extracted text.
      let attachmentFile: any = null;
      if (attachmentFileId) {
        attachmentFile = await File.findOne({ _id: attachmentFileId, userId }).select('mimeType fileType metadata originalName fileKey uploadStatus');
        if (!attachmentFile) return res.status(404).json({ success: false, message: 'Attached file not found' });
      }

      const currentAttachmentText = typeof attachmentFile?.metadata?.ocrText === 'string'
        ? attachmentFile.metadata.ocrText.trim() : '';
      if (mode === 'medical_live' && attachmentFileId && !currentAttachmentText) {
        const message = attachmentFile?.uploadStatus === 'failed'
          ? (attachmentFile.metadata?.extractionError || 'File extraction failed.')
          : 'The attached file has no extracted text available yet.';
        return res.status(400).json({ success: false, message, error: message });
      }

      // Keep owned source text available while indexing is pending or unavailable, including
      // documents attached later to a medical chat. Do not answer as if a missing source was read.
      const hasAttachedSources = (chatSession.attachedSources?.length ?? 0) > 0;
      const fallbackSources: Array<{ title: string; text: string; fileId?: string; pageTexts?: string[] }> = [];
      let fallbackIncomplete = false;
      for (const source of chatSession.attachedSources || []) {
        if (source.type === 'file') {
          const file = await File.findOne({ _id: source.refId, userId }).select('originalName metadata.ocrText metadata.pageTexts').lean();
          const text = file?.metadata?.ocrText?.trim();
          if (!file || !text) {
            if (chatSession.embeddingStatus === 'completed') { fallbackIncomplete = true; continue; }
            return res.status(409).json({ success: false, message: `The attached source ${source.title} is unavailable. Please attach it again.` });
          }
          fallbackSources.push({ title: source.title || file.originalName, text, fileId: String(source.refId), pageTexts: file.metadata.pageTexts });
        } else {
          const note = await Note.findOne({ _id: source.refId, userId }).select('title extractedContent transcriptText content').lean();
          const text = (note?.extractedContent || note?.transcriptText || note?.content || '').trim();
          if (!text) {
            if (chatSession.embeddingStatus === 'completed') { fallbackIncomplete = true; continue; }
            return res.status(409).json({ success: false, message: `The attached source ${source.title} is unavailable. Please attach it again.` });
          }
          fallbackSources.push({ title: source.title || note?.title || 'Attached note', text });
        }
      }
      const canAnswerFromStoredText = !!chatSession.sourceContent?.trim() || fallbackSources.length > 0;
      const canUseCurrentAttachment = mode === 'medical_live' && !!currentAttachmentText;
      if (chatSession.embeddingStatus !== 'completed' && !canUseCurrentAttachment && mode !== 'medical_live' && !canAnswerFromStoredText) {
        return res.status(400).json({
          success: false,
          message: 'Document is still being processed. Please wait a moment.',
          error: 'Document is still being processed. Please wait a moment.',
          data: {
            embeddingStatus: chatSession.embeddingStatus,
            embeddingProgress: chatSession.embeddingProgress,
          }
        });
      }

      // Standalone "Ask Anything" medical Q&A sessions are metered per query (message sent),
      // not per session — creating one is free, but each question asked in it counts against
      // the FREE tier's medicalChats limit. Scoped to sourceType, not the per-message `mode`
      // flag, so a document/note chat with the "Live medical search" switch on (which also
      // sends mode: 'medical_live') is unaffected — that's still governed by the `chats` quota
      // at session-creation time, unchanged.
      if (chatSession.sourceType === 'medical_qa') {
        try {
          checkQuota(req.user, 'medicalChats');
        } catch (e) {
          if (e instanceof QuotaExceededError) {
            return res.status(402).json({ success: false, quotaExceeded: true, feature: e.feature, message: e.message });
          }
          throw e;
        }
        incrementQuota(userId.toString(), 'medicalChats');
      }

      // Resolve prior document context only for explicit whole-document requests. Keep it
      // separate from the current attachment so ordinary follow-ups are not treated as uploads.
      let documentForSummary: any = null;
      if (mode === 'medical_live' && !attachmentFile && WHOLE_DOCUMENT_INTENT.test(message)) {
        const recentAttachment = [...chatSession.messages].reverse().find(
          msg => msg.role === 'user' && msg.attachmentFileId
        );
        const candidateIds = [recentAttachment?.attachmentFileId, chatSession.fileId]
          .filter((id): id is NonNullable<typeof id> => !!id);
        for (const id of candidateIds) {
          const file = await File.findOne({ _id: id, userId, fileType: { $in: ['pdf', 'document'] } })
            .select('metadata originalName');
          if (typeof file?.metadata?.ocrText === 'string' && file.metadata.ocrText.trim()) {
            documentForSummary = file;
            break;
          }
        }
      }

      // Persist user message synchronously so it is visible if the client refreshes.
      chatSession.messages.push({
        role: 'user',
        content: message,
        timestamp: new Date(),
        ...(attachmentFile ? { attachmentFileId: attachmentFile._id, attachmentMimeType: attachmentFile.mimeType, attachmentFileName: attachmentFile.originalName } : {}),
      });
      await chatSession.save();

      const chatHistory = chatSession.messages.map(msg => ({ role: msg.role, content: msg.content }));

      // ── SSE from here on ──────────────────────────────────────────────────────────────
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      // Tells the Nginx/Traefik layer in front of this process (see server.ts) not to buffer
      // this response. Without it, Nginx's default response buffering can hold the entire SSE
      // stream until this connection closes, then deliver it all at once — the client sees
      // nothing update in real time despite the backend streaming chunks correctly.
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const sendEvent = (event: string, data: any) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      // Aborts the in-flight LLM call the moment the client goes away, instead of paying for
      // (and eventually discarding) a full generation nobody is listening to anymore.
      const abortController = new AbortController();
      let clientDisconnected = false;
      // Listen on `res`, not `req`: since Node 16 a POST request's 'close' fires as soon as its
      // body has been read (~1ms in), long before the client leaves — which aborted every
      // generation instantly and ended the stream with no output. `res` closes before it has
      // finished only when the connection really dropped.
      res.on('close', () => {
        if (res.writableEnded) return;
        clientDisconnected = true;
        abortController.abort();
      });

      // Keep proxies from timing out while long documents are summarized in batches.
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !clientDisconnected) res.write(': keep-alive\n\n');
      }, 15000);
      const requestStartedAt = performance.now();

      try {
        console.log(`💬 Streaming message in session ${sessionId} (mode: ${mode || 'standard'})...`);

        let assistantContent = '';
        let assistantMetadata: ChatStreamMetadata | undefined;

        // Same resolver as quiz/flashcard generation. Chat sends no language of its own, so the
        // account (study language, then app language) decides.
        const language = resolveGenerationLanguage({
          studyLanguage: req.user.studyLanguage,
          preferredLanguage: req.user.preferredLanguage,
        });

        const summaryOptions = documentForSummary ? {
          documentForSummaryContent: documentForSummary.metadata.ocrText,
          documentForSummaryTitle: documentForSummary.originalName,
        } : {};

        const eventStream = mode === 'medical_live'
          ? chatService.chatMedicalLiveStream(
              message,
              chatHistory.slice(0, -1),
              filters,
              sessionId,
              Array.isArray(excludeImageUrls) ? excludeImageUrls : [],
              language,
              abortController.signal,
              { searchSession: (chatSession.sourceType !== 'medical_qa' || hasAttachedSources) && chatSession.embeddingStatus === 'completed', sourceContent: chatSession.sourceContent, fallbackSources, fallbackIncomplete, currentAttachmentContent: attachmentFile?.metadata?.ocrText, currentAttachmentTitle: attachmentFile?.originalName, currentAttachmentPages: attachmentFile?.metadata?.pageTexts, currentAttachmentFileId: attachmentFile?._id?.toString(), includeInternetSources: documentOnly !== true, ...summaryOptions }
            )
          : chatService.chatStream(
              sessionId,
              message,
              chatHistory.slice(0, -1),
              !!deepResearch,
              language,
              abortController.signal,
              {
                sourceContent: chatSession.sourceContent,
                hasAttachedSources,
                fallbackSources,
                fallbackIncomplete,
                forceStoredText: chatSession.embeddingStatus !== 'completed',
              }
            );

        for await (const event of eventStream) {
          if (clientDisconnected) break;
          if (event.type === 'metadata') {
            assistantMetadata = event.metadata;
            sendEvent('metadata', event.metadata);
          } else {
            assistantContent += event.text;
            sendEvent('chunk', { text: event.text });
          }
        }

        if (clientDisconnected) {
          console.log(`🔌 Client disconnected mid-stream for session ${sessionId} — discarding the partial response`);
          return;
        }

        // Re-fetch to avoid overwriting concurrent saves.
        const updated = await ChatSession.findById(sessionId);
        let generatedTitle: string | undefined;
        let followUpQuestions: string[] = [];
        let messageIndex: number | undefined;

        if (updated) {
          // Persist the citations/images/grounding sources alongside the reply — previously
          // these only ever existed transiently (sent over SSE, shown once), so reopening a
          // session later showed the plain text with no images/references/follow-ups at all.
          updated.messages.push({
            role: 'assistant',
            content: assistantContent,
            timestamp: new Date(),
            sources: assistantMetadata?.sources,
            images: assistantMetadata?.images,
            groundingSources: assistantMetadata?.groundingSources,
          });
          messageIndex = updated.messages.length - 1;
          await updated.save();
        }

        console.log(`⏱️ Answer delivered in ${(performance.now() - requestStartedAt).toFixed(0)}ms`);

        // The answer is complete and saved: tell the app now so the chat unlocks. The title,
        // follow-up chips and list summary are three more model calls (they used to run before
        // this event, adding several seconds to every message); they follow as an `extras` event
        // on the same connection and are saved either way.
        sendEvent('done', {
          messageIndex,
          messageCount: updated?.messages.length ?? 0,
          followUpQuestions,
          status: 'completed',
          extrasPending: !!updated,
        });

        if (updated && messageIndex !== undefined) {
          const updatedHistory = updated.messages.map(m => ({ role: m.role, content: m.content }));
          const isFirstExchange = updated.messages.length === 2;
          const summaryResult = Promise.allSettled([chatService.summarizeChat(updatedHistory)]);
          const [titleSettled, followUpsSettled] = await Promise.allSettled([
            isFirstExchange ? chatService.generateChatTitle(message, assistantContent) : Promise.resolve(undefined),
            chatService.generateFollowUpQuestions([{ role: 'user', content: message }, { role: 'assistant', content: assistantContent }], language),
          ]);
          generatedTitle = titleSettled.status === 'fulfilled' ? titleSettled.value : undefined;
          followUpQuestions = followUpsSettled.status === 'fulfilled' ? followUpsSettled.value : [];
          // Targeted update rather than another document save: the user may already have sent
          // their next message, and a whole-document save would overwrite it or fail on version.
          await ChatSession.updateOne(
            { _id: sessionId, [`messages.${messageIndex}.content`]: assistantContent },
            {
              $set: {
                ...(generatedTitle ? { title: generatedTitle } : {}),

                [`messages.${messageIndex}.followUpQuestions`]: followUpQuestions,
              },
            }
          );

          sendEvent('extras', { messageIndex, title: generatedTitle, followUpQuestions });

          const [summarySettled] = await summaryResult;
          if (summarySettled.status === 'fulfilled') {
            await ChatSession.updateOne({ _id: sessionId, [`messages.${messageIndex + 1}`]: { $exists: false } }, { $set: { summary: summarySettled.value } });
          } else {
            console.error('Failed to update chat summary:', summarySettled.reason);
          }
          console.log(`⏱️ Title/follow-ups/summary finished at ${(performance.now() - requestStartedAt).toFixed(0)}ms`);
        }
        res.end();

        const sessionIdStr = sessionId.toString();
        await notificationService.sendJobCompletionNotification(
          userId.toString(),
          sessionIdStr,
          'chat',
          'completed'
        ).catch(err => console.error('Failed to send chat completion notification:', err));

      } catch (error: any) {
        console.error(`❌ Streaming chat error (session ${sessionId}):`, error);
        if (!clientDisconnected) {
          sendEvent('error', { message: error.message || 'Failed to get AI response' });
          res.end();
        }

        const sessionIdStr = sessionId.toString();
        await notificationService.sendJobCompletionNotification(
          userId.toString(),
          sessionIdStr,
          'chat',
          'failed'
        ).catch(err => console.error('Failed to send chat failure notification:', err));
      } finally {
        clearInterval(heartbeat);
      }

    } catch (error: any) {
      console.error('❌ Error sending message:', error);
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          message: error.message || 'Failed to send message',
          error: 'Failed to send message'
        });
      }
    }
  }

  /**
   * Get chat session
   */
  async getChatSession(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId })
        .populate('noteId', 'title')
        .populate('fileId', 'originalName')
        .populate('folderId', 'name color');

      if (!chatSession) {
        return res.status(404).json({
          success: false,
          message: 'Chat session not found',
          error: 'Chat session not found'
        });
      }

      // Messages carry their own `attachmentFileId` already (see sendMessage) — the client
      // builds the actual image URL from it directly (GET /upload/:fileId/content), so there's
      // nothing to resolve here.
      res.json({
        success: true,
        message: 'Chat session retrieved successfully',
        data: chatSession
      });
    } catch (error: any) {
      console.error('❌ Error getting chat session:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to get chat session',
        error: 'Failed to get chat session'
      });
    }
  }

  /**
   * List chat sessions
   */
  async listChatSessions(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { page = 1, limit = 20, folderId } = req.query;

      // Validate pagination
      const pageNum = Math.max(1, Number(page));
      const limitNum = Math.min(100, Math.max(1, Number(limit)));
      const skip = (pageNum - 1) * limitNum;

      // Build query
      const query: any = { userId };
      if (folderId) {
        query.folderId = folderId;
      }

      const [sessions, total] = await Promise.all([
        ChatSession.find(query)
          // Pinned chats first (most recently pinned first), then the rest by activity.
          .sort({ pinnedAt: -1, updatedAt: -1 })
          .skip(skip)
          .limit(limitNum)
          .populate('noteId', 'title')
          .populate('fileId', 'originalName')
          .populate('folderId', 'name color'),
        ChatSession.countDocuments(query),
      ]);

      res.json({
        success: true,
        message: 'Chat sessions retrieved successfully',
        data: {
          sessions,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum),
          },
        }
      });
    } catch (error: any) {
      console.error('❌ Error listing chat sessions:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to list chat sessions',
        error: 'Failed to list chat sessions'
      });
    }
  }

  /**
   * Update chat session (rename)
   */
  async updateChatSession(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;
      const { title } = req.body;

      if (!title || !title.trim()) {
        return res.status(400).json({ success: false, message: 'Title is required' });
      }

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId });

      if (!chatSession) {
        return res.status(404).json({ success: false, message: 'Chat session not found' });
      }

      chatSession.title = title.trim();
      await chatSession.save();

      res.json({ success: true, message: 'Chat session updated successfully', data: chatSession });
    } catch (error: any) {
      console.error('❌ Error updating chat session:', error);
      res.status(500).json({ success: false, message: error.message || 'Failed to update chat session' });
    }
  }

  /**
   * Pin/unpin (bookmark) a chat session. Pinned chats sort to the top of the list
   * (see listChatSessions), capped at MAX_PINNED_CHATS at a time.
   */
  async togglePinChatSession(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId });
      if (!chatSession) {
        return res.status(404).json({ success: false, message: 'Chat session not found' });
      }

      if (chatSession.pinnedAt) {
        chatSession.pinnedAt = null;
      } else {
        const pinnedCount = await ChatSession.countDocuments({ userId, pinnedAt: { $ne: null } });
        if (pinnedCount >= MAX_PINNED_CHATS) {
          return res.status(400).json({
            success: false,
            message: `You can only pin up to ${MAX_PINNED_CHATS} chats. Unpin one first.`,
          });
        }
        chatSession.pinnedAt = new Date();
      }

      await chatSession.save();

      res.json({ success: true, message: 'Chat session updated successfully', data: chatSession });
    } catch (error: any) {
      console.error('❌ Error pinning chat session:', error);
      res.status(500).json({ success: false, message: error.message || 'Failed to pin chat session' });
    }
  }

  /**
   * Delete chat session
   */
  async deleteChatSession(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId });

      if (!chatSession) {
        return res.status(404).json({
          success: false,
          message: 'Chat session not found',
          error: 'Chat session not found'
        });
      }

      // Delete embeddings from vector database
      await chatService.deleteSession(sessionId);

      // Delete chat session
      await chatSession.deleteOne();

      res.json({
        success: true,
        message: 'Chat session deleted successfully'
      });
    } catch (error: any) {
      console.error('❌ Error deleting chat session:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to delete chat session',
        error: 'Failed to delete chat session'
      });
    }
  }

  /**
   * Move chat session to folder
   */
  async moveChatToFolder(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;
      const { folderId } = req.body;

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId });

      if (!chatSession) {
        return res.status(404).json({
          success: false,
          message: 'Chat session not found',
          error: 'Chat session not found'
        });
      }

      // If folderId is provided, verify it exists
      if (folderId) {
        const Folder = (await import('../models/Folder')).default;
        const folder = await Folder.findOne({ _id: folderId, userId });

        if (!folder) {
          return res.status(404).json({
            success: false,
            message: 'Folder not found',
            error: 'Folder not found'
          });
        }
      }

      chatSession.folderId = folderId || undefined;
      await chatSession.save();

      res.json({
        success: true,
        message: 'Chat session moved successfully',
        data: chatSession
      });
    } catch (error: any) {
      console.error('❌ Error moving chat to folder:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to move chat to folder',
        error: 'Failed to move chat to folder'
      });
    }
  }

  /**
   * Get chat session statistics
   */
  async getStatistics(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: 'Authentication required',
          error: 'Authentication required'
        });
      }
      const userId = req.user._id;
      const { sessionId } = req.params;

      const chatSession = await ChatSession.findOne({ _id: sessionId, userId });

      if (!chatSession) {
        return res.status(404).json({
          success: false,
          message: 'Chat session not found',
          error: 'Chat session not found'
        });
      }

      const userMessages = chatSession.messages.filter(m => m.role === 'user').length;
      const assistantMessages = chatSession.messages.filter(m => m.role === 'assistant').length;

      res.json({
        success: true,
        message: 'Statistics retrieved successfully',
        data: {
          totalMessages: chatSession.messages.length,
          userMessages,
          assistantMessages,
          embeddingStatus: chatSession.embeddingStatus,
          chunksCount: chatSession.metadata.chunksCount || 0,
          createdAt: chatSession.createdAt,
          lastActivity: chatSession.updatedAt,
        }
      });
    } catch (error: any) {
      console.error('❌ Error getting statistics:', error);
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to get statistics',
        error: 'Failed to get statistics'
      });
    }
  }
}

export default new ChatController();
