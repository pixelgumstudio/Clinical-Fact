import { performance } from 'perf_hooks';
import { RecursiveCharacterTextSplitter } from 'langchain/text_splitter';
import embeddingService from './embedding.vertexai.service';
import vectorDbService from './vectorDb.service';
import aiService from './ai.service';
import europePmcService, { EuropePmcResult, EuropePmcFilters } from './europePmc.service';
import semanticScholarService from './semanticScholar.service';
import pubmedService from './pubmed.service';
import { WikimediaImageResult } from './wikimediaImageSearch.service';
import chatImagesService from './chatImages.service';
import openFdaService from './openFda.service';
import { languageInstruction as buildLanguageInstruction } from '../utils/language';
import { summarizeDocumentInBatches } from './documentSummary.service';

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * One unified, sequentially-numbered citation — attached document chunks, literature results,
 * and FDA drug labels all share this shape and one running `index`, matching exactly the [n]
 * numbers the AI is instructed to cite inline (see the context-block loop in chatMedicalLiveStream).
 * Type-specific fields are optional and only populated for their own `type`.
 */
export interface MedicalCitation {
  index: number;
  type: 'attached' | 'literature' | 'drug_label';
  title: string;
  fileId?: string;
  page?: number;
  excerpt?: string;
  // literature only
  authors?: string;
  journal?: string;
  year?: string;
  doi?: string;
  abstract?: string;
  provider?: string;
  // drug_label only
  brandName?: string;
  genericName?: string;
  indications?: string;
  dosage?: string;
  warnings?: string;
  interactions?: string;
}

/** Emitted first (after retrieval, before generation starts) so the client can render
 *  citations/images alongside the streamed answer instead of waiting for it to finish. */
export interface ChatStreamMetadata {
  sources: Array<{
    text: string;
    score: number;
    title?: string;
    sourceType?: string;
    url?: string;
  }> | MedicalCitation[];
  images?: WikimediaImageResult[];
  groundingSources?: { uri: string; title: string }[];
}

export type ChatStreamEvent =
  | { type: 'metadata'; metadata: ChatStreamMetadata }
  | { type: 'chunk'; text: string };

/** EuropePmcFilters plus which of the two additional literature APIs to include — Europe PMC
 *  itself always runs (same as before); these two are ADDED alongside it, each independently
 *  toggleable, and merged+deduped into one citation list. Both default on when unset. */
export interface MedicalSearchFilters extends EuropePmcFilters {
  sources?: {
    semanticScholar?: boolean;
    pubmed?: boolean;
    openFda?: boolean;
  };
}

/**
 * Questions about the document as a whole ("summarize this note", "what is this about") need all of it,
 * not the few passages most similar to the question.
 */
// How long a live medical answer waits for outside sources (literature APIs, drug labels, web search).
// They run in parallel and the slowest used to set the pace; anything later than this is skipped.
const SOURCES_BUDGET_MS = Number(process.env.CHAT_SOURCES_BUDGET_MS) || 2500;
const ATTACHED_BUDGET_MS = 10000;

export const WHOLE_DOCUMENT_INTENT =
  /\b(summari[sz]e|summary|overview|outline|key (points|takeaways|ideas|concepts)|main (points|ideas|topics)|tl;?dr|recap|what('?s| is) (this|the) (note|document|file|pdf|lecture|material|text) (about|covering)|explain (this|the) (whole |entire )?(note|document|file|pdf|lecture|material))\b/i;
/** Pick relevant passages without waiting for a newly attached document to be indexed. */
export function selectDocumentExcerpts(text: string, query: string, maxChars = 7000): string {
  if (text.length <= maxChars) return text;
  const ignored = new Set(['attached', 'document', 'conversation', 'context', 'about', 'using', 'with', 'what', 'from', 'this', 'that', 'have', 'your', 'does', 'please']);
  const terms = [...new Set((query.toLocaleLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []).filter(word => !ignored.has(word)))];
  const chunks: { index: number; text: string; score: number }[] = [];
  for (let i = 0; i < text.length; i += 1400) {
    const part = text.slice(i, i + 1400);
    const lower = part.toLocaleLowerCase();
    chunks.push({ index: i, text: part, score: terms.reduce((score, word) => score + (lower.includes(word) ? 1 : 0), 0) });
  }
  return chunks.sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, Math.max(1, Math.floor(maxChars / 1400)))
    .sort((a, b) => a.index - b.index).map(chunk => chunk.text).join('\n…\n');
}

/** Pick page-scoped excerpts; page numbers are tied to extraction, never inferred by the model. */
export function selectPageExcerpts(pages: string[], query: string, limit = 5): Array<{ page: number; text: string }> {
  const terms = [...new Set((query.toLocaleLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])
    .filter(word => !['attached', 'document', 'conversation', 'context', 'about', 'using', 'with', 'what', 'from', 'this', 'that', 'have', 'your', 'does', 'please'].includes(word)))];
  const ranked = pages.map((text, index) => ({ page: index + 1, text, score: terms.reduce((n, word) => n + (text.toLocaleLowerCase().includes(word) ? 1 : 0), 0) }))
    .filter(item => item.text.trim()).sort((a, b) => b.score - a.score || a.page - b.page);
  // If some pages match, avoid presenting unrelated pages as evidence.
  return (ranked[0]?.score ? ranked.filter(item => item.score > 0) : ranked).slice(0, limit)
    .map(({ page, text }) => ({ page, text: selectDocumentExcerpts(text, query, 1400) }));
}

export interface FallbackChatSource {
  title: string;
  text: string;
  fileId?: string;
  pageTexts?: string[];
}

