jest.mock('react-native-sse', () => jest.fn());
jest.mock('../tokenStorage', () => ({ getAccessToken: jest.fn(), getRefreshToken: jest.fn(), saveTokens: jest.fn() }));
jest.mock('../../i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));

import api from '../api';

describe('PDF extraction readiness', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  it('waits for extraction to complete before continuing', async () => {
    jest.useFakeTimers();
    const status = jest.spyOn(api, 'getPDFExtractionStatus')
      .mockResolvedValueOnce({ success: true, message: '', data: { status: 'processing' } })
      .mockResolvedValueOnce({ success: true, message: '', data: { status: 'completed' } });
    const result = api.waitForPDFExtraction('file-1');
    await jest.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toBeUndefined();
    expect(status).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledWith('file-1');
  });

  it('reports the extraction failure instead of starting chat', async () => {
    jest.spyOn(api, 'getPDFExtractionStatus').mockResolvedValue({ success: true, message: '', data: { status: 'failed', error: 'No text found' } });
    await expect(api.waitForPDFExtraction('file-1')).rejects.toThrow('No text found');
  });
});

it('sends the stored token when polling PDF extraction status', async () => {
  const { getAccessToken } = require('../tokenStorage');
  getAccessToken.mockResolvedValue('saved-token');
  global.fetch = jest.fn().mockResolvedValue({
    status: 200, headers: { get: () => 'application/json' },
    json: async () => ({ success: true, data: { status: 'completed' } }),
  }) as any;
  await expect(api.getPDFExtractionStatus('file-1')).resolves.toMatchObject({ success: true });
  expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/upload/pdf/file-1/status'), expect.objectContaining({
    headers: expect.objectContaining({ Authorization: 'Bearer saved-token' }),
  }));
});

it('reports OCR page progress while waiting for extraction', async () => {
  jest.useFakeTimers();
  jest.spyOn(api, 'getPDFExtractionStatus')
    .mockResolvedValueOnce({ success: true, message: '', data: { status: 'processing', ocrPagesCompleted: 3, ocrPagesTotal: 8 } })
    .mockResolvedValueOnce({ success: true, message: '', data: { status: 'completed' } });
  const onProgress = jest.fn();
  const result = api.waitForPDFExtraction('file-1', onProgress);
  await jest.advanceTimersByTimeAsync(2000);
  await expect(result).resolves.toBeUndefined();
  expect(onProgress).toHaveBeenCalledWith(3, 8);
  jest.useRealTimers();
});
