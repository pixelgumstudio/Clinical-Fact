jest.mock('../services/ai.service.ts', () => ({ __esModule: true, default: { searchWebWithin: jest.fn(), chatWithGroundingStream: jest.fn(), chatStream: jest.fn(), chat: jest.fn() } }));
jest.mock('../services/embedding.vertexai.service', () => ({ __esModule: true, default: { generateQueryEmbedding: jest.fn().mockResolvedValue([1]), generateEmbeddings: jest.fn() } }));
jest.mock('../services/vectorDb.service', () => ({ __esModule: true, default: { searchSimilar: jest.fn().mockResolvedValue([]), storeEmbeddings: jest.fn() } }));
jest.mock('../services/europePmc.service', () => ({ __esModule: true, default: { search: jest.fn().mockResolvedValue([]) } }));
jest.mock('../services/semanticScholar.service', () => ({ __esModule: true, default: { search: jest.fn().mockResolvedValue([]) } }));
jest.mock('../services/pubmed.service', () => ({ __esModule: true, default: { search: jest.fn().mockResolvedValue([]) } }));
jest.mock('../services/openFda.service', () => ({ __esModule: true, default: { search: jest.fn().mockResolvedValue([]) } }));
jest.mock('../services/chatImages.service', () => ({ __esModule: true, default: { find: jest.fn().mockResolvedValue([]) } }));

import chatService from '../services/chat.service';
import vectorDb from '../services/vectorDb.service';
import embedding from '../services/embedding.vertexai.service';
const aiService = require('../services/ai.service.ts').default;
import europePmc from '../services/europePmc.service';
import semanticScholar from '../services/semanticScholar.service';
import pubmed from '../services/pubmed.service';
import openFda from '../services/openFda.service';
import chatImages from '../services/chatImages.service';

beforeEach(() => {
  (aiService as any).searchWebWithin = jest.fn().mockResolvedValue([]);
  (aiService as any).chatWithGroundingStream = jest.fn().mockResolvedValue({
    stream: (async function* () { yield 'Answer'; })(), groundingSources: [],
  });
  for (const service of [europePmc, semanticScholar, pubmed, openFda]) (service.search as jest.Mock).mockResolvedValue([]);
  (chatImages.find as jest.Mock).mockResolvedValue([]);
});

test('summarizes the newly uploaded document and searches using its title', async () => {
  const events = [];
  for await (const event of chatService.chatMedicalLiveStream('Summarize the attached document and find relevant sources.', [], undefined, undefined, [], 'en', undefined, {
    sourceContent: 'Old document content', currentAttachmentContent: 'New diabetes document content', currentAttachmentTitle: 'Diabetes guide.pdf',
  })) events.push(event);
  const prompt = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][1];
  expect(prompt).toContain('New diabetes document content');
  expect(prompt).not.toContain('Old document content');
  expect(europePmc.search).toHaveBeenCalledWith('Diabetes guide', 5, undefined);
  expect(events[0]).toMatchObject({ type: 'metadata', metadata: { sources: [{ type: 'attached', title: 'Diabetes guide.pdf' }] } });
});

test('searches the current question rather than the previous conversation', async () => {
  for await (const _ of chatService.chatMedicalLiveStream('What causes asthma?', [{ role: 'user', content: 'What is diabetes?' }], undefined, undefined, [], 'en')) { /* consume */ }
  expect(europePmc.search).toHaveBeenCalledWith('What causes asthma?', 5, undefined);
  expect((aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][0].at(-1).content).toBe('What causes asthma?');
});


test('includes batches from both ends of a long uploaded document in the answer context', async () => {
  (aiService.chat as jest.Mock).mockImplementation(async (messages: any[]) => `summary ${messages[0].content[0]}`);
  const source = 'A'.repeat(8000) + 'B'.repeat(8000);
  for await (const _ of chatService.chatMedicalLiveStream('Summarize the attached document', [], undefined, undefined, [], 'en', undefined, {
    currentAttachmentContent: source, currentAttachmentTitle: 'Guide.pdf',
  })) { /* consume */ }
  const prompt = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][1];
  expect(prompt).toContain('summary A');
  expect(prompt).toContain('summary B');
  expect(prompt).toContain('covering every section');
});