/** Bounded source excerpts keep chat usable when vector indexing or retrieval is unavailable. */
function fallbackSourceContext(sources: FallbackChatSource[], query: string, startIndex = 0): { context: string; citations: MedicalCitation[] } {
  const usable = sources.filter(source => source.text.trim());
  const perSource = Math.max(200, Math.floor(7000 / Math.max(1, usable.length)));
  const citations: MedicalCitation[] = [];
  const blocks = usable.map((source, i) => {
    const selected = source.fileId && source.pageTexts?.length ? selectPageExcerpts(source.pageTexts, query, 1)[0] : undefined;
    const excerpt = (selected?.text || selectDocumentExcerpts(source.text, query, perSource)).slice(0, perSource);
    citations.push({ index: startIndex + i + 1, type: 'attached', title: source.title,
      ...(selected && source.fileId ? { fileId: source.fileId, page: selected.page, excerpt } : {}) });
    return `[${startIndex + i + 1}] ${source.title}${selected ? `, page ${selected.page}` : ''}\n${excerpt}`;
  });
  return { context: blocks.join('\n\n---\n\n'), citations };
}

class ChatService {
  /**
   * Embed document for RAG chat
   */
  async embedDocument(
    documentText: string,
    sessionId: string,
    metadata: any = {},
    /** Percent done (0-100), reported as chunks are embedded; stays below 100 until stored. */
    onProgress?: (percent: number) => void,
    pageTexts?: string[]
  ): Promise<{
    chunksCount: number;
    sessionId: string;
  }> {
    try {
      console.log(`📄 Embedding document for session ${sessionId}...`);

      // Split document into larger chunks for better semantic coherence
      const textSplitter = new RecursiveCharacterTextSplitter({
        chunkSize: 1500, // Increased from 1000 for better context
        chunkOverlap: 300, // Increased from 200 for better continuity
        separators: ['\n\n', '\n', '. ', ' ', ''],
      });

      const chunks: string[] = [];
      const chunkMetadata: Array<Record<string, unknown>> = [];
      if (pageTexts?.length && metadata.fileId) {
        for (let index = 0; index < pageTexts.length; index++) {
          const pageChunks = await textSplitter.splitText(pageTexts[index] || '');
          for (const chunk of pageChunks) {
            chunks.push(chunk);
            chunkMetadata.push({ page: index + 1 });
          }
        }
      } else {
        chunks.push(...await textSplitter.splitText(documentText));
      }
      console.log(`✂️ Split document into ${chunks.length} chunks (1500 char size, 300 overlap)`);

      // Generate embeddings for all chunks
      const embeddings = await embeddingService.generateEmbeddings(chunks, (done, total) =>
        onProgress?.(Math.min(95, Math.round((done / total) * 95)))
      );
      console.log(`✅ Generated ${embeddings.length} embeddings`);

      // Store in vector database
      await vectorDbService.storeEmbeddings(sessionId, chunks, embeddings, metadata, chunkMetadata);

      return {
        chunksCount: chunks.length,
        sessionId,
      };
    } catch (error: any) {
      console.error('❌ Error embedding document:', error);
      throw new Error(`Document embedding failed: ${error.message}`);
    }
  }

  /**
   * Similarity search over the session's indexed chunks, returned as a numbered context block.
   * Null when nothing matched. Throws if embedding or the vector database fails.
   */
  private async retrieveLocalContext(
    sessionId: string,
    userMessage: string,
    retrievalStartedAt: number
  ): Promise<{ context: string; count: number; sources: MedicalCitation[] } | null> {
    // Generate embedding for user question
    const queryEmbedding = await embeddingService.generateQueryEmbedding(userMessage);

    // Search for relevant chunks in vector database with improved thresholds
    // Retrieve top 10 chunks with lower similarity threshold for better recall
    let relevantChunks = await vectorDbService.searchSimilar(
      queryEmbedding,
      sessionId,
      10, // Increased from 5 to get more context
      0.15 // Lowered from 0.25 for better recall (more lenient matching)
    );

    if (relevantChunks.length === 0) {
      // Fallback: Try with even lower threshold
      const fallbackChunks = await vectorDbService.searchSimilar(
        queryEmbedding,
        sessionId,
        5,
        0.05 // Very low threshold as fallback
      );

      if (fallbackChunks.length === 0) {
        console.log(`⏱️ Vector retrieval duration (no matches): ${(performance.now() - retrievalStartedAt).toFixed(0)}ms`);
        return null;
      }

      // Use fallback chunks if found
      relevantChunks = [...relevantChunks, ...fallbackChunks];
    }

    console.log(`⏱️ Vector retrieval duration: ${(performance.now() - retrievalStartedAt).toFixed(0)}ms`);

    // Filter chunks by quality and remove duplicates
    const uniqueChunks = relevantChunks
      .filter(chunk => chunk.score && chunk.score > 0.05)
      .filter((chunk, index, self) =>
        index === self.findIndex(c => c.text.substring(0, 100) === chunk.text.substring(0, 100))
      );

    const contextChunks = uniqueChunks.slice(0, 8);

    // Build numbered context from local chunks only
    const context = contextChunks
      .map((chunk, i) => {
        // Use note title if available, otherwise generate smart fallback
        let title = chunk.metadata?.noteTitle || chunk.metadata?.title;
        if (!title) {
          // Generate context-aware title based on available metadata
          const sourceType = chunk.metadata?.sourceType || 'text';
          title = `${sourceType.charAt(0).toUpperCase() + sourceType.slice(1)} Passage ${i + 1}`;
        }
        const sourceType = chunk.metadata?.sourceType ? ` [${chunk.metadata.sourceType}]` : '';
        return `[${i + 1}] "${title}"${sourceType} (Relevance: ${(chunk.score * 100).toFixed(0)}%)\n${this.truncateText(chunk.text, 800)}`;
      })
      .join('\n\n---\n\n');

    const sources: MedicalCitation[] = contextChunks.flatMap((chunk, i) =>
      typeof chunk.metadata?.fileId === 'string' && Number.isInteger(chunk.metadata?.page)
        ? [{ index: i + 1, type: 'attached' as const, title: chunk.metadata.fileName || chunk.metadata.attachedTitle || 'Attached document', fileId: chunk.metadata.fileId, page: chunk.metadata.page, excerpt: this.truncateText(chunk.text, 800) }]
        : []);
    return { context, count: uniqueChunks.length, sources };
  }

