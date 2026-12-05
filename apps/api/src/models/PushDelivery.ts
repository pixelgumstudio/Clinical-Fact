import mongoose, { Schema } from 'mongoose';

// One record per device, never one aggregate retry for multiple recipients.
const schema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  token: { type: String, required: true },
  eventKey: { type: String },
  logicalEventId: { type: String },
  platform: { type: String, enum: ['ios', 'android'], required: true },
  title: { type: String, required: true },
  body: { type: String, required: true },
  data: { type: Schema.Types.Mixed, default: {} },
  category: { type: String, enum: ['results', 'studyReminders', 'learningSuggestions', 'account', 'productUpdates', 'promotions'] },
  state: { type: String, enum: ['queued', 'sending', 'receipt_pending', 'checking_receipt', 'provider_accepted', 'failed', 'suppressed', 'unknown'], required: true, default: 'queued' },
  attempts: { type: Number, default: 0 },
  receiptAttempts: { type: Number, default: 0 },
  ticketId: String,
  lastError: String,
  nextAttemptAt: { type: Date, default: Date.now },
  leaseUntil: Date,
}, { timestamps: true });

schema.index({ state: 1, nextAttemptAt: 1 });
// Call PushDelivery.init() before starting producers or delivery workers.
schema.index({ eventKey: 1 }, { unique: true, sparse: true });
schema.index({ 'data.campaignId': 1, state: 1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
export default mongoose.model('PushDelivery', schema);
