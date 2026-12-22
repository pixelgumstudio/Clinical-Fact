import React from 'react';
import { View, Text, TextInput, TouchableOpacity, Pressable, Image, ActivityIndicator, StyleSheet } from 'react-native';
import { colors, spacing, typography, Icon, theme } from '@clinicalfact/design-system';
import { PendingAttachment } from './types';
import { useTranslation } from 'react-i18next';
import { useWalkthroughTarget } from '../../../hooks/useWalkthroughTarget';
import i18n from '../../../i18n';

type ChatSourceType = 'note' | 'image' | 'document' | 'pdf' | 'audio' | 'medical_qa' | undefined;

interface ChatComposerProps {
  isLocked: boolean;
  onUpgrade: () => void;
  /** Free-tier medical queries left; null hides the "X QUERY REMAINING" header entirely. */
  queriesRemaining: number | null;
  insetsBottom: number;
  pendingAttachment: PendingAttachment | null;
  onRemovePendingAttachment: () => void;
  message: string;
  onChangeMessage: (text: string) => void;
  sessionId: string | null;
  embeddingStatus: string;
  canChatDuringIndexing: boolean;
  documentProgress: { completed: number; total: number } | null;
  documentStage: 'uploading' | 'reading' | 'ready' | null;
  type: ChatSourceType;
  isSendingMessage: boolean;
  isInputFocused: boolean;
  onFocus: () => void;
  onBlur: () => void;
  onOpenAttachMenu: () => void;
  onSend: () => void;
  /** Cancels the in-flight streaming response — shown in place of the send button while
   *  isSendingMessage is true. */
  onStopGenerating: () => void;
}

const getPlaceholder = (sessionId: string | null, embeddingStatus: string, type: ChatSourceType) => {
  if (!sessionId) return i18n.t('chat.chatComposer.askAMedicalQuestionToGet');
  if (embeddingStatus === 'completed') return i18n.t('chat.chatComposer.askAnythingAboutThisDocument');
  if (embeddingStatus === 'failed') return i18n.t('chat.chatComposer.askAQuestionAttachmentProcessingFailed');
  if (type === 'image') return i18n.t('chat.chatComposer.extractingText');
  if (type === 'document') return i18n.t('chat.chatComposer.processingPDF');
  return 'Processing...';
};

/** The bottom input bar — a paywall prompt when the free-tier chat limit is hit, otherwise
 *  the text field + pending-attachment thumbnail + attach/send buttons. */
