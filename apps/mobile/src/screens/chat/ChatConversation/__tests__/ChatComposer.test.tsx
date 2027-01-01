import React from 'react';
import { render, fireEvent } from '@testing-library/react-native/pure';
import { ChatComposer } from '../ChatComposer';

jest.mock('../../../../hooks/useWalkthroughTarget', () => ({ useWalkthroughTarget: () => ({ current: null }) }));
jest.mock('../../../../i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, options?: any) => (options?.defaultValue || _key).replace(/\{\{(\w+)\}\}/g, (_: string, key: string) => String(options?.[key] ?? '')) }) }));

const props: React.ComponentProps<typeof ChatComposer> = {
  onUpgrade: jest.fn(), queriesRemaining: null, insetsBottom: 0,
  pendingAttachment: null, onRemovePendingAttachment: jest.fn(), message: '', onChangeMessage: jest.fn(),
  sessionId: null, embeddingStatus: 'pending', canChatDuringIndexing: false, documentProgress: null, documentStage: null,
  type: undefined, isSendingMessage: false, isInputFocused: false, onFocus: jest.fn(), onBlur: jest.fn(),
  onOpenAttachMenu: jest.fn(), onSend: jest.fn(), onStopGenerating: jest.fn(),
};

test('allows submitting a document while it is still being prepared', async () => {
  const onSend = jest.fn();
  const screen = await render(<ChatComposer {...props} onSend={onSend} pendingAttachment={{ uri: 'file:///scan.pdf', fileName: 'scan.pdf', kind: 'document', isUploading: true }} documentProgress={{ completed: 2, total: 6 }} />);
  fireEvent.press(screen.getByLabelText('Send'));
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(screen.getByText('scan.pdf')).toBeTruthy();
  expect(screen.getByText('Read 2 of 6 pages…')).toBeTruthy();
  expect(screen.getByRole('progressbar').props.accessibilityValue).toEqual({ min: 0, max: 6, now: 2 });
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


test('shows ready state and lets the user remove the file', async () => {
  const onRemovePendingAttachment = jest.fn();
  const screen = await render(<ChatComposer {...props} onRemovePendingAttachment={onRemovePendingAttachment} pendingAttachment={{ uri: 'file:///guide.pdf', fileName: 'guide.pdf', kind: 'document', fileId: 'file-1', isUploading: false }} documentStage="ready" />);
  expect(screen.getByText('Ready to send')).toBeTruthy();
  fireEvent.press(screen.getByLabelText('Remove attachment'));
  expect(onRemovePendingAttachment).toHaveBeenCalledTimes(1);
});

test('shows upload state without a made-up percentage', async () => {
  const screen = await render(<ChatComposer {...props} pendingAttachment={{ uri: 'file:///guide.pdf', fileName: 'guide.pdf', kind: 'document', isUploading: true }} documentStage="uploading" />);
  expect(screen.getByText('Uploading…')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('opens the upgrade flow from an exhausted PDF chat', async () => {
  const onUpgrade = jest.fn();
  const screen = await render(<ChatComposer {...props} type="pdf" queriesRemaining={0} onUpgrade={onUpgrade} />);
  fireEvent.press(screen.getByText('chat.chatComposer.upgradeToProToContinueChatting'));
  expect(onUpgrade).toHaveBeenCalledTimes(1);
});
