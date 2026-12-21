import api from '../api';
import { getAccessToken, getRefreshToken, saveTokens } from '../tokenStorage';

jest.mock('../tokenStorage', () => ({ getAccessToken: jest.fn(), getRefreshToken: jest.fn(), saveTokens: jest.fn() }));
jest.mock('../../i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../../utils/serverMessages', () => ({ localizeServerMessage: (message: string) => message }));

const reply = (status: number, body: unknown) => ({ status, headers: { get: () => 'application/json' }, json: async () => body });

beforeEach(() => {
  jest.clearAllMocks();
  (getAccessToken as jest.Mock).mockResolvedValue('access');
  (getRefreshToken as jest.Mock).mockResolvedValue('refresh');
  (saveTokens as jest.Mock).mockResolvedValue(undefined);
});

it('does not log out when refresh is temporarily rate limited', async () => {
  const logout = jest.fn();
  api.setForceLogoutHandler(logout);
  global.fetch = jest.fn().mockResolvedValueOnce(reply(401, { success: false, code: 'TOKEN_EXPIRED', message: 'Expired' })).mockResolvedValueOnce(reply(429, { success: false, code: 'GLOBAL_RATE_LIMITED', message: 'Too many requests' })) as any;
  const result = await api.getMe();
  expect(result).toMatchObject({ success: false, code: 'SESSION_RESTORE_UNAVAILABLE' });
  expect(logout).not.toHaveBeenCalled();
});

it('treats an explicitly rejected refresh token as an expired session', async () => {
  const logout = jest.fn();
  api.setForceLogoutHandler(logout);
  global.fetch = jest.fn().mockResolvedValueOnce(reply(401, { success: false, code: 'TOKEN_EXPIRED', message: 'Expired' })).mockResolvedValueOnce(reply(401, { success: false, code: 'UNAUTHORIZED', message: 'Session revoked' })) as any;
  const result = await api.getMe();
  expect(result.status).toBe(401);
  expect(logout).toHaveBeenCalledTimes(1);
});

it('refreshes once for concurrent expired requests and retries both', async () => {
  global.fetch = jest.fn(async (url: any, options: any) => {
    if (String(url).includes('/auth/refresh-token')) return reply(200, { success: true, data: { tokens: { accessToken: 'new-access', refreshToken: 'new-refresh' } } });
    return options.headers.Authorization === 'Bearer new-access' ? reply(200, { success: true, data: { user: { id: 'u' } } }) : reply(401, { success: false, code: 'TOKEN_EXPIRED', message: 'Expired' });
  }) as any;
  const results = await Promise.all([api.getMe(), api.getMe()]);
  expect(results.every(result => result.success)).toBe(true);
  expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('/auth/refresh-token'))).toHaveLength(1);
  expect(saveTokens).toHaveBeenCalledTimes(1);
});

it('refreshes an expired session while checking PDF extraction', async () => {
  global.fetch = jest.fn(async (url: any, options: any) => {
    if (String(url).includes('/auth/refresh-token')) return reply(200, { success: true, data: { tokens: { accessToken: 'new-access', refreshToken: 'new-refresh' } } });
    return options.headers.Authorization === 'Bearer new-access'
      ? reply(200, { success: true, data: { status: 'completed' } })
      : reply(401, { success: false, code: 'TOKEN_EXPIRED', message: 'Expired' });
  }) as any;
  await expect(api.getPDFExtractionStatus('file-1')).resolves.toMatchObject({ success: true, data: { status: 'completed' } });
  expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('/auth/refresh-token'))).toHaveLength(1);
});