test('uses the selected previous document for a later summary request', async () => {
  (aiService.chat as jest.Mock).mockImplementation(async (messages: any[]) => `summary ${messages[0].content[0]}`);
  for await (const _ of chatService.chatMedicalLiveStream('Summarize this document', [], undefined, undefined, [], 'en', undefined, {
    sourceContent: 'Old source', documentForSummaryContent: 'A'.repeat(8000) + 'B'.repeat(8000), documentForSummaryTitle: 'Latest.pdf',
  })) { /* consume */ }
  const prompt = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][1];
  expect(prompt).toContain('summary A');
  expect(prompt).toContain('summary B');
  expect(prompt).not.toContain('Old source');
});

test('a document-only summary does not call internet sources', async () => {
  for await (const _ of chatService.chatMedicalLiveStream('Summarize the attached document.', [], undefined, undefined, [], 'en', undefined, {
    currentAttachmentContent: 'The document describes asthma.', includeInternetSources: false,
  })) { /* consume */ }
  expect(aiService.searchWebWithin).not.toHaveBeenCalled();
  expect(europePmc.search).not.toHaveBeenCalled();
  expect(chatImages.find).not.toHaveBeenCalled();
});

test('a specific question uses relevant document passages and conversation without batch summarizing', async () => {
  const history = [{ role: 'user' as const, content: 'How is asthma treated?' }, { role: 'assistant' as const, content: 'Treatment includes inhalers.' }];
  const text = 'unrelated '.repeat(900) + 'Asthma inhaler dosage: use twice daily.' + ' other '.repeat(400);
  for await (const _ of chatService.chatMedicalLiveStream('What does it say about inhaler dosage?', history, undefined, undefined, [], 'en', undefined, {
    currentAttachmentContent: text, currentAttachmentTitle: 'guide.pdf',
  })) { /* consume */ }
  const [messages, prompt] = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0];
  expect(prompt).toContain('Asthma inhaler dosage');
  expect(prompt).toContain('Do not generate an unsolicited full summary');
  expect(messages).toEqual([...history, { role: 'user', content: 'What does it say about inhaler dosage?' }]);
  expect(aiService.chat).not.toHaveBeenCalled();
});

test('a document in an ongoing conversation uses the earlier question for passage selection', async () => {
  const history = [{ role: 'user' as const, content: 'Discuss insulin safety.' }];
  const text = 'unrelated '.repeat(900) + 'Insulin safety requires careful monitoring.' + ' other '.repeat(400);
  for await (const _ of chatService.chatMedicalLiveStream('Use the attached document in the context of our conversation.', history, undefined, undefined, [], 'en', undefined, {
    currentAttachmentContent: text, includeInternetSources: false,
  })) { /* consume */ }
  const prompt = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][1];
  expect(prompt).toContain('Insulin safety requires careful monitoring');
  expect(aiService.chat).not.toHaveBeenCalled();
});

test('a follow-up can use relevant stored passages while indexing is unavailable', async () => {
  const text = 'unrelated '.repeat(900) + 'Insulin dosage is 5 units.' + ' other '.repeat(400);
  for await (const _ of chatService.chatMedicalLiveStream('What is the insulin dosage?', [], undefined, 'session', [], 'en', undefined, {
    sourceContent: text, searchSession: false,
  })) { /* consume */ }
  const prompt = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][1];
  expect(prompt).toContain('Insulin dosage is 5 units.');
});

test('document-only chat summarizes sections past the old 100,000-character cutoff', async () => {
  const source = 'A'.repeat(104000) + 'Z'.repeat(8000);
  (aiService.chat as jest.Mock).mockImplementation(async (messages: any[]) => `summary-${messages[0].content[0]}`);
  (aiService.chatStream as jest.Mock).mockImplementation(async function* () { yield 'Answer'; });
  for await (const _ of chatService.chatStream('session', 'Summarize the attached document', [], false, 'en', undefined, {
    sourceContent: source, forceStoredText: true,
  })) { /* consume */ }
  const prompt = (aiService.chatStream as jest.Mock).mock.calls.at(-1)[1];
  expect(prompt).toContain('summary-A');
  expect(prompt).toContain('summary-Z');
  expect((aiService.chat as jest.Mock).mock.calls.some((args: any[]) => args[0][0].content.includes('Z'.repeat(8000)))).toBe(true);
});

