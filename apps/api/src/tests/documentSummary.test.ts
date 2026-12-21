import { summarizeDocumentInBatches } from '../services/documentSummary.service';

test('processes the beginning, middle and end in order with bounded concurrency', async () => {
  const source = 'A'.repeat(8000) + 'B'.repeat(8000) + 'C'.repeat(8000);
  let active = 0;
  let maxActive = 0;
  const summarize = jest.fn(async (text: string) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await Promise.resolve();
    active--;
    return `summary of ${text[0]}`;
  });
  const summary = await summarizeDocumentInBatches(source, 'en', undefined, summarize);
  expect(summarize.mock.calls.map(([text]) => text[0])).toEqual(['A', 'B', 'C']);
  expect(summary).toContain('summary of A');
  expect(summary).toContain('summary of B');
  expect(summary).toContain('summary of C');
  expect(maxActive).toBe(2);
});

test('reduces all section summaries again when the combined result is too large', async () => {
  const source = Array.from({ length: 8 }, (_, i) => String(i).repeat(8000)).join('');
  let calls = 0;
  const summarize = jest.fn(async (text: string) => {
    calls++;
    return calls <= 8 ? `${text[0]}${'x'.repeat(1200)}` : `reduced ${text.slice(0, 12)}`;
  });
  const summary = await summarizeDocumentInBatches(source, 'en', undefined, summarize);
  expect(summarize.mock.calls.length).toBeGreaterThan(8);
  expect(summary.length).toBeLessThanOrEqual(7000);
});

test('fails rather than returning a partial summary if any batch fails', async () => {
  const summarize = jest.fn(async (text: string) => {
    if (text.startsWith('B')) throw new Error('provider unavailable');
    return 'section A';
  });
  await expect(summarizeDocumentInBatches('A'.repeat(8000) + 'B'.repeat(8000), 'en', undefined, summarize))
    .rejects.toThrow('provider unavailable');
});

test('returns short documents without an extra model call', async () => {
  const summarize = jest.fn();
  await expect(summarizeDocumentInBatches('Short document', 'en', undefined, summarize)).resolves.toBe('Short document');
  expect(summarize).not.toHaveBeenCalled();
});
