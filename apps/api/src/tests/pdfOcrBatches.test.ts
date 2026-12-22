jest.mock('../services/ai.service.ts', () => ({ __esModule: true, default: { extractTextFromPdf: jest.fn() } }));
const aiService = require('../services/ai.service.ts').default;
import { extractPdfOcrBatches } from '../services/pdfOcrBatches.service';
const { PDFDocument } = require('pdf-lib');
const ocr = aiService.extractTextFromPdf as jest.Mock;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function pdf3(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (const width of [301, 302, 303]) pdf.addPage([width, 400]);
  return Buffer.from(await pdf.save());
}
async function pageNo(buffer: Buffer): Promise<number> {
  const pdf = await PDFDocument.load(buffer);
  expect(pdf.getPageCount()).toBe(1);
  return pdf.getPage(0).getWidth() - 300;
}
test('processes every page in order despite delays with at most two concurrent calls', async () => {
  let active = 0, maximum = 0;
  const seen: number[] = [], finished: number[] = [];
  ocr.mockImplementation(async (buffer: Buffer) => {
    active++; maximum = Math.max(maximum, active);
    try {
      const page = await pageNo(buffer); seen.push(page);
      await delay(page === 1 ? 100 : 5);
      finished.push(page);
      return ` page ${page} `;
    } finally { active--; }
  });
  const result = await extractPdfOcrBatches(await pdf3());
  expect(seen.sort()).toEqual([1, 2, 3]);
  expect(finished.indexOf(2)).toBeLessThan(finished.indexOf(1));
  expect(maximum).toBe(2);
  expect(result).toEqual({ pages: 3, text: ' page 1 \n\n page 2 \n\n page 3 ', pageTexts: [' page 1 ', ' page 2 ', ' page 3 '] });
});
test('accepts the blank sentinel and rejects genuinely empty responses', async () => {
  const pdf = await pdf3();
  ocr.mockImplementation(async (buffer: Buffer) => (await pageNo(buffer)) === 2 ? ' [NO_TEXT] ' : 'text');
  await expect(extractPdfOcrBatches(pdf)).resolves.toEqual({ pages: 3, text: 'text\n\n\n\ntext', pageTexts: ['text', '', 'text'] });
  ocr.mockImplementation(async (buffer: Buffer) => (await pageNo(buffer)) === 2 ? '  ' : 'text');
  await expect(extractPdfOcrBatches(pdf)).rejects.toThrow('PDF OCR failed on page 2: OCR returned empty text');
});
test('rejects a failed page and waits for in-flight OCR without returning partial text', async () => {
  let firstFinished = false;
  const seen: number[] = [];
  ocr.mockImplementation(async (buffer: Buffer) => {
    const page = await pageNo(buffer); seen.push(page);
    if (page === 2) throw new Error('provider failure');
    await delay(50); firstFinished = true; return 'partial';
  });
  await expect(extractPdfOcrBatches(await pdf3())).rejects.toThrow('PDF OCR failed on page 2: provider failure');
  expect(firstFinished).toBe(true);
  expect(seen.sort()).toEqual([1, 2]);
});
test('retries a rate-limited page and keeps its result', async () => {
  let attempts = 0;
  ocr.mockImplementation(async (buffer: Buffer) => {
    const page = await pageNo(buffer);
    if (page === 1 && attempts++ === 0) throw new Error('429 rate limit');
    return `page ${page}`;
  });
  const result = await extractPdfOcrBatches(await pdf3());
  expect(result.text).toBe('page 1\n\npage 2\n\npage 3');
  expect(attempts).toBe(2);
});
