jest.mock('../services/chat.service', () => ({
  __esModule: true,
  WHOLE_DOCUMENT_INTENT: /summarize/i,
  default: { chatMedicalLiveStream: jest.fn() },
}));
jest.mock('../services/notification.service', () => ({
  __esModule: true, default: { sendJobCompletionNotification: jest.fn().mockResolvedValue(undefined) },
}));

import controller from '../controllers/chat.controller';
import ChatSession from '../models/ChatSession';
import File from '../models/File';
import chatService from '../services/chat.service';
import notificationService from '../services/notification.service';

test.each(['processing', 'failed'])('allows a follow-up while attachment indexing is %s', async (embeddingStatus) => {
  const session: any = {
    sourceType: 'pdf', embeddingStatus, sourceContent: 'Original document',
    attachedSources: [{ type: 'file', refId: 'file-1', title: 'guide.pdf' }], messages: [], save: jest.fn(),
  };
  jest.spyOn(ChatSession, 'findOne').mockResolvedValue(session);
  jest.spyOn(ChatSession, 'findById').mockResolvedValue(null);
  const findFile = jest.spyOn(File, 'findOne').mockReturnValue({
    select: () => ({ lean: async () => ({ originalName: 'guide.pdf', metadata: { ocrText: 'Attached content', pageTexts: ['Attached content'] } }) }),
  } as any);
  (chatService.chatMedicalLiveStream as jest.Mock).mockImplementation(async function* () { yield { type: 'chunk', text: 'Answer' }; });
  (notificationService.sendJobCompletionNotification as jest.Mock).mockResolvedValue(undefined);
  const request: any = { user: { _id: 'user-1' }, params: { sessionId: 'chat-1' }, body: { mode: 'medical_live', message: 'What does it say?' } };
  const response: any = { writableEnded: false, setHeader: jest.fn(), flushHeaders: jest.fn(), on: jest.fn(), write: jest.fn(), end: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
  await controller.sendMessage(request, response);
  expect(findFile).toHaveBeenCalledWith({ _id: 'file-1', userId: 'user-1' });
  expect((chatService.chatMedicalLiveStream as jest.Mock).mock.calls[0][7]).toEqual(expect.objectContaining({
    searchSession: false, fallbackSources: [expect.objectContaining({ title: 'guide.pdf', text: 'Attached content', fileId: 'file-1' })],
  }));
  expect(response.write).toHaveBeenCalledWith(expect.stringContaining('event: done'));
});

test('does not answer as if an unavailable attachment was read', async () => {
  const session: any = { sourceType: 'pdf', embeddingStatus: 'failed', attachedSources: [{ type: 'file', refId: 'file-1', title: 'guide.pdf' }], messages: [] };
  jest.spyOn(ChatSession, 'findOne').mockResolvedValue(session);
  jest.spyOn(File, 'findOne').mockReturnValue({ select: () => ({ lean: async () => null }) } as any);
  const request: any = { user: { _id: 'user-1' }, params: { sessionId: 'chat-1' }, body: { mode: 'medical_live', message: 'What does it say?' } };
  const response: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await controller.sendMessage(request, response);
  expect(response.status).toHaveBeenCalledWith(409);
  expect(chatService.chatMedicalLiveStream).not.toHaveBeenCalled();
});

test('delivers follow-up suggestions while the chat-list summary is still pending', async () => {
  const session: any = {
    sourceType: 'pdf', embeddingStatus: 'completed', sourceContent: 'Original document',
    attachedSources: [], messages: [{ role: 'assistant', content: 'Earlier reply' }], save: jest.fn(),
  };
  jest.spyOn(ChatSession, 'findOne').mockResolvedValue(session);
  jest.spyOn(ChatSession, 'findById').mockResolvedValue(session);
  jest.spyOn(ChatSession, 'updateOne').mockResolvedValue({} as any);
  (chatService.chatMedicalLiveStream as jest.Mock).mockImplementation(async function* () { yield { type: 'chunk', text: 'Answer' }; });
  (notificationService.sendJobCompletionNotification as jest.Mock).mockResolvedValue(undefined);
  let finishSummary!: (summary: string) => void;
  chatService.summarizeChat = jest.fn(() => new Promise(resolve => { finishSummary = resolve; }));
  chatService.generateFollowUpQuestions = jest.fn().mockResolvedValue(['What happens next?']);
  const request: any = { user: { _id: 'user-1' }, params: { sessionId: 'chat-1' }, body: { mode: 'medical_live', message: 'Explain the finding' } };
  const response: any = { writableEnded: false, setHeader: jest.fn(), flushHeaders: jest.fn(), on: jest.fn(), write: jest.fn(), end: jest.fn() };
  const sending = controller.sendMessage(request, response);
  await new Promise(resolve => setImmediate(resolve));
  try {
    expect(response.write).toHaveBeenCalledWith(expect.stringContaining('What happens next?'));
    expect(ChatSession.updateOne).not.toHaveBeenCalledWith(expect.anything(), { $set: { summary: expect.any(String) } });
  } finally {
    finishSummary('Updated summary');
    await sending;
  }
  expect(ChatSession.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { summary: 'Updated summary' } });
});
