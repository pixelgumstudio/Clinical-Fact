jest.mock('../services/quizGeneration.service', () => ({ __esModule: true, default: { generateQuiz: jest.fn() } }));
jest.mock('../services/flashcardGeneration.service', () => ({ __esModule: true, default: { generateFlashcards: jest.fn() } }));
jest.mock('../services/notification.service', () => ({ __esModule: true, default: { sendJobCompletionNotification: jest.fn() } }));
jest.mock('../services/quota.service', () => ({ checkQuota: jest.fn(), incrementQuota: jest.fn(), QuotaExceededError: class extends Error {} }));
jest.mock('../services/generationLanguage.service', () => ({ resolveGenerationLanguage: () => 'English' }));
jest.mock('../models/Quiz', () => ({ __esModule: true, default: { create: jest.fn() } }));
jest.mock('../models/FlashcardSet', () => ({ __esModule: true, default: { create: jest.fn() } }));
jest.mock('../models/Note', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../models/ChatSession', () => ({ __esModule: true, default: {} }));
import quiz from '../controllers/quiz.controller';
import flashcard from '../controllers/flashcard.controller';
import qgen from '../services/quizGeneration.service';
import fgen from '../services/flashcardGeneration.service';
import notify from '../services/notification.service';
import Quiz from '../models/Quiz';
import FlashcardSet from '../models/FlashcardSet';
import Note from '../models/Note';

const cases = [
  [quiz, 'generateQuiz', 'quiz', false], [quiz, 'generateQuizFromText', 'quiz', true],
  [flashcard, 'generateFlashcards', 'flashcard', false], [flashcard, 'generateFlashcardsFromText', 'flashcard', true],
] as const;
describe.each(cases)('%s %s', (controller, method, kind, text) => {
  let req: any, res: any, gen: jest.Mock, send: jest.Mock;
  beforeEach(() => {
    req = { user: { _id: 'user' }, body: text ? { content: 'x'.repeat(120) } : { noteId: 'note' } };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    (Note.findOne as jest.Mock).mockResolvedValue({ _id: 'note', title: 'Title', content: 'x'.repeat(120) });
    gen = (kind === 'quiz' ? qgen.generateQuiz : fgen.generateFlashcards) as jest.Mock;
    const question = { questionText: 'Q', options: ['A'] };
    gen.mockResolvedValue(kind === 'quiz' ? { title: 'Title', questions: [question] } : [{ front: 'A', back: 'B' }]);
    ((kind === 'quiz' ? Quiz.create : FlashcardSet.create) as jest.Mock).mockResolvedValue(kind === 'quiz' ? { _id: 'resource', questions: [question], toObject: () => ({}) } : { _id: 'resource' });
    send = notify.sendJobCompletionNotification as jest.Mock;
    send.mockRejectedValue(new Error('push unavailable'));
  });
  const run = () => ((controller as any)[method])(req, res);
  it('sends one completion with the saved id even if push fails', async () => {
    await run();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('user', 'resource', kind, 'completed');
  });
  it('sends one failure and preserves the generation error', async () => {
    gen.mockRejectedValue(new Error('generation failed'));
    await run();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('user', expect.any(String), kind, 'failed');
  });
  it('does not notify for invalid input', async () => {
    req.body = {};
    await run();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(send).not.toHaveBeenCalled();
  });
});

