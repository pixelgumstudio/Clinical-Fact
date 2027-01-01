import express from 'express';
import request from 'supertest';
import chatController from '../controllers/chat.controller';
import ChatSession from '../models/ChatSession';
import { authenticate } from '../middleware/auth';
import { generateAccessToken } from '../utils/jwt';
import mongoose from 'mongoose';
import { User } from '../models/User';
import { reserveChatQuery, QuotaExceededError } from '../services/quota.service';

jest.mock('../services/chat.service', () => ({ WHOLE_DOCUMENT_INTENT: /summarize/i }));
jest.mock('../services/notification.service', () => ({}));
jest.mock('../services/pdf.service', () => ({}));
jest.mock('../services/ocr.service', () => ({}));

const { MongoMemoryServer } = require('mongodb-memory-server');

test('concurrent questions share both free slots and spend each bonus only once', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri());
    const user = await User.create({
      email: 'questions@example.com', name: 'Test', username: 'questionquota',
      bonusCredits: { medicalChats: 1 },
    });
    const id = user._id.toString();
    await User.updateOne({ _id: id }, { $unset: { 'freeUsage.medicalChats': 1 } });
    const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => reserveChatQuery(id)));
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(3);
    for (const result of attempts) {
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(QuotaExceededError);
    }
    const stored = await User.findById(id).lean();
    expect(stored?.freeUsage.medicalChats.count).toBe(2);
    expect(stored?.bonusCredits.medicalChats).toBe(0);
    const app = express();
    app.use(express.json());
    app.post('/chat/:sessionId/message', authenticate, chatController.sendMessage);
    const token = generateAccessToken({ userId: id, email: user.email, username: user.username });
    for (const sourceType of ['medical_qa', 'pdf', 'note']) {
      const chat = await ChatSession.create({ userId: id, title: 'Review', sourceType, embeddingStatus: 'completed' });
      const result = await request(app).post('/chat/' + chat._id + '/message')
        .set('Authorization', 'Bearer ' + token).send({ message: 'Another question' });
      expect(result.status).toBe(402);
      expect(result.body).toMatchObject({ quotaExceeded: true, feature: 'medicalChats' });
      expect((await ChatSession.findById(chat._id))?.messages).toHaveLength(0);
    }
    await User.updateOne({ _id: id }, { $set: { subscription: 'PRO' } });
    expect(await reserveChatQuery(id)).toBeUndefined();
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
});

