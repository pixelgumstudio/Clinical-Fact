import mongoose, { Schema } from 'mongoose';

const schema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  results: Boolean, studyReminders: Boolean, learningSuggestions: Boolean, account: Boolean,
  productUpdates: Boolean, promotions: Boolean,
  quietHours: { enabled: Boolean, start: String, end: String, timeZone: String },
  preferredTime: String, reminderDays: { type: [Number], default: undefined },
}, { timestamps: true });
export default mongoose.model('NotificationPreferences', schema);