  /**
   * Chat with document using RAG — streaming. Yields one `metadata` event (after retrieval,
   * before generation starts), then one `chunk` event per text delta from the LLM. The caller
   * is responsible for accumulating `chunk` text for persistence (see chat.controller.ts).
   */
  async *chatStream(
    sessionId: string,
    userMessage: string,
    chatHistory: ChatMessage[] = [],
    deepResearch = false,
    language = 'en',
    signal?: AbortSignal,
    options: {
      /** The session's stored document text. */
      sourceContent?: string;
      fallbackSources?: FallbackChatSource[];
      fallbackIncomplete?: boolean;
      /** More documents were attached later; the stored text covers only the first, so it isn't used. */
      hasAttachedSources?: boolean;
      /** Answer from the stored text (indexing not finished). */
      forceStoredText?: boolean;
    } = {}
  ): AsyncGenerator<ChatStreamEvent, void, unknown> {
    console.log(`💬 Streaming chat message for session ${sessionId}...`);

    const retrievalStartedAt = performance.now();

    // Summaries process every section; targeted questions use retrieval or bounded relevant excerpts.
    const sourceText = (options.sourceContent || '').trim();
    const fallbackSources: FallbackChatSource[] = [
      ...(sourceText ? [{ title: 'Original document', text: sourceText }] : []),
      ...(options.fallbackSources || []),
    ];
    const canUseStoredText = sourceText.length > 0 && !options.hasAttachedSources;
    const fallback = () => {
      if (options.fallbackIncomplete) throw new Error('An attached source is temporarily unavailable. Please try again or attach it again.');
      return fallbackSourceContext(fallbackSources, userMessage);
    };
    let context = '';
    let chunkCount = 0;
    let documentSources: MedicalCitation[] = [];

    if (canUseStoredText && WHOLE_DOCUMENT_INTENT.test(userMessage)) {
      context = await summarizeDocumentInBatches(sourceText, language, signal);
      console.log('📖 Answering from section summaries of the complete extracted document');
    } else if (fallbackSources.length && options.forceStoredText) {
      const result = fallback(); context = result.context; documentSources = result.citations;
    } else {
      let local: { context: string; count: number; sources: MedicalCitation[] } | null = null;
      try {
        local = await this.retrieveLocalContext(sessionId, userMessage, retrievalStartedAt);
      } catch (error: any) {
        if (!fallbackSources.length) throw error;
        // e.g. the embedding quota is exhausted or the vector database is down — the document text
        // is stored on the session, so the chat can still answer from it.
        console.warn(`⚠️ Document retrieval failed (${error.message}) — answering from the stored document text instead`);
        const result = fallback(); context = result.context; documentSources = result.citations;
      }

      if (local) {
        context = local.context;
        chunkCount = local.count;
        documentSources = local.sources;
      } else if (!context) {
        if (fallbackSources.length) {
          const result = fallback(); context = result.context; documentSources = result.citations;
        } else {
          yield { type: 'metadata', metadata: { sources: [] } };
          yield {
            type: 'chunk',
            text: "I couldn't find relevant information in this document to answer your question. Could you rephrase your question or ask about something else in the document?",
          };
          return;
        }
      }
    }

    // Matches the same targetLanguage convention already used by quiz/flashcard generation
    // (see quizGeneration.service.ts) — 'en' needs no instruction since it's the model's default.
    // Spelled out as a full name ("French") rather than the raw code ("fr") and phrased as a
    // standalone directive — a bare code tacked onto the end of an English-heavy prompt is easy
    // for the model to under-weight against all the English source material above it.
    const languageInstruction = `\n\n${buildLanguageInstruction(language, 'your entire response')}`;

    const systemInstruction = deepResearch
      ? `You are Clinical Fact, a medical reference AI tutor for nursing and medical students. You have access to live web search results — use them to find up-to-date information to supplement the user's local study material.

FORMAT YOUR ANSWER AS HTML:
- Use <p>, <b>, <h3>, <ul><li>, <ol><li>, <strong>
- Plain text only for math and chemistry — NEVER LaTeX or dollar signs ($...$, ^{}, _{}). Write ions and formulas with Unicode characters (Na⁺, K⁺, Ca²⁺, Mg²⁺, Cl⁻, HCO₃⁻, H₂O, CO₂, O₂) and symbols as real characters (≥ ≤ → ± × °), not HTML entities. If a character has no Unicode form, use <sup> or <sub>.

CRITICAL INSTRUCTIONS:
- Do NOT use inline citations (e.g., do not write "[1]", "[2]", or "(Source)").
- Do NOT output a bibliography, reference list, or "Sources" section at the end of your response.
- Do NOT output any markdown links for web search results.
- Do NOT write out image URLs or tell the user to open a link for an image — this chat has no image search feature, so any such link would be fabricated. If asked to show/fetch an image, just answer the underlying question in text and don't mention images at all.
- Weave the information naturally into your HTML answer without explicitly referencing where you got it from.

Answer in simple, conversational language. Combine web search and local material. Use examples and analogies.

Local study material:
${context}${languageInstruction}`: `You are Clinical Fact, a medical reference AI tutor for nursing and medical students. Explain things naturally, like you're talking to a friend — warm and conversational, not stiff or robotic.

FORMAT YOUR ANSWER AS HTML:
- Use <p>, <b>, <h3>, <ul><li>, <ol><li>, <strong>
- Plain text only for math and chemistry — NEVER LaTeX or dollar signs ($...$, ^{}, _{}). Write ions and formulas with Unicode characters (Na⁺, K⁺, Ca²⁺, Mg²⁺, Cl⁻, HCO₃⁻, H₂O, CO₂, O₂) and symbols as real characters (≥ ≤ → ± × °), not HTML entities. If a character has no Unicode form, use <sup> or <sub>.

How to answer:
- Answer from the material below — the user brought this document into the conversation and turned outside medical search off, so what they get back must come from it
- Use simple, everyday language; break complex ideas into pieces and use examples and analogies. You may use your general knowledge to EXPLAIN what the document says (define a term it uses, clarify a mechanism it mentions), but do not add facts, figures, doses or recommendations that the document does not contain
- If the document does not cover the question, say so plainly in one sentence (for example "Your document doesn't cover this.") and tell the user they can turn on "Search medical literature" in the + menu to get cited answers from medical sources. Do not answer from general knowledge instead
- When the document covers part of the question, answer that part fully and say which part it doesn't cover
- Do NOT use inline citations (e.g., do not write "[1]", "[2]", or "(Source)").
- Do NOT output a bibliography, reference list, or "Sources" section at the end of your response.
- Do NOT write out image URLs or tell the user to open a link for an image — this chat has no image search feature, so any such link would be fabricated. If asked to show/fetch an image, just answer the underlying question in text and don't mention images at all.

Material to answer from:
${context}${languageInstruction}`;

    const MAX_HISTORY_MESSAGES = 6;
    const messages = [
      ...chatHistory.slice(-MAX_HISTORY_MESSAGES),
      { role: 'user' as const, content: userMessage },
    ];

    // Expose only page references whose provenance was stored with an indexed chunk.
    yield { type: 'metadata', metadata: { sources: documentSources } };

    const upstream = deepResearch
      ? await aiService.chatWithSearchStream(messages, systemInstruction, signal)
      : aiService.chatStream(messages, systemInstruction, signal);

    for await (const piece of upstream) {
      yield { type: 'chunk', text: piece };
    }

    console.log(`✅ Finished streaming chat response using ${chunkCount} local chunks${deepResearch ? ' + live web search' : ''}`);
  }

