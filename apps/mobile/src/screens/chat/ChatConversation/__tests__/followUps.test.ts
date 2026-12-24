import { lastFollowupMessageId } from '../followUps';
import { Message } from '../types';

const message = (id: string, overrides: Partial<Message> = {}): Message => ({
  id, role: 'assistant', content: 'Response', timestamp: new Date(), ...overrides,
});

test('keeps previous suggestions after a failed response and replaces them after a later success', () => {
  const messages = [
    message('good', { followUpQuestions: ['What next?'] }),
    message('user', { role: 'user' }),
    message('failed', { status: 'failed' }),
  ];
  expect(lastFollowupMessageId(messages)).toBe('good');
  expect(lastFollowupMessageId([...messages, message('new', { followUpQuestions: ['Explain more'] })])).toBe('new');
});
