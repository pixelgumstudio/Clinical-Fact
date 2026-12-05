import request from 'supertest';
import mongoose from 'mongoose';
import express from 'express';
import { completeSignup, skipSignup, updateOnboarding } from '../controllers/auth.controller';
import { authenticate } from '../middleware/auth';
import { User } from '../models/User';
import { generateAccessToken } from '../utils/jwt';

const { MongoMemoryServer } = require('mongodb-memory-server');
const app = express();
app.use(express.json());
app.post('/api/v1/auth/complete-signup', authenticate, completeSignup);
app.post('/api/v1/auth/skip-signup', authenticate, skipSignup);
app.put('/api/v1/auth/onboarding', authenticate, updateOnboarding);

describe('onboarding completion', () => {
  let mongo: any;
  beforeAll(async () => { mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri()); });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

  it('does not restart first-run steps when signup completion is retried', async () => {
    const user = await User.create({ email: 'once@example.com', username: 'oncetest', name: 'Test', hasCompletedSignup: false, my_referral_code: 'ONCETEST' });
    const token = generateAccessToken({ userId: user._id.toString(), email: user.email, username: user.username, subscription: user.subscription });
    const auth = `Bearer ${token}`;
    const first = await request(app).post('/api/v1/auth/complete-signup').set('Authorization', auth).send({});
    expect(first.status).toBe(200);
    expect(first.body.data.user.onboarding).toEqual({ firstChatPending: true, walkthroughPending: true });
    expect((await request(app).put('/api/v1/auth/onboarding').set('Authorization', auth).send({ firstChatPending: false, walkthroughPending: false })).status).toBe(200);
    for (const route of ['complete-signup', 'skip-signup']) {
      const retry = await request(app).post(`/api/v1/auth/${route}`).set('Authorization', auth).send({});
      expect(retry.status).toBe(200);
      expect(retry.body.data.user.onboarding).toEqual({ firstChatPending: false, walkthroughPending: false });
    }
  });
});