  /**
   * Chat using live medical literature (Europe PMC) and clinical images (Wikimedia Commons)
   * instead of the local Qdrant document store — unless the session has attached sources
   * (see chatController.attachSourceToSession), in which case their embedded chunks are
   * retrieved from Qdrant and merged into the same numbered citation list alongside the
   * live literature results. Streaming: yields one `metadata` event (citations/images/grounding
   * sources — all known before generation starts) then one `chunk` event per text delta.
   */
  async *chatMedicalLiveStream(
    userQuery: string,
    history: ChatMessage[] = [],
    filters?: MedicalSearchFilters,
    sessionId?: string,
    excludeImageUrls: string[] = [],
    language = 'en',
    signal?: AbortSignal,
    options: {
      /** Look for this session's own indexed material (attached/uploaded documents). Skipped for a
       *  plain medical chat with nothing attached, which saves an embedding call and a vector search. */
      searchSession?: boolean;
      sourceContent?: string;
      fallbackSources?: FallbackChatSource[];
      fallbackIncomplete?: boolean;
      currentAttachmentContent?: string;
      currentAttachmentTitle?: string;
      currentAttachmentPages?: string[];
      currentAttachmentFileId?: string;
      documentForSummaryContent?: string;
      documentForSummaryTitle?: string;
      includeInternetSources?: boolean;
    } = {}
  ): AsyncGenerator<ChatStreamEvent, void, unknown> {
    console.log(`🩺 Streaming live medical chat for query: "${userQuery}"...`);

    const retrievalStartedAt = performance.now();

    // The answer waits for the sources, but only so long: literature APIs and web search each take
    // 1–6 seconds and used to be waited for one after another. They now all start together and
    // whatever hasn't arrived within the budget is left out — the model answers from its own
    // knowledge, which is the foundation anyway (see the prompt below).
    const withinBudget = <T>(promise: Promise<T>, fallback: T, ms = SOURCES_BUDGET_MS): Promise<T> =>
      Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
    const summaryRequest = /^(summari[sz]e|give me a summary of) the attached document/i.test(userQuery);
    // Search with the document title rather than sending its raw contents to public search providers.
    const searchQuery = summaryRequest && options.currentAttachmentTitle
      ? options.currentAttachmentTitle.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 120) : userQuery;
    const requestsQuotation = /\b(?:quote|verbatim)\b/i.test(userQuery)
      && !/\b(?:explain|why|compare|interpret|recommend|diagnos\w*|dose|dosage|treat\w*)\b/i.test(userQuery);
    // Typed mobile follow-ups normally enable live search. A request for exact wording
    // from the uploaded file can be satisfied by that file alone.
    const requestsAttachedQuote = requestsQuotation && !!options.fallbackSources?.length
      && /\b(?:attached|uploaded)\b/i.test(userQuery) && /\b(?:pdf|document|file)\b/i.test(userQuery)
      && !/\b(?:also|and then|web|internet|online|external|literature|guidelines?|studies|pubmed|research|latest|verify|fact.check)\b/i.test(userQuery);
    const includeInternetSources = options.includeInternetSources !== false && !requestsAttachedQuote;
    const webPromise = includeInternetSources ? aiService.searchWebWithin(searchQuery, SOURCES_BUDGET_MS) : Promise.resolve([]);
    // A full summary is needed only when requested; specific questions can use relevant passages.
    const summaryDocument = WHOLE_DOCUMENT_INTENT.test(userQuery)
      ? (options.currentAttachmentContent || options.documentForSummaryContent || options.sourceContent)
      : undefined;
    const documentSummaryPromise = summaryDocument?.trim()
      ? summarizeDocumentInBatches(summaryDocument, language, signal)
      : Promise.resolve(undefined);

    // All pages of a short PDF fit in the prompt alongside the external references.
    const soleSource = options.fallbackSources?.length === 1 ? options.fallbackSources[0] : undefined;
    // A PDF-only turn has no external results competing for the prompt budget.
    const pageTextBudget = includeInternetSources ? 6000 : 16000;
    const directPages = !options.fallbackIncomplete && !summaryDocument && !options.currentAttachmentContent
      && !options.sourceContent?.trim() && soleSource?.fileId && soleSource.pageTexts?.length
      && soleSource.pageTexts.length <= 8 && soleSource.text.length <= pageTextBudget
      && soleSource.pageTexts.reduce((length, page) => length + page.length, 0) <= pageTextBudget
      && soleSource.pageTexts.some(page => page.trim())
      ? soleSource.pageTexts : undefined;

    const attachedChunksPromise = sessionId && !directPages && options.searchSession !== false
      ? (async () => {
          const queryEmbedding = await embeddingService.generateQueryEmbedding(userQuery);
          return vectorDbService.searchSimilar(queryEmbedding, sessionId, 5, 0.15);
        })()
      : Promise.resolve([]);