export const ChatComposer: React.FC<ChatComposerProps> = ({
  isLocked,
  onUpgrade,
  queriesRemaining,
  insetsBottom,
  pendingAttachment,
  onRemovePendingAttachment,
  message,
  onChangeMessage,
  sessionId,
  embeddingStatus,
  canChatDuringIndexing,
  documentProgress,
  documentStage,
  type,
  isSendingMessage,
  isInputFocused,
  onFocus,
  onBlur,
  onOpenAttachMenu,
  onSend,
  onStopGenerating,
}) => {
  const { t } = useTranslation();
  const inputTargetRef = useWalkthroughTarget('chatInput');
  const plusTargetRef = useWalkthroughTarget('chatPlus');
  if (isLocked) {
    return (
      <Pressable onPress={onUpgrade} style={[styles.lockedContainer, { marginBottom: insetsBottom > 0 ? insetsBottom : 16 }]}>
        <Text style={styles.lockedText}>{t('chat.chatComposer.upgradeToProToContinueChatting')}</Text>
      </Pressable>
    );
  }

  // While a response is streaming, the same button becomes "Stop Generating" instead of being
  // disabled — it stays enabled specifically so the user can tap it to cancel.
  // An attachment's embedding can end in 'completed' or 'failed' — either way the chat should
  // stay usable (a failed embed still leaves the retry card up; it shouldn't also lock the user
  // out of sending a plain-text message). Only 'pending'/'processing' actually block sending.
  const embeddingBlocking = !!sessionId && !canChatDuringIndexing && embeddingStatus !== 'completed' && embeddingStatus !== 'failed';
  const sendDisabled =
    !isSendingMessage &&
    ((!message.trim() && !pendingAttachment) || (embeddingBlocking && !pendingAttachment?.fileId && pendingAttachment?.kind !== 'document') || (pendingAttachment?.isUploading && pendingAttachment.kind !== 'document'));

  return (
    <View style={[styles.inputContainer, { paddingBottom: Math.max(insetsBottom, spacing[2]) }]}>
      {/* Main input card — an optional "X query remaining" header on top, then the text
          field, with attach (+) and send on a row below. The "+" is always available: with
          no chat open yet, it starts a new one; inside an open chat, it attaches to that
          chat instead. */}
      <View ref={inputTargetRef} collapsable={false} style={[styles.inputRow]}>
        {queriesRemaining !== null && (
          <View style={styles.creditsHeader}>
            <Text style={styles.creditsHeaderText}>{t('chat.chatComposer.queryremaining', { queriesRemaining })}</Text>
          </View>
        )}
        <View style={styles.inputBody}>
          {pendingAttachment?.kind === 'document' && (
            <View style={styles.documentCard}>
              <View style={styles.documentIcon}><Icon name="files" size={22} color={theme.colors.yale[900]} /></View>
              <View style={styles.documentDetails}>
                <Text numberOfLines={1} style={styles.documentName}>{pendingAttachment.fileName}</Text>
                <View style={styles.documentStatusRow}>
                  <Text style={styles.documentType}>{pendingAttachment.fileName.includes('.') ? (pendingAttachment.fileName.split('.').pop()?.slice(0, 6).toUpperCase() || 'FILE') : 'FILE'}</Text>
                  <Text accessibilityLiveRegion="polite" style={styles.documentStatus}>
                  {pendingAttachment.isUploading
                    ? documentStage === 'uploading'
                      ? t('chat.chatComposer.uploadingFile', { defaultValue: 'Uploading…' })
                      : documentProgress
                        ? t('chat.chatComposer.readingPages', { defaultValue: 'Read {{completed}} of {{total}} pages…', ...documentProgress })
                        : t('chat.chatComposer.readingFile', { defaultValue: 'Reading document…' })
                    : t('chat.chatComposer.readyToSend', { defaultValue: 'Ready to send' })}
                  </Text>
                </View>
                {pendingAttachment.isUploading && documentProgress && documentProgress.total > 0 && (
                  <View accessible accessibilityLabel={t('chat.chatComposer.documentProgress', { defaultValue: 'Document reading progress' })} style={styles.progressTrack} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: documentProgress.total, now: Math.min(documentProgress.completed, documentProgress.total) }}>
                    <View style={[styles.progressFill, { width: `${Math.min(100, Math.max(0, documentProgress.completed / documentProgress.total * 100))}%` }]} />
                  </View>
                )}
              </View>
              {pendingAttachment.isUploading && !documentProgress && <ActivityIndicator size="small" color={theme.colors.yale[700]} />}
              <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('chat.chatComposer.removeAttachment', { defaultValue: 'Remove attachment' })} onPress={onRemovePendingAttachment} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
                <Icon name="close" size={16} color={theme.colors.grey[900]} />
              </TouchableOpacity>
            </View>
          )}
          {pendingAttachment?.kind === 'image' && (
            <View style={styles.pendingAttachmentThumb}>
              <Image source={{ uri: pendingAttachment.uri }} style={styles.pendingAttachmentImage} />
              {pendingAttachment.isUploading && <View style={styles.pendingAttachmentUploadingOverlay}><ActivityIndicator size="small" color={colors.white} /></View>}
              <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('chat.chatComposer.removeAttachment', { defaultValue: 'Remove attachment' })} style={styles.pendingAttachmentClose} onPress={onRemovePendingAttachment} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}><Icon name="close" size={14} color={theme.colors.grey[900]} /></TouchableOpacity>
            </View>
          )}
          <TextInput
            style={styles.textInput}
            placeholder={pendingAttachment?.kind === 'document' ? t('chat.chatComposer.askAboutFile', { defaultValue: 'Ask about this file (optional)' }) : getPlaceholder(sessionId, canChatDuringIndexing ? 'completed' : embeddingStatus, type)}
            placeholderTextColor={theme.colors.grey[300]}
            value={message}
            onChangeText={onChangeMessage}
            multiline
            maxLength={1000}
            editable={(!embeddingBlocking || !!pendingAttachment) && !isSendingMessage}
            onFocus={onFocus}
            onBlur={onBlur}
          />
          <View style={styles.inputActionsRow}>
            <TouchableOpacity
              ref={plusTargetRef}
              accessibilityRole="button"
              accessibilityLabel={t('chat.chatComposer.attachFile', { defaultValue: 'Attach file' })}
              style={styles.attachButton}
              onPress={onOpenAttachMenu}
              disabled={isSendingMessage}
              activeOpacity={0.7}
            >
              <Icon name="add" size={20} color={theme.colors.grey[900]} />
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={isSendingMessage ? t('chat.chatComposer.stopGenerating', { defaultValue: 'Stop generating' }) : t('chat.chatComposer.send', { defaultValue: 'Send' })}
              accessibilityState={{ disabled: !!sendDisabled }}
              style={[
                styles.sendButton,
                isSendingMessage && styles.sendButtonStreaming,
                sendDisabled && styles.sendButtonDisabled,
              ]}
              onPress={isSendingMessage ? onStopGenerating : onSend}
              disabled={sendDisabled}
              activeOpacity={0.7}
            >
              {isSendingMessage ? (
                <View style={styles.stopIcon} />
              ) : (
                <Image
                  source={require('../../../../assets/send_chat.png')}
                  style={styles.sendButtonImage}
                  resizeMode="contain"
                />
              )}
            </TouchableOpacity>
          </View>
        </View>
      </View>
      {message.length > 800 && (
        <Text style={styles.characterCount}>{message.length}/1000</Text>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  lockedContainer: {
    marginHorizontal: 16,
    padding: 16,
    backgroundColor: colors.oneOff.lockedBannerBg,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.oneOff.lockedBannerGold,
    alignItems: 'center',
    justifyContent: 'center',
  },
  lockedText: {
    color: colors.oneOff.lockedBannerGold,
    fontSize: 16,
    fontWeight: 'bold',
  },
  inputActionsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  attachButton: {
    width: 36,
    height: 36,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.linen[300],
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputContainer: {
    backgroundColor: theme.colors.linen[300],
    paddingHorizontal: spacing[4],
    paddingTop: spacing[3],
  },
  inputRow: {
    flexDirection: 'column',
    alignItems: 'stretch',
    backgroundColor: theme.colors.white,
    borderRadius: theme.borderRadius.input, // 16
    borderWidth: 1,
    borderColor: theme.colors.grey[100],
    overflow: 'hidden',
    minHeight: 120,
  },

  creditsHeader: {
    backgroundColor: theme.colors.linen[300],
    // borderBottomWidth: 1,
    borderBottomColor: theme.colors.grey[100],
    paddingVertical: theme.spacing[2], // 8
    alignItems: 'center',
  },
  creditsHeaderText: {
    ...theme.typography.textStyles.label2,
    color: theme.colors.grey[900],
  },
  inputBody: {
    padding: theme.spacing[4], // 16
    gap: theme.spacing[4], // 16
  },
  documentCard: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    maxWidth: '100%',
    width: 290,
    gap: theme.spacing[2],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.grey[100],
    backgroundColor: theme.colors.linen[100],
  },
  documentIcon: {
    width: 36, height: 36, alignItems: 'center', justifyContent: 'center',
    borderRadius: theme.borderRadius.md, backgroundColor: colors.white,
  },
  documentDetails: { flex: 1, minWidth: 0, gap: 2 },
  documentName: { ...theme.typography.textStyles.subtitle2, color: theme.colors.grey[900] },
  documentStatusRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing[2] },
  documentType: { ...theme.typography.textStyles.label2, color: theme.colors.yale[700] },
  documentStatus: { ...theme.typography.textStyles.p3, color: theme.colors.grey[600], flexShrink: 1 },
  progressTrack: { height: 3, borderRadius: 2, backgroundColor: theme.colors.grey[100], overflow: 'hidden', marginTop: 2 },
  progressFill: { height: '100%', backgroundColor: theme.colors.yale[700], borderRadius: 2 },
  pendingAttachmentThumb: {
    width: 80,
    height: 80,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.linen[100],
    alignSelf: 'flex-start',
    overflow: 'visible',
  },
  pendingAttachmentImage: {
    width: '100%',
    height: '100%',
    borderRadius: theme.borderRadius.lg,
  },
  pendingAttachmentFileIcon: {
    width: '100%',
    height: '100%',
    borderRadius: theme.borderRadius.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pendingAttachmentUploadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: 'rgba(28, 28, 28, 0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pendingAttachmentClose: {
    position: 'absolute',
    top: -8,
    end: -8,
    width: 24,
    height: 24,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.grey[50],
    alignItems: 'center',
    justifyContent: 'center',
  },
  textInput: {
    ...theme.typography.textStyles.p1,
    color: theme.colors.grey[900],
    maxHeight: 100,
    padding: 0,
  },
  characterCount: {
    fontSize: typography.fontSize.xs,
    color: colors.text.tertiary,
    alignSelf: 'flex-end',
    marginTop: spacing[1],
  },
  sendButton: {
    width: 36,
    height: 36,
    borderRadius: theme.borderRadius.full,
    justifyContent: 'center',
    alignItems: 'center',
    alignSelf: 'flex-end',
  },
  sendButtonDisabled: {
    opacity: 0.4,
  },
  sendButtonStreaming: {
    backgroundColor: theme.colors.yale[700],
  },
  stopIcon: {
    width: 14,
    height: 14,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.white,
  },
  sendButtonImage: {
    width: 36,
    height: 36,
  },
});
