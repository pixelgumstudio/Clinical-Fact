import File from '../models/File';
import uploadController from '../controllers/upload.controller';

test('returns OCR page progress for the authenticated file owner', async () => {
  const find = jest.spyOn(File, 'findOne').mockResolvedValue({
    _id: 'file-1', uploadStatus: 'processing', metadata: { ocrPagesCompleted: 3, ocrPagesTotal: 8 },
  } as any);
  const res: any = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  await uploadController.getPDFExtractionStatus({ user: { _id: 'user-1' }, params: { fileId: 'file-1' } } as any, res);
  expect(find).toHaveBeenCalledWith({ _id: 'file-1', userId: 'user-1' });
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: expect.objectContaining({ ocrPagesCompleted: 3, ocrPagesTotal: 8 }) }));
});