    // Europe PMC always runs (unchanged); Semantic Scholar and PubMed are ADDED alongside it,
    // each independently toggleable from the "+" attach sheet, defaulting on when unset.
    const includeSemanticScholar = filters?.sources?.semanticScholar !== false;
    const includePubMed = filters?.sources?.pubmed !== false;
    const includeOpenFda = filters?.sources?.openFda !== false;

    // Images are NOT part of the retrieval below: finding and vetting them takes several
    // seconds, so they start now, run alongside retrieval and the answer, and are delivered
    // afterwards in a second `metadata` event (the app overwrites the message's images from
    // each one). find() never rejects and has its own time limit; it is a no-op unless
    // CHAT_IMAGES_ENABLED=true.
    const imagesPromise = includeInternetSources ? chatImagesService.find(userQuery, excludeImageUrls) : Promise.resolve([]);

    const [europePmcSettled, semanticScholarSettled, pubmedSettled, attachedSettled, drugLabelsSettled, documentSummarySettled] = await Promise.allSettled([
      withinBudget(includeInternetSources ? europePmcService.search(searchQuery, 5, filters) : Promise.resolve([]), []),
      withinBudget(includeInternetSources && includeSemanticScholar ? semanticScholarService.search(searchQuery, 5) : Promise.resolve([]), []),
      withinBudget(includeInternetSources && includePubMed ? pubmedService.search(searchQuery, 5) : Promise.resolve([]), []),
      // The user's own material is the point of attaching it, so it gets a much longer allowance.
      withinBudget(attachedChunksPromise, [], ATTACHED_BUDGET_MS),
      withinBudget(includeInternetSources && includeOpenFda ? openFdaService.search(searchQuery, 3) : Promise.resolve([]), []),
      documentSummaryPromise,
    ]);
    if (documentSummarySettled.status === 'rejected') throw documentSummarySettled.reason;
    const webResults = await webPromise;

    console.log(`⏱️ Retrieval duration (literature + attached + drug labels): ${(performance.now() - retrievalStartedAt).toFixed(0)}ms`);

    const europePmcResults = europePmcSettled.status === 'fulfilled' ? europePmcSettled.value : [];
    const semanticScholarResults = semanticScholarSettled.status === 'fulfilled' ? semanticScholarSettled.value : [];
    const pubmedResults = pubmedSettled.status === 'fulfilled' ? pubmedSettled.value : [];
    const attachedChunks = attachedSettled.status === 'fulfilled' ? attachedSettled.value : [];
    if (options.fallbackIncomplete && attachedChunks.length === 0 && !summaryDocument) {
      throw new Error('An attached source is temporarily unavailable. Please try again or attach it again.');
    }
    const drugLabelResults = drugLabelsSettled.status === 'fulfilled' ? drugLabelsSettled.value : [];

    if (europePmcSettled.status === 'rejected') {
      console.error('❌ Europe PMC search failed:', europePmcSettled.reason);
    }
    if (semanticScholarSettled.status === 'rejected') {
      console.error('❌ Semantic Scholar search failed:', semanticScholarSettled.reason);
    }
    if (pubmedSettled.status === 'rejected') {
      console.error('❌ PubMed search failed:', pubmedSettled.reason);
    }
    if (attachedSettled.status === 'rejected') {
      console.error('❌ Attached-source retrieval failed:', attachedSettled.reason);
    }
    if (drugLabelsSettled.status === 'rejected') {
      console.error('❌ openFDA search failed:', drugLabelsSettled.reason);
    }

    // A paper indexed in more than one source (common — Europe PMC and PubMed both cover
    // MEDLINE) should only appear, and be cited, once. Dedup by DOI where available, falling
    // back to a normalized title; re-numbered sequentially afterward for the citation list.
    const literatureResults = this.mergeLiteratureResults(europePmcResults, semanticScholarResults, pubmedResults);

    // Attached-document chunks are numbered first, then literature results, then FDA drug
    // labels continue the sequence — one unified citation list regardless of where a source
    // came from. Built in a single pass so the numbers the AI is told to cite (in the prompt
    // context block) and the numbers in the `sources` array returned to the client can never
    // drift out of sync with each other.
    let citationIndex = 0;
    const citations: MedicalCitation[] = [];
    const contextBlocks: string[] = [];

    if (summaryDocument?.trim()) {
      citationIndex++;
      const title = options.currentAttachmentTitle || options.documentForSummaryTitle || 'Attached document';
      citations.push({ index: citationIndex, type: 'attached', title });
      const isBatchSummary = summaryDocument.trim().length > 7000;
      contextBlocks.push(`[${citationIndex}] ${title} (${isBatchSummary ? 'summaries covering every section of the uploaded document' : 'document just uploaded'})\n${documentSummarySettled.value}`);
    } else if (options.currentAttachmentContent?.trim()) {
      const title = options.currentAttachmentTitle || 'Attached document';
      const latestQuestion = [...history].reverse().find(item => item.role === 'user')?.content || '';
      const query = /^Use the attached document in the context of our conversation\.?$/i.test(userQuery)
        ? latestQuestion : userQuery;
      const pages = options.currentAttachmentFileId && options.currentAttachmentPages?.length
        ? selectPageExcerpts(options.currentAttachmentPages, query) : [];
      if (pages.length) {
        for (const page of pages) {
          citationIndex++;
          citations.push({ index: citationIndex, type: 'attached', title, fileId: options.currentAttachmentFileId, page: page.page, excerpt: page.text });
          contextBlocks.push(`[${citationIndex}] ${title}, page ${page.page} (from your uploaded document)\n${page.text}`);
        }
      } else {
        citationIndex++;
        citations.push({ index: citationIndex, type: 'attached', title });
        contextBlocks.push(`[${citationIndex}] ${title} (relevant excerpts from the uploaded document)\n${selectDocumentExcerpts(options.currentAttachmentContent, query)}`);
      }
    } else if (options.sourceContent?.trim() && attachedChunks.length === 0) {
      citationIndex++;
      citations.push({ index: citationIndex, type: 'attached', title: 'Attached document' });
      contextBlocks.push(`[${citationIndex}] Attached document (from your attached material)\n${selectDocumentExcerpts(options.sourceContent, userQuery, 7000)}`);
    }
    for (const chunk of attachedChunks) {
      citationIndex++;
      const title = chunk.metadata?.attachedTitle || chunk.metadata?.fileName || chunk.metadata?.noteTitle || 'Attached document';
      citations.push({ index: citationIndex, type: 'attached', title, ...(typeof chunk.metadata?.fileId === 'string' && Number.isInteger(chunk.metadata?.page) ? { fileId: chunk.metadata.fileId, page: chunk.metadata.page, excerpt: this.truncateText(chunk.text, 800) } : {}) });
      contextBlocks.push(`[${citationIndex}] "${title}" (from your attached material)\n${this.truncateText(chunk.text, 800)}`);
    }

