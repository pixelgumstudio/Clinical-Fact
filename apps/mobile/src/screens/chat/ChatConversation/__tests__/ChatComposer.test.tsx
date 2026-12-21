import React from 'react';
import { render, fireEvent } from '@testing-library/react-native/pure';
import { ChatComposer } from '../ChatComposer';

jest.mock('../../../../hooks/useWalkthroughTarget', () => ({ useWalkthroughTarget: () => ({ current: null }) }));
jest.mock('../../../../i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, options?: any) => options?.defaultValue || _key }) }));

const props: React.ComponentProps<typeof ChatComposer> = {
  isLocked: false, onUpgrade: jest.fn(), queriesRemaining: null, insetsBottom: 0,
  pendingAttachment: null, onRemovePendingAttachment: jest.fn(), message: '', onChangeMessage: jest.fn(),
  sessionId: null, embeddingStatus: 'pending', canChatDuringIndexing: false, documentProgress: null,
  type: undefined, isSendingMessage: false, isInputFocused: false, onFocus: jest.fn(), onBlur: jest.fn(),
  onOpenAttachMenu: jest.fn(), onSend: jest.fn(), onStopGenerating: jest.fn(),
};

test('allows submitting a document while it is still being prepared', async () => {
  const onSend = jest.fn();
  const screen = await render(<ChatComposer {...props} onSend={onSend} pendingAttachment={{ uri: 'file:///scan.pdf', fileName: 'scan.pdf', kind: 'document', isUploading: true }} documentProgress={{ completed: 2, total: 6 }} />);
  fireEvent.press(screen.getByLabelText('Send'));
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(screen.getByText('scan.pdf')).toBeTruthy();
});

test('permits a first-document follow-up while background indexing runs', async () => {
  const onSend = jest.fn();
  const screen = await render(<ChatComposer {...props} onSend={onSend} sessionId="chat" type="pdf" embeddingStatus="processing" canChatDuringIndexing message="Another question" />);
  fireEvent.press(screen.getByLabelText('Send'));
  expect(onSend).toHaveBeenCalledTimes(1);
});

test('still blocks sending when other attached sources are indexing', async () => {
  const onSend = jest.fn();
  const screen = await render(<ChatComposer {...props} onSend={onSend} sessionId="chat" type="pdf" embeddingStatus="processing" message="Another question" />);
  fireEvent.press(screen.getByLabelText('Send'));
  expect(onSend).not.toHaveBeenCalled();
});


test('allows submitting a new PDF while an existing chat indexes', async () => {
  const onSend = jest.fn();
  const screen = await render(<ChatComposer {...props} onSend={onSend} sessionId="chat" type="pdf" embeddingStatus="processing" pendingAttachment={{ uri: 'file:///next.pdf', fileName: 'next.pdf', kind: 'document', isUploading: true }} />);
  fireEvent.press(screen.getByLabelText('Send'));
  expect(onSend).toHaveBeenCalledTimes(1);
});
