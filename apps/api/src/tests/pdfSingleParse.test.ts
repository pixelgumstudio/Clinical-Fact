const pdfService = jest.requireActual('../services/pdf.service.ts').default;

test('extracts and classifies a PDF from a single parse', async () => {
  const parse = jest.spyOn(pdfService, 'runParser').mockResolvedValue({
    text: 'Clinical text '.repeat(80), pageCount: 2, info: { Title: 'Guide' },
  });
  const result = await pdfService.extractTextFromBuffer(Buffer.from('fixture'));
  expect(parse).toHaveBeenCalledTimes(1);
  expect(result.pages).toBe(2);
  expect(result.pdfType).toBe('pure_text');
  expect(result.metadata.title).toBe('Guide');
});