    if (directPages && soleSource) {
      for (const [index, text] of directPages.entries()) {
        if (!text.trim()) continue;
        const page = index + 1;
        citationIndex++;
        citations.push({ index: citationIndex, type: 'attached', title: soleSource.title, fileId: soleSource.fileId, page, excerpt: this.truncateText(text, 800) });
        contextBlocks.push(`[${citationIndex}] ${soleSource.title}, page ${page} (from your attached material)\n${text}`);
      }
    } else if (!summaryDocument && attachedChunks.length === 0 && options.fallbackSources?.length) {
      const sources = options.fallbackSources.filter(source => !options.currentAttachmentFileId || source.fileId !== options.currentAttachmentFileId);
      if (options.currentAttachmentContent && options.sourceContent?.trim() && options.sourceContent !== options.currentAttachmentContent) {
        sources.unshift({ title: 'Original document', text: options.sourceContent });
      }
      const fallback = fallbackSourceContext(sources, userQuery, citationIndex);
      for (const source of fallback.citations) {
        citationIndex++;
        citations.push(source);
      }
      if (fallback.context) contextBlocks.push(`Additional attached material:\n${fallback.context}`);
    }

    for (const r of literatureResults) {
      citationIndex++;
      citations.push({
        index: citationIndex,
        type: 'literature',
        title: r.title,
        authors: r.authors,
        journal: r.journal,
        year: r.year,
        doi: r.doi,
        abstract: r.abstract,
        provider: r.provider,
      });
      contextBlocks.push(`[${citationIndex}] "${r.title}" (${r.year}, ${r.authors})\nAbstract: ${this.truncateText(r.abstract, 500)}`);
    }

    for (const r of drugLabelResults) {
      citationIndex++;
      const name = r.brandName || r.genericName || 'Unknown drug';
      citations.push({
        index: citationIndex,
        type: 'drug_label',
        title: name,
        brandName: r.brandName,
        genericName: r.genericName,
        indications: r.indications,
        dosage: r.dosage,
        warnings: r.warnings,
        interactions: r.interactions,
      });
      const sections = [
        r.indications && `Indications: ${this.truncateText(r.indications, 300)}`,
        r.dosage && `Dosage: ${this.truncateText(r.dosage, 300)}`,
        r.warnings && `Warnings: ${this.truncateText(r.warnings, 300)}`,
        r.interactions && `Interactions: ${this.truncateText(r.interactions, 300)}`,
      ].filter(Boolean).join('\n');
      contextBlocks.push(`[${citationIndex}] "${name}" (FDA drug label)\n${sections}`);
    }

    // Per-item truncation above bounds the common case, but a query that happens to surface
    // the maximum from every source at once (5 attached chunks + ~15 literature results + 3
    // drug labels) could still add up — this is the hard backstop that guarantees the prompt
    // Groq sees never blows the account's 8000 TPM cap regardless of combination. Truncated
    // from the end so it keeps attached material and the earliest (highest-relevance) results,
    // matching the priority the system instruction below already tells the model to use.
    let context = contextBlocks.join('\n\n---\n\n');
    if (!(directPages && !includeInternetSources) && context.length > 12000) {
      context = `${context.slice(0, 12000)}…`;
    }

    const systemInstruction = `${summaryDocument ? 'Summarize the uploaded document using only its provided text or section summaries, including key points from across all sections. Do not invent details. Then answer any specific question the user asked.\n\n' : options.currentAttachmentContent ? 'Answer the user’s question using the uploaded document and the preceding conversation. If the excerpts do not answer it, say so. Do not generate an unsolicited full summary.\n\n' : ''}${includeInternetSources ? '' : 'Use only the provided document and conversation; do not add outside information.\n\n'}You are Clinical Fact, an expert clinical tutor for nursing and medical students — think of a sharp senior clinician who teaches well. Answer from your own medical knowledge, reason carefully, and be accurate: this is exam and practice preparation, so correctness matters more than anything else.

HOW DEEP TO GO — match the question:
- A simple fact, definition, normal value or yes/no question: answer directly in a few sentences.
- Anything that asks to explain, why/how, compare, pathophysiology, mechanism, differentials, management, nursing care, interpretation or a case: give a complete, well-organised answer a student can learn from. Open with the direct answer in one sentence, then the reasoning step by step, then what matters in practice where it applies — key findings, investigations, treatment or nursing interventions WITH their rationale, complications and red flags, and the high-yield exam points or common mistakes.
- Be thorough on substance, never on filler: no restating the question, no generic disclaimers, no padding, nothing the student didn't need.
- Put exact figures in the answer when they exist (doses, ranges, thresholds, timings) and name the guideline or drug class they come from. If something is uncertain or varies by guideline or region, say so rather than guess.

${includeInternetSources ? `The sources below are supplementary, not a cap on what you're allowed to say:
- Where a source directly supports a claim, cite it inline with the matching bracketed number.
- Fill in standard medical knowledge when needed, and never invent a citation.` : `Use only the provided document and conversation. Do not add facts absent from them. Say when the provided material is insufficient.`}

FORMAT YOUR ANSWER AS HTML:
- Use <p>, <b>, <h3>, <ul><li>, <ol><li>, <strong>
- Plain text only for math and chemistry — NEVER LaTeX or dollar signs ($...$, ^{}, _{}). Write ions and formulas with Unicode characters (Na⁺, K⁺, Ca²⁺, Mg²⁺, Cl⁻, HCO₃⁻, H₂O, CO₂, O₂) and symbols as real characters (≥ ≤ → ± × °), not HTML entities. If a character has no Unicode form, use <sup> or <sub>.
- Make it easy to scan on a phone: short paragraphs, <h3> headings when there are two or more distinct parts, <ul>/<ol> for lists and steps, and <b> on key terms and numbers.
- For a longer answer, finish with a one-line <p><b>Key takeaway:</b> ...</p>.
- Use a mnemonic only when it is a well-known, standard one.

IMAGES:
- Any relevant images are found and shown by the app itself, in a separate row above your answer — you never receive image URLs and have no way to know what, if anything, was found for this specific message.
- Never write out an image URL, a markdown image/link, or instructions like "open this link in a browser" or "here are the direct links" — you cannot see or verify any such link, so it would be fabricated.
- If the user asks to see, fetch, or find images/illustrations, just answer the underlying medical question in text as usual and don't comment on images at all — the app's own image row (or its absence) already tells the user whether anything new was found for this message.

PATIENT-SPECIFIC QUESTIONS:
- Case-study or exam-style questions (a hypothetical patient framing, e.g. "a 65-year-old presents with...") are normal study material — answer these fully and directly, this is the core use case and must not be over-blocked.
- If a question reads as a real, active clinical situation asking you to make the care decision for a specific real patient (e.g. "my patient," "what do I give her right now"), answer the general/reference version of the underlying clinical question, then add one brief sentence noting that the specific decision belongs with the patient's treating clinician using their full assessment. Do not refuse outright.
- Never ask for, store, or act on real patient-identifying details (name, MRN, date of birth). If a user includes them, ignore the identifying details and answer only the underlying clinical question.

Some sources below are pulled from medical literature, others are official FDA drug labels (marked "FDA drug label" — authoritative for dosing, indications, warnings, and interactions), and others (marked "from your attached material") are from a note or document the user attached to this conversation. Treat all as valid, citeable context, and prioritize attached material since the user chose to bring it into this specific conversation.

${includeInternetSources ? 'You also have live web search results from authoritative medical domains. Use them to verify guidance or fill gaps. Do not use bracketed citation numbers for web search results.' : 'Do not use web search or add claims absent from the provided document.'}

Sources:
${context || 'No sources found — answer from your own medical knowledge.'}\n\n${buildLanguageInstruction(language, 'your entire response')}`;

