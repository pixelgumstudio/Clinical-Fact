import mongoose, { Schema } from 'mongoose';

// One document per user makes admission of distinct logical events atomic.
const schema = new Schema({
  _id: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  revision: { type: Number, required: true, default: 0 },
  events: { type: [{ key: { type: String, required: true }, at: { type: Date, required: true }, _id: false }], default: [] },
}, { versionKey: false });

export default mongoose.model('OptionalPushFrequency', schema);
