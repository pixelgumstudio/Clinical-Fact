import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import userRoutes from '../routes/user.routes';
import { User } from '../models/User';
import PushDevice from '../models/PushDevice';
import { generateAccessToken } from '../utils/jwt';

const { MongoMemoryServer } = require('mongodb-memory-server');
const app = express();
app.use(express.json());
app.use('/user', userRoutes);

describe('push token account ownership', () => {
  let mongo: any;
  let firstToken: string;
  let secondToken: string;
  const deviceToken = 'ExpoPushToken[shared-device]';

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await PushDevice.init();
    const first = await User.create({ email: 'first@example.com', username: 'first', name: 'First', authProvider: 'local' });
    const second = await User.create({ email: 'second@example.com', username: 'second', name: 'Second', authProvider: 'local' });
    firstToken = generateAccessToken({ userId: first.id, email: first.email, username: first.username });
    secondToken = generateAccessToken({ userId: second.id, email: second.email, username: second.username });
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

  it('transfers ownership on sign-in and ignores a delayed sign-out by the old account', async () => {
    const register = (auth: string) => request(app).post('/user/device-tokens').set('Authorization', `Bearer ${auth}`).send({ token: deviceToken, platform: 'ios' });
    expect((await register(firstToken)).status).toBe(201);
    const second = await register(secondToken);
    expect(second.status).toBe(201);
    const ownerBefore = await PushDevice.findOne({ token: deviceToken }).lean();
    expect(ownerBefore).not.toBeNull();
    expect((await request(app).delete(`/user/device-tokens/${encodeURIComponent(deviceToken)}`).set('Authorization', `Bearer ${firstToken}`)).status).toBe(200);
    const ownerAfter = await PushDevice.findOne({ token: deviceToken }).lean();
    expect(ownerAfter?.userId.toString()).toBe(ownerBefore?.userId.toString());
    expect(ownerAfter?.active).toBe(true);
    expect((await request(app).delete(`/user/device-tokens/${encodeURIComponent(deviceToken)}`).set('Authorization', `Bearer ${secondToken}`)).status).toBe(200);
    expect((await PushDevice.findOne({ token: deviceToken }))?.active).toBe(false);
  });
});