test('a newly uploaded PDF returns the actual page and excerpt used for a question', async () => {
  const events = [];
  for await (const event of chatService.chatMedicalLiveStream('What does it say about insulin?', [], undefined, undefined, [], 'en', undefined, {
    currentAttachmentContent: 'cover\nInsulin needs careful monitoring', currentAttachmentTitle: 'guide.pdf',
    currentAttachmentFileId: 'file-1', currentAttachmentPages: ['Cover', 'Insulin needs careful monitoring'], includeInternetSources: false,
  })) events.push(event);
  expect(events[0]).toMatchObject({ metadata: { sources: [expect.objectContaining({ page: 2, fileId: 'file-1', excerpt: 'Insulin needs careful monitoring' })] } });
  expect((aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][1]).toContain('guide.pdf, page 2');
});

test('a retrieved PDF chunk keeps its original file and page in citations', async () => {
  (vectorDb.searchSimilar as jest.Mock).mockResolvedValue([{ text: 'Page five finding', score: 0.9, metadata: { fileId: 'file-1', page: 5, fileName: 'guide.pdf' } }]);
  const events = [];
  for await (const event of chatService.chatMedicalLiveStream('What finding?', [], undefined, 'session', [], 'en', undefined, { searchSession: true, includeInternetSources: false })) events.push(event);
  expect(events[0]).toMatchObject({ metadata: { sources: [expect.objectContaining({ page: 5, fileId: 'file-1', title: 'guide.pdf', excerpt: 'Page five finding' })] } });
});

test('indexing keeps chunks within their PDF page, including blank pages', async () => {
  (embedding.generateEmbeddings as jest.Mock).mockImplementation(async (chunks: string[]) => chunks.map(() => [1]));
  (vectorDb.storeEmbeddings as jest.Mock).mockResolvedValue(undefined);
  await chatService.embedDocument('legacy text', 'session', { fileId: 'file-1' }, undefined, ['First page content', '', 'Third page content']);
  const [, chunks, , metadata, pageMetadata] = (vectorDb.storeEmbeddings as jest.Mock).mock.calls[0];
  expect(chunks).toEqual(['First page content', 'Third page content']);
  expect(metadata.fileId).toBe('file-1');
  expect(pageMetadata).toEqual([{ page: 1 }, { page: 3 }]);
});

test('medical follow-up uses all attached sources when indexing is unavailable', async () => {
  const events = [];
  for await (const event of chatService.chatMedicalLiveStream('How should insulin be monitored?', [], undefined, 'session', [], 'en', undefined, {
    searchSession: false, includeInternetSources: false,
    fallbackSources: [
      { title: 'Safety.pdf', text: 'Insulin monitoring requires checking glucose.', fileId: 'file-1', pageTexts: ['Insulin monitoring requires checking glucose.'] },
      { title: 'Checklist', text: 'Review insulin administration records.' },
    ],
  })) events.push(event);
  const prompt = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][1];
  expect(prompt).toContain('Insulin monitoring requires checking glucose.');
  expect(prompt).toContain('Review insulin administration records.');
  expect(events[0]).toMatchObject({ metadata: { sources: [expect.objectContaining({ title: 'Safety.pdf', page: 1 }), expect.objectContaining({ title: 'Checklist' })] } });
});

test('document follow-up uses original and attached text without waiting for indexing', async () => {
  (aiService.chatStream as jest.Mock).mockImplementation(async function* () { yield 'Answer'; });
  const events = [];
  for await (const event of chatService.chatStream('session', 'How is insulin monitored?', [], false, 'en', undefined, {
    sourceContent: 'Original document about diabetes.', hasAttachedSources: true, forceStoredText: true,
    fallbackSources: [{ title: 'Safety.pdf', text: 'Insulin monitoring requires checking glucose.', fileId: 'file-1', pageTexts: ['Insulin monitoring requires checking glucose.'] }],
  })) events.push(event);
  const prompt = (aiService.chatStream as jest.Mock).mock.calls[0][1];
  expect(prompt).toContain('Original document about diabetes.');
  expect(prompt).toContain('Insulin monitoring requires checking glucose.');
  expect(events[0]).toMatchObject({ metadata: { sources: [expect.objectContaining({ title: 'Original document' }), expect.objectContaining({ title: 'Safety.pdf', page: 1 })] } });
});

