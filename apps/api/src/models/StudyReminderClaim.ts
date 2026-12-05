import mongoose, { Schema } from 'mongoose';

// One durable claim per user and local calendar date. A lease allows recovery after a crash;
// the enqueue service must also enforce the event key atomically across retries.
const schema = new Schema({
  _id: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  leaseUntil: { type: Date, required: true },
  leaseToken: { type: String, required: true },
  completed: { type: Boolean, default: false },
  state: { type: String, enum: ['queued', 'committed'] },
  schedule: String,
  generation: String,
  expiresAt: { type: Date, required: true },
}, { versionKey: false });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export default mongoose.model('StudyReminderClaim', schema);