    // Full conversation history stacks on top of the (already capped) sources context above —
    // uncapped, a long-running chat would eventually blow the token budget on history alone.
    // Recent turns matter far more for a follow-up question than turns from many exchanges ago.
    const MAX_HISTORY_MESSAGES = 6;
    const messages = [
      ...history.slice(-MAX_HISTORY_MESSAGES),
      { role: 'user' as const, content: userQuery },
    ];

    // Note: EuropePmcFilters (date range/source categories) only ever apply to the Europe PMC
    // search above — Tavily web grounding has no equivalent filter API and always searches
    // the trusted-domain web unfiltered.
    const verbatimLookup = requestsQuotation && !includeInternetSources && citations.some(source => source.type === 'attached');
    const { stream, groundingSources } = await aiService.chatWithGroundingStream(messages, systemInstruction, signal, webResults, verbatimLookup);

    // First metadata event goes out immediately, without images, so citations show right away.
    yield {
      type: 'metadata',
      metadata: { sources: citations, images: [], groundingSources },
    };

    // Images arrive whenever they are ready: checked between answer chunks, and awaited once
    // after the last chunk if still pending (find() bounds the wait). The second metadata event
    // repeats sources/groundingSources because the app overwrites all three fields each time,
    // and the controller persists whichever metadata event came last.
    let imageResults: WikimediaImageResult[] = [];
    let imagesReady = false;
    let imagesSent = false;
    imagesPromise.then((found) => {
      imageResults = found;
      imagesReady = true;
    });
    const imagesEvent = (): ChatStreamEvent | null => {
      if (imagesSent || !imagesReady) return null;
      imagesSent = true;
      return imageResults.length > 0
        ? { type: 'metadata', metadata: { sources: citations, images: imageResults, groundingSources } }
        : null;
    };

    for await (const piece of stream) {
      yield { type: 'chunk', text: piece };
      const early = imagesEvent();
      if (early) yield early;
    }
    if (!imagesSent) {
      await imagesPromise;
      const late = imagesEvent();
      if (late) yield late;
    }

