import { Request, Response } from 'express';
import mongoose from 'mongoose';
import NotificationRule from '../models/NotificationRule';
import NotificationRuleClaim from '../models/NotificationRuleClaim';
import { previewAudience, runRuleById, validateRule } from '../services/notificationRule.service';
import { successResponse, errorResponse, ERROR_CODES } from '../utils/response';

const fields = ['name', 'description', 'triggerType', 'triggerParams', 'audienceFilter', 'title', 'body', 'category', 'data', 'cooldownDays', 'isActive', 'scheduledAt', 'channel', 'sequenceGroup'];
const bad = (res: Response, message: string) => res.status(400).json(errorResponse(message, ERROR_CODES.VALIDATION_ERROR));
const missing = (res: Response) => res.status(404).json(errorResponse('Notification rule not found', ERROR_CODES.NOT_FOUND));
const serverError = (res: Response) => res.status(500).json(errorResponse('Notification rule operation failed', ERROR_CODES.SERVER_ERROR));

export async function listRules(_req: Request, res: Response) {
  try { res.json(successResponse(await NotificationRule.find().sort({ createdAt: -1 }).lean())); } catch { serverError(res); }
}
export async function createRule(req: Request, res: Response) {
  let rule: any;
  if (req.body?.isActive === true) return bad(res, 'Create rules inactive; activate with PATCH');
  try { rule = validateRule(req.body); } catch (e: any) { return bad(res, e.message); }
  try { return res.json(successResponse(await NotificationRule.create(rule))); } catch { return serverError(res); }
}
export async function updateRule(req: Request, res: Response) {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Invalid rule ID');
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some(k => !fields.includes(k))) return bad(res, 'Invalid rule fields');
  try {
    const current = await NotificationRule.findById(req.params.id).lean();
    if (!current) return missing(res);
    const existing: any = {};
    for (const key of fields) if ((current as any)[key] !== undefined) existing[key] = (current as any)[key];
    if (existing.scheduledAt instanceof Date) existing.scheduledAt = existing.scheduledAt.toISOString();
    let merged: any;
    try { merged = validateRule({ ...existing, ...req.body }); } catch (e: any) { return bad(res, e.message); }
    const updated = await NotificationRule.findOneAndUpdate({ _id: req.params.id, revision: current.revision }, { $set: merged, $inc: { revision: 1 }, $unset: { completedRevision: 1 } }, { new: true, runValidators: true }).lean();
    if (!updated) return res.status(409).json(errorResponse('Rule changed; reload and retry', ERROR_CODES.VALIDATION_ERROR));
    return res.json(successResponse(updated));
  } catch { return serverError(res); }
}
export async function deleteRule(req: Request, res: Response) {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Invalid rule ID');
  try {
    const deleted = await NotificationRule.findByIdAndDelete(req.params.id);
    // Always retry cleanup, including after a previous delete succeeded but cleanup failed.
    await NotificationRuleClaim.deleteMany({ ruleId: req.params.id });
    if (!deleted) return missing(res);
    return res.json(successResponse({ deleted: true }));
  } catch { return serverError(res); }
}
export async function runRule(req: Request, res: Response) {
  if (!mongoose.isValidObjectId(req.params.id)) return bad(res, 'Invalid rule ID');
  if (req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some(k => k !== 'dryRun') || (req.body.dryRun !== undefined && typeof req.body.dryRun !== 'boolean'))) return bad(res, 'Invalid run options');
  try { return res.json(successResponse(await runRuleById(req.params.id, req.body?.dryRun === true))); } catch (e: any) { if (e.message === 'Notification rule not found') return missing(res); return serverError(res); }
}
export async function previewRule(req: Request, res: Response) {
  try { validateRule(req.body, true); } catch (e: any) { return bad(res, e.message); }
  try { return res.json(successResponse(await previewAudience(req.body))); } catch { return serverError(res); }
}
