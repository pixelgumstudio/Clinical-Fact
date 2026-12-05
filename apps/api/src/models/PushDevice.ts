import mongoose, { Schema } from 'mongoose';

// A token belongs to at most one account, including during concurrent sign-ins.
const schema = new Schema({
  token: { type: String, required: true, unique: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  platform: { type: String, enum: ['ios', 'android', 'web'], required: true },
  active: { type: Boolean, required: true, default: true },
}, { timestamps: true });

export default mongoose.model('PushDevice', schema);
