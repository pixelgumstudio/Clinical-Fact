import mongoose, { Schema } from 'mongoose';

const schema = new Schema({
  name: { type: String, required: true }, description: String,
  triggerType: { type: String, required: true, enum: ['inactive_days', 'signup_incomplete', 'zero_content_after_signup', 'no_first_chat', 'scheduled_broadcast'] },
  triggerParams: { type: Schema.Types.Mixed, default: {} }, audienceFilter: { type: Schema.Types.Mixed, default: {} },
  title: { type: String, required: true }, body: { type: String, required: true },
  category: { type: String, enum: ['learningSuggestions', 'productUpdates', 'promotions'], required: true },
  data: { type: Schema.Types.Mixed, default: {} }, cooldownDays: { type: Number, default: 7 },
  isActive: { type: Boolean, default: false, index: true }, scheduledAt: Date,
  revision: { type: Number, required: true, default: 0 }, completedRevision: Number,
  lastRunAt: Date, lastRunMatched: Number, lastRunSent: Number,
  leaseUntil: Date, leaseToken: String,
}, { timestamps: true });

export default mongoose.model('NotificationRule', schema);
