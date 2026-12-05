import mongoose, { Schema } from 'mongoose';

const schema = new Schema({
  ruleId: { type: Schema.Types.ObjectId, ref: 'NotificationRule', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  eventId: String, leaseToken: String, leaseUntil: Date, completedAt: Date,
}, { timestamps: true });
schema.index({ ruleId: 1, userId: 1 }, { unique: true });
export default mongoose.model('NotificationRuleClaim', schema);
