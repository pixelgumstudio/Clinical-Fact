import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import storageService from '../services/storage.service';
import File from '../models/File';
import { v4 as uuidv4 } from 'uuid';
import { successResponse, errorResponse } from '../utils/response';

class UploadController {
  /**
   * Upload a file
   */
  async uploadFile(req: AuthRequest, res: Response) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file provided' });
      }

      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const userId = req.user._id;
      const file = req.file;

      // Generate unique filename with validation
      const fileNameParts = file.originalname.split('.');
      const fileExtension = fileNameParts.length > 1 ? fileNameParts.pop() : null;

      if (!fileExtension) {
        return res.status(400).json({
          error: 'File must have a valid extension'
        });
      }

      const uniqueFileName = `${userId}/${uuidv4()}.${fileExtension}`;

      console.log(`📤 Uploading file: ${file.originalname} (${file.size} bytes)`);

      // Upload to MinIO
      const fileKey = await storageService.uploadFile(
        file.buffer,
        uniqueFileName,
        file.mimetype
      );

      // Determine file type
      const fileType = this.getFileType(file.mimetype);

      // Save metadata to database
      const fileDoc = await File.create({
        userId,
        filename: uniqueFileName,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        fileKey,
        fileType,
        uploadStatus: 'completed',
        metadata: {
          duration: undefined,
          width: undefined,
          height: undefined,
          pages: undefined,
        },
      });

      console.log(`✅ File uploaded successfully: ${fileKey}`);

      res.json(successResponse({
        fileId: fileDoc._id,
        fileKey,
        fileName: uniqueFileName,
        originalName: file.originalname,
        size: file.size,
        fileType,
        mimeType: file.mimetype,
      }, 'File uploaded successfully'));
    } catch (error: any) {
      console.error('❌ Upload error:', error);
      res.status(500).json(errorResponse('Upload failed'));
    }
  }

  /**
   * Get file info
   */
  async getFile(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const { fileId } = req.params;
      const userId = req.user._id;

      const file = await File.findOne({ _id: fileId, userId });

      if (!file) {
        return res.status(404).json({ error: 'File not found' });
      }

      res.json(successResponse(file, 'File retrieved'));
    } catch (error: any) {
      console.error('❌ Error getting file:', error);
      res.status(500).json(errorResponse('Failed to get file'));
    }
  }

  /**
   * Get file download URL
   */
  async getFileUrl(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const { fileId } = req.params;
      const userId = req.user._id;

      const file = await File.findOne({ _id: fileId, userId });

      if (!file) {
        return res.status(404).json({ error: 'File not found' });
      }

      // Generate presigned URL (valid for 1 hour)
      const url = await storageService.getFileUrl(file.fileKey, 3600);

      res.json(successResponse({
        url,
        expiresIn: 3600,
        fileName: file.originalName,
      }, 'File URL generated'));
    } catch (error: any) {
      console.error('❌ Error generating file URL:', error);
      res.status(500).json(errorResponse('Failed to generate file URL'));
    }
  }

  /**
   * Stream a file's raw bytes through the API server itself, instead of a MinIO presigned URL.
   * MinIO's own port isn't necessarily reachable from a client on the same LAN (firewall/Docker
   * networking), whereas the API server's port already has to be reachable for the app to work
   * at all — so proxying through it here is more robust than depending on MinIO's port too.
   * Used for rendering attachment thumbnails (e.g. an image sent in a chat message).
   */
  async streamFile(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const { fileId } = req.params;
      const userId = req.user._id;

      const file = await File.findOne({ _id: fileId, userId });
      if (!file) {
        return res.status(404).json({ error: 'File not found' });
      }

      const stream = await storageService.getFileStream(file.fileKey);
      res.setHeader('Content-Type', file.mimeType);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      stream.on('error', (error) => {
        console.error('❌ Error streaming file:', error);
        if (!res.headersSent) res.status(500).json(errorResponse('Failed to stream file'));
      });
      stream.pipe(res);
    } catch (error: any) {
      console.error('❌ Error streaming file:', error);
      res.status(500).json(errorResponse('Failed to stream file'));
    }
  }

  /**
   * Delete file
   */
  async deleteFile(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const { fileId } = req.params;
      const userId = req.user._id;

      const file = await File.findOne({ _id: fileId, userId });

      if (!file) {
        return res.status(404).json({ error: 'File not found' });
      }

      // Delete from storage
      await storageService.deleteFile(file.fileKey);

      // Delete from database
      await file.deleteOne();

      console.log(`✅ File deleted: ${file.fileKey}`);

      res.json(successResponse(null, 'File deleted successfully'));
    } catch (error: any) {
      console.error('❌ Error deleting file:', error);
      res.status(500).json(errorResponse('Failed to delete file'));
    }
  }

  /**
   * List user files
   */
  async listFiles(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const userId = req.user._id;
      const { fileType, page = 1, limit = 20 } = req.query;

      // Validate pagination
      const pageNum = Math.max(1, Number(page));
      const limitNum = Math.min(100, Math.max(1, Number(limit)));
      const skip = (pageNum - 1) * limitNum;

      const query: any = { userId };

      if (fileType) {
        query.fileType = fileType;
      }

      const [files, total] = await Promise.all([
        File.find(query)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limitNum),
        File.countDocuments(query),
      ]);

      res.json(successResponse({
        files,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          pages: Math.ceil(total / limitNum),
        },
      }, 'Files retrieved'));
    } catch (error: any) {
      console.error('❌ Error listing files:', error);
      res.status(500).json(errorResponse('Failed to list files'));
    }
  }

  /**
   * Upload image and perform OCR
   */
  async uploadImageWithOCR(req: AuthRequest, res: Response) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file provided' });
      }

      console.log('🔐 Upload request - User:', req.user ? { id: req.user._id, email: req.user.email } : 'No user');

      if (!req.user || !req.user._id) {
        console.error('❌ No user in request');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const userId = req.user._id;
      const file = req.file;

      console.log('👤 User ID:', userId);

      // Verify it's an image
      if (!file.mimetype.startsWith('image/')) {
        return res.status(400).json({ error: 'File must be an image' });
      }

      // Generate unique filename
      const fileExtension = file.originalname.split('.').pop();
      const uniqueFileName = `${userId}/${uuidv4()}.${fileExtension}`;

      console.log(`📤 Uploading image with OCR: ${file.originalname} (${file.size} bytes)`);

      // Upload to MinIO
      const fileKey = await storageService.uploadFile(
        file.buffer,
        uniqueFileName,
        file.mimetype
      );

      // Save metadata to database
      const fileDoc = await File.create({
        userId,
        filename: uniqueFileName,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        fileKey,
        fileType: 'image',
        uploadStatus: 'processing',
        metadata: {
          duration: undefined,
          width: undefined,
          height: undefined,
          pages: undefined,
        },
      });

      console.log(`✅ File uploaded: ${fileKey}, extracting text with OCR...`);

      // ===== PERFORM OCR SYNCHRONOUSLY (AWAIT) =====
      try {
        const ocrService = (await import('../services/ocr.service')).default;

        // Extract text from image synchronously
        const ocrResult = await ocrService.extractTextFromImage(fileKey);
        if (!ocrResult.text?.trim()) throw new Error('No readable text was found in this image.');

        // Update file document with OCR results
        fileDoc.uploadStatus = 'completed';
        fileDoc.metadata = {
          ...fileDoc.metadata,
          ocrText: ocrResult.text,
          ocrConfidence: ocrResult.confidence,
        };
        await fileDoc.save();

        console.log(`✅ OCR completed with ${ocrResult.confidence}% confidence`);

        // Return response with OCR results
        res.json(successResponse({
          fileId: fileDoc._id,
          fileKey,
          fileName: uniqueFileName,
          originalName: file.originalname,
          size: file.size,
          fileType: 'image',
          mimeType: file.mimetype,
          ocrResult: {
            text: ocrResult.text,
            confidence: ocrResult.confidence,
          },
          status: 'completed',
          message: 'Image uploaded and OCR extracted successfully',
        }, 'OCR extraction completed'));

      } catch (ocrError: any) {
        console.error('❌ OCR extraction error:', ocrError);

        // Mark as failed
        fileDoc.uploadStatus = 'failed';
        fileDoc.metadata = {
          ...fileDoc.metadata,
          extractionError: ocrError.message,
        };
        await fileDoc.save();

        throw ocrError;
      }
      // ===== END OCR =====
    } catch (error: any) {
      console.error('❌ Upload error:', error);
      res.status(500).json(errorResponse('Upload failed'));
    }
  }

  /**
   * Get image OCR extraction status
   */
  async getImageOCRStatus(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { fileId } = req.params;
      const userId = req.user._id;

      const fileDoc = await File.findOne({ _id: fileId, userId });

      if (!fileDoc) {
        return res.status(404).json({ error: 'File not found' });
      }

      res.json(successResponse({
        fileId: fileDoc._id,
        status: fileDoc.uploadStatus,
        ocrConfidence: fileDoc.metadata?.ocrConfidence,
        extractedTextPreview: fileDoc.metadata?.ocrText ? fileDoc.metadata.ocrText.substring(0, 200) + '...' : null,
        error: fileDoc.metadata?.extractionError,
      }, 'OCR status retrieved'));

    } catch (error: any) {
      console.error('❌ Error getting OCR status:', error);
      res.status(500).json(errorResponse('Failed to get OCR status'));
    }
  }


  /**
   * Upload PDF and extract text
   */
  async uploadPDFWithExtraction(req: AuthRequest, res: Response) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file provided' });
      }

      console.log('🔐 Upload PDF request - User:', req.user ? { id: req.user._id, email: req.user.email } : 'No user');

      if (!req.user || !req.user._id) {
        console.error('❌ No user in request');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const userId = req.user._id;
      const file = req.file;

      console.log('👤 User ID:', userId);

      // Supported for now: PDF (background extraction below) and plain text (read directly,
      // no parser needed). Word/PowerPoint/etc. are NOT supported yet — that needs a real
      // document-parsing library (e.g. mammoth for .docx), not just a MIME type change here.
      const isPdf = file.mimetype === 'application/pdf';
      const isPlainText = file.mimetype === 'text/plain';
      if (!isPdf && !isPlainText) {
        return res.status(400).json({
          error: 'Unsupported file type. PDF and plain text (.txt) files are supported for now.',
        });
      }

      // Generate unique filename
      const fileExtension = file.originalname.split('.').pop();
      const uniqueFileName = `${userId}/${uuidv4()}.${fileExtension}`;

      console.log(`📤 Uploading ${isPdf ? 'PDF' : 'text file'} with text extraction: ${file.originalname} (${file.size} bytes)`);

      // Upload to MinIO
      const fileKey = await storageService.uploadFile(
        file.buffer,
        uniqueFileName,
        file.mimetype
      );

      // Plain text needs no extraction step — read it straight from the buffer and mark
      // completed immediately, instead of going through the PDF background-extraction path.
      if (isPlainText) {
        const text = file.buffer.toString('utf-8');
        const fileDoc = await File.create({
          userId,
          filename: uniqueFileName,
          originalName: file.originalname,
          mimeType: file.mimetype,
          size: file.size,
          fileKey,
          fileType: 'document',
          uploadStatus: 'completed',
          metadata: { ocrText: text },
        });

        return res.json(successResponse({
          fileId: fileDoc._id,
          fileKey,
          fileName: uniqueFileName,
          originalName: file.originalname,
          size: file.size,
          fileType: 'document',
          mimeType: file.mimetype,
          status: 'completed',
          message: 'Text file uploaded successfully',
        }, 'File uploaded successfully'));
      }

      // Save metadata to database
      const fileDoc = await File.create({
        userId,
        filename: uniqueFileName,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        fileKey,
        fileType: 'pdf',
        uploadStatus: 'processing',
        metadata: {
          duration: undefined,
          width: undefined,
          height: undefined,
          pages: undefined,
          pdfType: undefined,
          textExtractability: undefined,
        },
      });

      console.log(`✅ PDF uploaded: ${fileKey}, queuing text extraction...`);

      // Return immediately - extraction will happen in background
      res.json(successResponse({
        fileId: fileDoc._id,
        fileKey,
        fileName: uniqueFileName,
        originalName: file.originalname,
        size: file.size,
        fileType: 'pdf',
        mimeType: file.mimetype,
        status: 'processing',
        message: 'PDF uploaded. Text extraction in progress...',
      }, 'PDF uploaded successfully'));

      // ===== EXTRACT TEXT IN BACKGROUND (NO AWAIT) =====
      // This prevents the request from blocking while extraction happens
      (async () => {
        try {
          const pdfService = (await import('../services/pdf.service')).default;

          const includeOcr = req.body?.includeOcr === 'true';
          // Parse the text layer and read page images concurrently. Never mark the upload
          // complete if OCR fails: that could silently omit whole scanned pages.
          const nativeText = pdfService.extractTextFromBuffer(file.buffer);
          const ocr = includeOcr
            ? import('../services/pdfOcrBatches.service').then(({ extractPdfOcrBatches }) =>
                extractPdfOcrBatches(file.buffer, {
                  onProgress: (done, total) => {
                    void File.updateOne({ _id: fileDoc._id, uploadStatus: 'processing' }, {
                      $max: { 'metadata.ocrPagesCompleted': done },
                      $set: { 'metadata.ocrPagesTotal': total },
                    }).exec().catch(error => console.warn('Could not save PDF progress:', error.message));
                  },
                }))
            : Promise.resolve(undefined);
          const [extractionResult, ocrResult] = await Promise.all([nativeText, ocr]);
          if (ocrResult && ocrResult.pages !== extractionResult.pages) {
            throw new Error('PDF OCR page count did not match the extracted document.');
          }
          if (ocrResult && !ocrResult.text.trim()) {
            throw new Error('No readable text was found by OCR. Please try a clearer PDF.');
          }
          const extractedText = ocrResult
            ? [extractionResult.text.trim() && `Text layer:\n${extractionResult.text.trim()}`, `OCR from all pages:\n${ocrResult.text.trim()}`].filter(Boolean).join('\n\n')
            : extractionResult.text;
          if (!extractedText?.trim()) throw new Error('No text could be extracted from this PDF.');

          // Only assign page numbers when extraction produced an ordered entry for every page.
          // Keep native and OCR text on the same page, so indexed excerpts cannot cross pages.
          const nativePages = extractionResult.pageTexts?.length === extractionResult.pages ? extractionResult.pageTexts : undefined;
          const pageTexts = ocrResult?.pageTexts?.map((ocrPage, index) => {
            const native = nativePages?.[index]?.trim() || '';
            const vision = ocrPage.trim();
            return native && vision && native !== vision ? `${native}\n\n${vision}` : native || vision;
          }) ?? nativePages;

          // Detect if PDF is scanned
          const isScanned = extractionResult.pdfType === 'scanned';

          // Update file document with extraction results
          fileDoc.uploadStatus = 'completed';
          fileDoc.metadata = {
            ...fileDoc.metadata,
            pages: extractionResult.pages,
            ocrText: extractedText,
            pageTexts,
            title: extractionResult.metadata.title,
            author: extractionResult.metadata.author,
            pdfType: extractionResult.pdfType,
            textExtractability: extractionResult.textExtractability,
            isScanned: isScanned,
          };
          await fileDoc.save();

          console.log(`✅ PDF text extraction completed: ${extractionResult.pages} pages (${extractionResult.pdfType})`);
          console.log(`📝 Extracted text length: ${extractedText.length} characters`);

        } catch (backgroundError: any) {
          console.error('❌ Background PDF extraction failed:', backgroundError);

          // Update file status to failed
          fileDoc.uploadStatus = 'failed';
          fileDoc.metadata = {
            ...fileDoc.metadata,
            extractionError: backgroundError.message,
          };
          await fileDoc.save();
        }
      })();
      // ===== END BACKGROUND EXTRACTION =====
    } catch (error: any) {
      console.error('❌ Upload error:', error);
      res.status(500).json(errorResponse('Upload failed'));
    }
  }

  /**
   * NEW: Get PDF extraction status and progress
   */
  async getPDFExtractionStatus(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { fileId } = req.params;
      const userId = req.user._id;

      const fileDoc = await File.findOne({ _id: fileId, userId });

      if (!fileDoc) {
        return res.status(404).json({ error: 'File not found' });
      }

      res.json(successResponse({
        fileId: fileDoc._id,
        status: fileDoc.uploadStatus,
        pdfType: fileDoc.metadata?.pdfType,
        textExtractability: fileDoc.metadata?.textExtractability,
        isScanned: fileDoc.metadata?.isScanned,
        extractedTextPreview: fileDoc.metadata?.ocrText ? fileDoc.metadata.ocrText.substring(0, 200) + '...' : null,
        pageCount: fileDoc.metadata?.pages,
        ocrPagesCompleted: fileDoc.metadata?.ocrPagesCompleted,
        ocrPagesTotal: fileDoc.metadata?.ocrPagesTotal,
        error: fileDoc.metadata?.extractionError,
      }, 'PDF status retrieved'));

    } catch (error: any) {
      console.error('❌ Error getting PDF status:', error);
      res.status(500).json(errorResponse('Failed to get PDF status'));
    }
  }

  /**
   * Upload audio and perform transcription
   */
  async uploadAudioWithTranscription(req: AuthRequest, res: Response) {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file provided' });
      }

      console.log('🔐 Upload audio request - User:', req.user ? { id: req.user._id, email: req.user.email } : 'No user');

      if (!req.user || !req.user._id) {
        console.error('❌ No user in request');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const userId = req.user._id;
      const file = req.file;

      console.log('👤 User ID:', userId);

      // Verify it's an audio file
      if (!file.mimetype.startsWith('audio/')) {
        return res.status(400).json({ error: 'File must be an audio file' });
      }

      // Generate unique filename
      const fileExtension = file.originalname.split('.').pop();
      const uniqueFileName = `${userId}/${uuidv4()}.${fileExtension}`;

      console.log(`📤 Uploading audio with transcription: ${file.originalname} (${file.size} bytes)`);

      // Upload to MinIO
      const fileKey = await storageService.uploadFile(
        file.buffer,
        uniqueFileName,
        file.mimetype
      );

      // Save metadata to database
      const fileDoc = await File.create({
        userId,
        filename: uniqueFileName,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        fileKey,
        fileType: 'audio',
        uploadStatus: 'processing',
        metadata: {
          duration: undefined,
          width: undefined,
          height: undefined,
          pages: undefined,
        },
      });

      console.log(`✅ Audio uploaded: ${fileKey}, queuing transcription...`);

      // Return immediately - transcription will happen in background
      res.json(successResponse({
        fileId: fileDoc._id,
        fileKey,
        fileName: uniqueFileName,
        originalName: file.originalname,
        size: file.size,
        fileType: 'audio',
        mimeType: file.mimetype,
        status: 'processing',
        message: 'Audio uploaded. Transcription in progress...',
      }, 'Audio uploaded successfully'));

      // ===== PERFORM TRANSCRIPTION IN BACKGROUND (NO AWAIT) =====
      (async () => {
        try {
          const transcriptionService = (await import('../services/transcription.service')).default;

          // Check if transcription service is available
          const isAvailable = await transcriptionService.isAvailable();
          if (!isAvailable) {
            fileDoc.uploadStatus = 'failed';
            fileDoc.metadata = {
              ...fileDoc.metadata,
              extractionError: 'Transcription service is not configured. Please contact support.',
            };
            await fileDoc.save();
            return;
          }

          // Transcribe audio
          const transcriptionResult = await transcriptionService.transcribeWithAutoDetect(fileKey);

          // Update file document with transcription results
          fileDoc.uploadStatus = 'completed';
          fileDoc.metadata = {
            ...fileDoc.metadata,
            // Store transcription in ocrText for consistency
            ocrText: transcriptionResult.text,
            ocrConfidence: transcriptionResult.language ? 100 : 0,
            language: transcriptionResult.language,
            duration: transcriptionResult.duration,
          };
          await fileDoc.save();

          console.log(`✅ Transcription completed`);
          console.log(`📝 Transcribed text length: ${transcriptionResult.text.length} characters`);

        } catch (transcriptionError: any) {
          console.error('❌ Background transcription error:', transcriptionError);

          // Mark as failed
          fileDoc.uploadStatus = 'failed';
          fileDoc.metadata = {
            ...fileDoc.metadata,
            extractionError: transcriptionError.message,
          };
          await fileDoc.save();
        }
      })();
      // ===== END BACKGROUND TRANSCRIPTION =====
    } catch (error: any) {
      console.error('❌ Upload error:', error);
      res.status(500).json(errorResponse('Upload failed'));
    }
  }

  /**
   * Get audio transcription status
   */
  async getAudioTranscriptionStatus(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const { fileId } = req.params;
      const userId = req.user._id;

      const fileDoc = await File.findOne({ _id: fileId, userId });

      if (!fileDoc) {
        return res.status(404).json({ error: 'File not found' });
      }

      res.json(successResponse({
        fileId: fileDoc._id,
        status: fileDoc.uploadStatus,
        language: fileDoc.metadata?.language,
        duration: fileDoc.metadata?.duration,
        extractedTextPreview: fileDoc.metadata?.ocrText ? fileDoc.metadata.ocrText.substring(0, 200) + '...' : null,
        error: fileDoc.metadata?.extractionError,
      }, 'Transcription status retrieved'));

    } catch (error: any) {
      console.error('❌ Error getting transcription status:', error);
      res.status(500).json(errorResponse('Failed to get transcription status'));
    }
  }

  /**
   * Extract YouTube transcript
   */
  async extractYouTubeTranscript(req: AuthRequest, res: Response) {
    try {
      const { url } = req.body;

      if (!url) {
        return res.status(400).json({ error: 'YouTube URL is required' });
      }

      console.log('🔐 YouTube transcript request - User:', req.user ? { id: req.user._id, email: req.user.email } : 'No user');

      if (!req.user || !req.user._id) {
        console.error('❌ No user in request');
        return res.status(401).json({ error: 'Authentication required' });
      }

      const userId = req.user._id;

      console.log('👤 User ID:', userId);
      console.log(`📺 Fetching YouTube transcript for URL: ${url}`);

      // Import YouTube service
      const youtubeService = (await import('../services/youtube.service')).default;

      // Validate URL
      if (!youtubeService.isValidYouTubeUrl(url)) {
        return res.status(400).json({ error: 'Invalid YouTube URL' });
      }

      try {
        const transcriptResult = await youtubeService.getTranscript(url);

        console.log(`✅ YouTube transcript fetched successfully`);
        console.log(`📝 Transcript length: ${transcriptResult.transcript.length} characters`);

        // Optionally fetch video info
        let videoInfo = null;
        try {
          videoInfo = await youtubeService.getVideoInfo(url);
        } catch (error) {
          console.warn('⚠️ Could not fetch video info, continuing without it');
        }

        res.json(successResponse({
          videoId: transcriptResult.videoId,
          transcript: transcriptResult.transcript,
          duration: transcriptResult.duration,
          segments: transcriptResult.segments,
          videoInfo,
        }, 'YouTube transcript fetched successfully'));
      } catch (transcriptError: any) {
        console.error('❌ YouTube transcript error:', transcriptError);

        res.status(400).json(errorResponse('YouTube transcript extraction failed'));
      }
    } catch (error: any) {
      console.error('❌ YouTube transcript request error:', error);
      res.status(500).json(errorResponse('Request failed'));
    }
  }

  /**
   * Get file type from MIME type
   */
  private getFileType(mimeType: string): 'audio' | 'video' | 'pdf' | 'image' | 'document' {
    if (mimeType.startsWith('audio/')) return 'audio';
    if (mimeType.startsWith('video/')) return 'video';
    if (mimeType === 'application/pdf') return 'pdf';
    if (mimeType.startsWith('image/')) return 'image';
    return 'document';
  }
}

export default new UploadController();
