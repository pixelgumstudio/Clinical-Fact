import aiService from './ai.service';

/** Conservative limits shared by both OCR providers. One page per request also bounds output. */
const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_BATCH_BYTES = 10 * 1024 * 1024;
const MAX_PAGES = 500;
const MAX_CONCURRENCY = 2;

export interface PdfOcrBatchesOptions {
  /** Number of simultaneous OCR requests (1 or 2). */
  concurrency?: number;
  /** Called after each successful page; may complete out of order. */
  onProgress?: (completedPages: number, totalPages: number) => void;
}

export interface PdfOcrBatchesResult {
  text: string;
  pages: number;
  pageTexts: string[];
}

/**
 * OCR every page independently and return text in document order. Requires pdf-lib as a
 * direct API dependency. The exact trimmed [NO_TEXT] sentinel denotes a blank page;
 * genuinely empty or failed OCR is an error. Native extraction should be retained
 * separately by the caller. The provider adapter rejects explicitly truncated OCR output.
 */
export async function extractPdfOcrBatches(
  pdfBuffer: Buffer,
  options: PdfOcrBatchesOptions = {},
): Promise<PdfOcrBatchesResult> {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new Error('PDF OCR requires a non-empty PDF buffer.');
  }
  if (pdfBuffer.length > MAX_INPUT_BYTES) {
    throw new Error('PDF exceeds the 50 MB input limit for batch OCR.');
  }
  const concurrency = options.concurrency ?? MAX_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error('PDF OCR concurrency must be 1 or 2.');
  }

  // Dynamic loading keeps this module importable until the API explicitly adds pdf-lib.
  let PDFDocument: any;
  try {
    ({ PDFDocument } = require('pdf-lib'));
  } catch {
    throw new Error('PDF batch OCR requires pdf-lib as an API dependency.');
  }
  const source = await PDFDocument.load(pdfBuffer);
  const pages: number = source.getPageCount();
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_PAGES) {
    throw new Error(`PDF must contain between 1 and ${MAX_PAGES} pages for batch OCR.`);
  }

  const results: string[] = new Array(pages);
  let nextPage = 0;
  let completed = 0;
  let failure: Error | undefined;
  const worker = async () => {
    while (!failure && nextPage < pages) {
      const index = nextPage++;
      try {
        const batch = await PDFDocument.create();
        const [page] = await batch.copyPages(source, [index]);
        batch.addPage(page);
        const bytes = Buffer.from(await batch.save());
        if (bytes.length > MAX_BATCH_BYTES) {
          throw new Error('single-page PDF exceeds the 10 MB OCR batch limit');
        }
        let text = '';
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            text = await aiService.extractTextFromPdf(bytes);
            break;
          } catch (error: any) {
            if (attempt === 2 || !/429|rate.?limit|resource.?exhausted/i.test(String(error?.message || error))) throw error;
            await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
          }
        }
        if (typeof text !== 'string' || !text.trim()) {
          throw new Error('OCR returned empty text');
        }
        results[index] = text.trim() === '[NO_TEXT]' ? '' : text;
        completed++;
        options.onProgress?.(completed, pages);
      } catch (error: any) {
        failure = failure || new Error(`PDF OCR failed on page ${index + 1}: ${error?.message || String(error)}`);
      }
    }
  };
  // Wait for in-flight calls even after a failure, avoiding orphaned provider requests.
  await Promise.all(Array.from({ length: Math.min(concurrency, pages) }, () => worker()));
  if (failure) throw failure;
  return { text: results.join('\n\n'), pages, pageTexts: results };
}

export default { extractPdfOcrBatches };
