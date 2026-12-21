import aiService from './ai.service';
import { languageInstruction } from '../utils/language';

// Conservative batches keep even the legacy chat provider within its per-request token budget.
const BATCH_CHARS = 8000;
const CONTEXT_CHARS = 7000;
const CONCURRENCY = 2;
const MAX_REDUCTION_ROUNDS = 12;

type SummarizeBatch = (text: string, instruction: string) => Promise<string>;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Document summarization was cancelled.');
}

/** Summarize every part of a document, then reduce the section summaries to fit the chat prompt.
 * No batch is discarded: a failed or non-converging reduction fails the request explicitly. */
export async function summarizeDocumentInBatches(
  text: string,
  language: string,
  signal?: AbortSignal,
  summarize: SummarizeBatch = (content, instruction) => aiService.chat([{ role: 'user', content }], instruction, { fast: true }),
): Promise<string> {
  const source = text.trim();
  if (!source) throw new Error('The document contains no extracted text.');
  if (source.length <= CONTEXT_CHARS) return source;

  let current = source;
  for (let round = 0; round < MAX_REDUCTION_ROUNDS && current.length > CONTEXT_CHARS; round++) {
    throwIfAborted(signal);
    const batches: string[] = [];
    for (let offset = 0; offset < current.length; offset += BATCH_CHARS) {
      batches.push(current.slice(offset, offset + BATCH_CHARS));
    }
    const results = new Array<string>(batches.length);
    let next = 0;
    const instruction = `Summarize this ${round === 0 ? 'section of a document' : 'group of section summaries'} for a medical student. Include the main topics and clinically important facts, numbers and qualifications found in this section. Use only the provided text; do not add outside facts. Aim for at most 1000 characters, preserving distinct points. ${languageInstruction(language, 'the entire summary')}`;
    const worker = async () => {
      while (next < batches.length) {
        throwIfAborted(signal);
        const index = next++;
        let result = '';
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            result = (await summarize(batches[index], instruction)).trim();
            break;
          } catch (error: any) {
            throwIfAborted(signal);
            if (attempt === 2 || !/429|rate.?limit|resource.?exhausted/i.test(String(error?.message || error))) throw error;
            await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
            throwIfAborted(signal);
          }
        }
        throwIfAborted(signal);
        if (!result) throw new Error(`Document summary batch ${index + 1} returned an empty result.`);
        results[index] = result;
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));
    const combined = results.map((result, index) => `Section ${index + 1}: ${result}`).join('\n\n');
    if (combined.length >= current.length) throw new Error('Document summary could not be reduced safely. Please try again.');
    current = combined;
  }
  if (current.length > CONTEXT_CHARS) throw new Error('Document is too long to summarize at this time. Please try again.');
  return current;
}
