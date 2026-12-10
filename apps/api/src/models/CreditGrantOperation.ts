import mongoose, { Schema } from 'mongoose';

const recipient = new Schema({
  userId: { type: String, required: true },
  grant: { type: String, enum: ['pending', 'applied', 'missing'], default: 'pending' },
  notification: { type: String, enum: ['pending', 'enqueued', 'suppressed', 'review'], default: 'pending' },
  enqueueStartedAt: Date,
}, { _id: false });

const schema = new Schema({
  _id: { type: String, required: true },
  fingerprint: { type: String, required: true, immutable: true },
  userIds: { type: [String], required: true, immutable: true },
  feature: { type: String, required: true, immutable: true },
  amount: { type: Number, required: true, immutable: true },
  recipients: { type: [recipient], required: true },
  leaseToken: String,
  leaseUntil: Date,
  nextAttemptAt: { type: Date, default: Date.now },
  completed: { type: Boolean, default: false },
}, { timestamps: true, versionKey: false });
schema.index({ completed: 1, nextAttemptAt: 1, leaseUntil: 1 });
export default mongoose.models.CreditGrantOperation || mongoose.model('CreditGrantOperation', schema);