test('does not silently answer from incomplete sources if retrieval fails', async () => {
  const run = async () => { for await (const _ of chatService.chatMedicalLiveStream('What does it say?', [], undefined, 'session', [], 'en', undefined, { searchSession: false, fallbackIncomplete: true })) { /* consume */ } };
  await expect(run()).rejects.toThrow(/attached source is temporarily unavailable/i);
});

test('a short attached PDF includes every nonblank page without a vector lookup', async () => {
  const pages = ['First finding', '', 'Last finding'];
  const events = [];
  for await (const event of chatService.chatMedicalLiveStream('Explain the findings', [], undefined, 'session', [], 'en', undefined, {
    searchSession: true, fallbackSources: [{ title: 'Report.pdf', text: pages.join('\n'), fileId: 'f1', pageTexts: pages }],
  })) events.push(event);
  expect(embedding.generateQueryEmbedding).not.toHaveBeenCalled();
  expect(vectorDb.searchSimilar).not.toHaveBeenCalled();
  expect(europePmc.search).toHaveBeenCalled();
  expect(events[0]).toMatchObject({ metadata: { sources: [
    { fileId: 'f1', page: 1, excerpt: 'First finding' },
    { fileId: 'f1', page: 3, excerpt: 'Last finding' },
  ] } });
});

test('a longer PDF still uses indexed retrieval', async () => {
  (vectorDb.searchSimilar as jest.Mock).mockResolvedValue([]);
  const text = 'A'.repeat(7000);
  for await (const _ of chatService.chatMedicalLiveStream('Explain the findings', [], undefined, 'session', [], 'en', undefined, {
    searchSession: true, fallbackSources: [{ title: 'Report.pdf', text, fileId: 'f1', pageTexts: [text] }],
  })) { /* consume */ }
  expect(vectorDb.searchSimilar).toHaveBeenCalled();
});

test('a document-only quote lookup can cite the last page beyond the normal search context limit', async () => {
  const pages = ['a'.repeat(6500), '', 'b'.repeat(6500) + ' Last page marker.'];
  const events = [];
  for await (const event of chatService.chatMedicalLiveStream('Quote one phrase verbatim.', [], undefined, 'session', [], 'en', undefined, {
    searchSession: true, includeInternetSources: false,
    fallbackSources: [{ title: 'Guide.pdf', fileId: 'f1', text: pages.join('\n'), pageTexts: pages }],
  })) events.push(event);
  expect(embedding.generateQueryEmbedding).not.toHaveBeenCalled();
  expect(events[0]).toMatchObject({ metadata: { sources: [{ page: 1 }, { page: 3 }] } });
  const [, prompt, , , verbatimLookup] = (aiService.chatWithGroundingStream as jest.Mock).mock.calls[0];
  expect(prompt).toContain('Last page marker.');
  expect(verbatimLookup).toBe(true);
});

test('a request to explain a quotation keeps normal reasoning', async () => {
  for await (const _ of chatService.chatMedicalLiveStream('Quote the PDF and explain why.', [], undefined, 'session', [], 'en', undefined, {
    includeInternetSources: false, fallbackSources: [{ title: 'Guide.pdf', fileId: 'f1', text: 'Material', pageTexts: ['Material'] }],
  })) { /* consume */ }
  expect((aiService.chatWithGroundingStream as jest.Mock).mock.calls[0][4]).toBe(false);
});

test.each([
  ['Quote one phrase from the attached PDF.', false],
  ['Quote the attached PDF and compare it with current guidelines.', true],
  ['Quote the uploaded file and find external sources.', true],
  ['Explain evaluation in the attached PDF.', true],
])('chooses sources for the mobile follow-up "%s"', async (question, externalSearch) => {
  for await (const _ of chatService.chatMedicalLiveStream(question, [], undefined, 'session', [], 'en', undefined, {
    includeInternetSources: true, fallbackSources: [{ title: 'Guide.pdf', fileId: 'f1', text: 'Material', pageTexts: ['Material'] }],
  })) { /* consume */ }
  expect((europePmc.search as jest.Mock).mock.calls.length > 0).toBe(externalSearch);
});
