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