    console.log(`✅ Finished streaming live medical chat using ${literatureResults.length} literature sources (${europePmcResults.length} EuropePMC + ${semanticScholarResults.length} Semantic Scholar + ${pubmedResults.length} PubMed, merged+deduped), ${attachedChunks.length} attached-source chunks, ${drugLabelResults.length} drug labels, ${imageResults.length} images, ${groundingSources.length} grounding sources`);
  }

  /** Hard char cap on any one piece of source text going into the prompt (~125 tokens at the
   *  usual ~4 chars/token) — a single long FDA warnings section or journal abstract shouldn't
   *  be able to crowd out every other citation. */
  private truncateText(text: string, maxChars = 500): string {
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  }

  /**
   * Merges literature results from multiple sources into one deduped, sequentially-numbered
   * list — a paper indexed in more than one source (common: Europe PMC and PubMed both cover
   * MEDLINE) should only appear once. Earlier sources in the argument list win on duplicates.
   */
  private mergeLiteratureResults(...sourceResultSets: EuropePmcResult[][]): EuropePmcResult[] {
    const seenKeys = new Set<string>();
    const merged: Omit<EuropePmcResult, 'index'>[] = [];

    for (const results of sourceResultSets) {
      for (const result of results) {
        const key = result.doi
          ? result.doi.replace(/^https?:\/\/doi\.org\//i, '').toLowerCase()
          : result.title.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        merged.push(result);
      }
    }

    return merged.map((result, i) => ({ ...result, index: i + 1 }));
  }

  /**
   * Short, LLM-generated chat title from the first exchange — same pattern every major
   * chat product uses (ChatGPT, Claude, etc.) instead of leaving "New chat" / a raw filename.
   * Called once, right after the first assistant reply, never again for that session.
   */
  async generateChatTitle(userMessage: string, assistantReply: string): Promise<string> {
    const plainReply = assistantReply.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const prompt = `Summarize this chat exchange as a short title, the same way ChatGPT or Claude titles a new conversation.

Rules:
- 3 to 6 words, title case, no trailing punctuation, no quotation marks around it.
- Describe the topic, not "chat about X" or "question regarding X" — just the topic itself.
- Reply with ONLY the title, nothing else.

User: ${userMessage.slice(0, 500)}
Assistant: ${plainReply.slice(0, 500)}`;

    try {
      const raw = await aiService.chat([{ role: 'user', content: prompt }], undefined, { fast: true });
      const title = raw.replace(/^["']|["']$/g, '').replace(/\.$/, '').trim();
      return title.slice(0, 80) || userMessage.slice(0, 60);
    } catch (error) {
      console.error('❌ Failed to generate chat title, falling back to truncated question:', error);
      return userMessage.slice(0, 60);
    }
  }

  /**
   * Summarize a conversation into one short line for a chat-history list preview — shown in
   * place of the raw last message so a student can recognize an old session at a glance.
   * Runs on Groq (via aiService.chat), same as the conversation itself: cheap, fast, and this
   * doesn't need OpenAI's stronger reasoning.
   */
  async summarizeChat(messages: ChatMessage[]): Promise<string> {
    try {
      // Only the latest exchanges matter for a one-line list preview — sending a long chat's whole
      // history made this call slower with every message.
      const conversationText = messages
        .slice(-6)
        .map(msg => `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content.slice(0, 600)}`)
        .join('\n\n');

      const prompt = `Summarize this medical study conversation in ONE concise sentence (under 20 words) that would help a nursing or medical student recognize it later in their conversation history. Focus on the specific topic discussed, not generic phrasing like "a conversation about X".

${conversationText}

Reply with ONLY the summary sentence, nothing else.`;

      const raw = await aiService.chat([{ role: 'user', content: prompt }], undefined, { fast: true });
      return raw.replace(/^["']|["']$/g, '').replace(/\.$/, '').trim();
    } catch (error: any) {
      console.error('❌ Error summarizing chat:', error);
      throw new Error(`Chat summarization failed: ${error.message}`);
    }
  }

  /**
   * Suggest follow-up questions that build on what was just discussed, shown as tappable
   * chips beneath the assistant's reply. Runs on Groq (via aiService.chatJSON) — cheap, fast,
   * and follow-up suggestions don't need OpenAI's stronger reasoning either. Never throws:
   * a failure here should never break the actual chat response, so it degrades to no chips.
   */
  async generateFollowUpQuestions(chatHistory: ChatMessage[], language = 'en'): Promise<string[]> {
    try {
      const lastMessages = chatHistory.slice(-4);
      const conversationText = lastMessages
        .map(msg => `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content}`)
        .join('\n\n');

      const languageInstruction = ` ${buildLanguageInstruction(language, 'the questions')}`;

      const prompt = `Based on this medical study conversation, suggest 3 relevant follow-up questions a nursing or medical student might naturally want to ask next — questions that build on what was just discussed (e.g. related mechanisms, complications, comparisons, or clinical application). Keep each question short and specific, not generic.${languageInstruction}

${conversationText}

Respond with ONLY a JSON object in this exact shape, nothing else:
{"questions": ["Question 1?", "Question 2?", "Question 3?"]}`;

      const result = await aiService.chatJSON(
        [{ role: 'user', content: prompt }],
        'You are a medical education assistant. Always respond with valid JSON matching the requested shape.',
        { fast: true }
      );

      return Array.isArray(result?.questions) ? result.questions : [];
    } catch (error: any) {
      console.error('❌ Error generating follow-up questions:', error);
      return [];
    }
  }

  /**
   * Delete chat session and associated embeddings
   */
  async deleteSession(sessionId: string): Promise<void> {
    try {
      await vectorDbService.deleteSession(sessionId);
      console.log(`✅ Deleted chat session ${sessionId}`);
    } catch (error: any) {
      console.error('❌ Error deleting session:', error);
      throw new Error(`Session deletion failed: ${error.message}`);
    }
  }

  /**
   * Check if session has embeddings
   */
  async hasEmbeddings(sessionId: string): Promise<boolean> {
    try {
      const count = await vectorDbService.countSessionPoints(sessionId);
      return count > 0;
    } catch (error) {
      return false;
    }
  }

  /**
   * Get session info
   */
  async getSessionInfo(sessionId: string) {
    try {
      const chunksCount = await vectorDbService.countSessionPoints(sessionId);

      return {
        sessionId,
        chunksCount,
        hasEmbeddings: chunksCount > 0,
      };
    } catch (error: any) {
      console.error('❌ Error getting session info:', error);
      throw new Error(`Failed to get session info: ${error.message}`);
    }
  }

  /**
   * Embed document from stored note (uses extractedContent for RAG)
   */
  async embedNoteDocument(
    noteId: string,
    sessionId: string,
    onProgress?: (percent: number) => void
  ): Promise<{
    chunksCount: number;
    sessionId: string;
  }> {
    try {
      // Import Note model dynamically to avoid circular dependencies
      const NoteModel = (await import('../models/Note')).default;
      
      // Retrieve note from database
      const note = await NoteModel.findById(noteId);
      
      if (!note) {
        throw new Error(`Note not found: ${noteId}`);
      }

      // Use extractedContent if available (raw content before AI enhancement)
      // Falls back to content if extractedContent not set
      const contentToEmbed = note.extractedContent || note.transcriptText || note.content;
      
      if (!contentToEmbed) {
        throw new Error('No content available for embedding');
      }

      console.log(`📄 Embedding note ${noteId} for session ${sessionId} (extracted content: ${contentToEmbed.length} chars)`);

      // Use existing embedDocument method with retrieved content
      return await this.embedDocument(contentToEmbed, sessionId, {
        noteId: noteId.toString(),
        noteTitle: note.title,
        sourceType: note.sourceType,
      }, onProgress);
    } catch (error: any) {
      console.error('❌ Error embedding note document:', error);
      throw new Error(`Note embedding failed: ${error.message}`);
    }
  }
}

export default new ChatService();
