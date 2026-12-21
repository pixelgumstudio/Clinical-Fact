import React, { useState } from 'react';
import { PostHogMaskView } from 'posthog-react-native';
import { View, Text, TouchableOpacity, Image, ScrollView, StyleSheet, I18nManager, Linking, ActivityIndicator } from 'react-native';
import { colors, spacing, typography, RegenerateIcon, Icon, theme } from '@clinicalfact/design-system';
import { MedicalChatGroundingSource, MedicalChatImage, MedicalChatSource } from '../../../services/api';
import { RichText } from '../../../components/RichText';
import { Message } from './types';
import { stripCitationMarkers } from './citationHelpers';
import { SourcesRow } from './SourcesRow';
import { useTranslation } from 'react-i18next';

interface ChatMessageBubbleProps {
  item: Message;
  showDocumentTabs?: boolean;
  showFollowUps?: boolean;
  index: number;
  isSendingMessage: boolean;
  onPreviewImage: (image: MedicalChatImage) => void;
  onOpenCitations: (sources: MedicalChatSource[], webSources?: MedicalChatGroundingSource[]) => void;
  onRegenerate: (index: number) => void;
  onCopy: (content: string) => void;
  onSelectFollowUp: (question: string) => void;
  onRetryMessage: (index: number) => void;
}

export const ChatMessageBubble: React.FC<ChatMessageBubbleProps> = ({
  item,
  showDocumentTabs = false,
  showFollowUps = true,
  index,
  isSendingMessage,
  onPreviewImage,
  onOpenCitations,
  onRegenerate,
  onCopy,
  onSelectFollowUp,
  onRetryMessage,
}) => {
  const { t } = useTranslation();
  const isUser = item.role === 'user';
  const isFailed = item.status === 'failed';
  const [activeTab, setActiveTab] = useState<'summary' | 'references'>('summary');
  const internetSources = (item.sources ?? []).filter(source => source.type !== 'attached');
  const webSources = item.groundingSources ?? [];

  const hasAnySources = !!item.sources?.length || !!item.groundingSources?.length;
  return (
    <View style={[styles.messageContainer, isUser && styles.userMessageContainer]}>
      {isUser ? (
        // What the user typed or attached is hidden from session recordings.
        <PostHogMaskView style={styles.userMessageColumn}>
          {!!item.attachedImageUri && (
            <TouchableOpacity
              onPress={() => onPreviewImage({
                url: item.attachedImageUri!,
                title: '',
                contextUrl: '',
                attributionRequired: false,
              })}
              activeOpacity={0.8}
            >
              <Image source={{ uri: item.attachedImageUri }} style={styles.sentAttachmentThumb} />
            </TouchableOpacity>
          )}
          <View style={styles.userMessage}>
            <Text style={styles.userMessageText}>{item.content}</Text>
          </View>
        </PostHogMaskView>
      ) : (
        <View>
          <View style={styles.assistantMessage}>
            {showDocumentTabs && !isFailed && (
              <View style={styles.tabRow} accessibilityRole="tablist">
                {(['summary', 'references'] as const).map(tab => (
                  <TouchableOpacity key={tab} accessibilityRole="tab" accessibilityState={{ selected: activeTab === tab }} onPress={() => setActiveTab(tab)} style={[styles.tab, activeTab === tab && styles.activeTab]}>
                    <Text style={styles.tabText}>{tab === 'summary' ? t('chat.chatMessageBubble.documentSummary', { defaultValue: 'Document summary' }) : t('chat.chatMessageBubble.internetReferences', { defaultValue: 'Internet references' })}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
            {/* Static disclosure row — not wired to a real "reasoning" payload;
                tapping it opens the citations sheet when sources exist. Not shown for a failed
                message: "Thinking..." above a Retry button would read as contradictory. */}
            {!isFailed && item.status === 'loading' && (
              <TouchableOpacity
                style={styles.thinkingRow}
                onPress={() => hasAnySources && onOpenCitations(item.sources ?? [], item.groundingSources)}
                activeOpacity={hasAnySources ? 0.7 : 1}
              >
                <Icon name="ai" size={24} color={theme.colors.grey[400]} />
                <Text style={styles.thinkingText}>{t('chat.chatMessageBubble.thinkingAndFindingResourcesForYou')}</Text>
                <Icon name="foward" size={16} color={theme.colors.grey[400]} style={{ transform: [{ rotate: I18nManager.isRTL ? '-90deg' : '90deg' }] }} />
              </TouchableOpacity>
            )}

            {(!showDocumentTabs || activeTab === 'summary') && !!item.content && (
              <RichText
                content={item.content}
                transformBlockText={stripCitationMarkers}
              />
            )}

            {showDocumentTabs && activeTab === 'references' && (
              <View style={styles.referenceList}>
                {internetSources.map((source, i) => (
                  <TouchableOpacity key={`source-${i}`} style={styles.referenceCard} disabled={!source.doi} onPress={() => source.doi && void Linking.openURL(source.doi.startsWith('http') ? source.doi : `https://doi.org/${source.doi}`)}>
                    <Text style={styles.referenceTitle}>{source.title}</Text>
                    {!!source.abstract && <Text style={styles.referenceText}>{source.abstract}</Text>}
                    {!!source.indications && <Text style={styles.referenceText}>{source.indications}</Text>}
                  </TouchableOpacity>
                ))}
                {webSources.map((source, i) => (
                  <TouchableOpacity key={`web-${i}`} style={styles.referenceCard} onPress={() => void Linking.openURL(source.uri)}>
                    <Text style={styles.referenceTitle}>{source.title || source.uri}</Text>
                    <Text style={styles.referenceText}>{source.uri}</Text>
                  </TouchableOpacity>
                ))}
                {!internetSources.length && !webSources.length && (item.status === 'loading'
                  ? <ActivityIndicator size="small" />
                  : <Text style={styles.referenceText}>{t('chat.chatMessageBubble.noInternetReferences', { defaultValue: 'No internet references were found for this request.' })}</Text>)}
              </View>
            )}

            {isFailed && (
              <View style={styles.failedBlock}>
                <Text style={styles.failedText}>{t('chat.chatMessageBubble.couldnTGenerateAResponse')}</Text>
                <TouchableOpacity
                  style={styles.retryButton}
                  onPress={() => onRetryMessage(index)}
                  activeOpacity={0.7}
                  disabled={isSendingMessage}
                >
                  <RegenerateIcon size={18} color={theme.colors.white} />
                  <Text style={styles.retryButtonText}>{t('chat.chatMessageBubble.retry')}</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>

          {!!item.images?.length && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.imagesRow}
              contentContainerStyle={styles.imagesRowContent}
            >
              {item.images.map((image, i) => (
                <TouchableOpacity
                  key={`${item.id}-image-${i}`}
                  onPress={() => onPreviewImage(image)}
                  activeOpacity={0.8}
                >
                  <Image source={{ uri: image.url }} style={styles.citationImage} resizeMode="cover" />
                  {!!image.attribution && (
                    <Text style={styles.imageAttribution} numberOfLines={1}>{image.attribution}</Text>
                  )}
                </TouchableOpacity>
              ))}
            </ScrollView>
          )}

          {/* Compact sources card: first three by name, then +N; opens the full list (citations and web). */}
          <SourcesRow sources={item.sources} webSources={item.groundingSources} onOpen={onOpenCitations} />

          {showFollowUps && !!item.followUpQuestions?.length && (
            <View style={styles.followUpSection}>
              <Text style={styles.followUpHeader}>{t('chat.chatMessageBubble.followUpQuestions')}</Text>
              <View style={styles.followUpCard}>
                {item.followUpQuestions.map((question, i) => (
                  <TouchableOpacity
                    key={`${item.id}-followup-${i}`}
                    style={[styles.followUpRow, i > 0 && styles.followUpRowDivider]}
                    onPress={() => onSelectFollowUp(question)}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.followUpRowText}>{question}</Text>
                    <Icon name="foward" size={16} color={theme.colors.grey[200]} />
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          )}

          {!isFailed && (
            <View style={styles.messageActions}>
              <TouchableOpacity
                style={styles.actionButton}
                onPress={() => onRegenerate(index)}
                activeOpacity={0.7}
                disabled={isSendingMessage}
              >
                <RegenerateIcon size={20} color={theme.colors.grey[700]} />
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.actionButton}
                onPress={() => onCopy(item.content)}
                activeOpacity={0.7}
              >
                <Icon name="copy" size={20} color={theme.colors.grey[700]} />
              </TouchableOpacity>
            </View>
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  messageContainer: {
    marginVertical: spacing[2],
  },
  userMessageContainer: {
    alignItems: 'flex-end',
  },
  userMessageColumn: {
    alignItems: 'flex-end',
    gap: theme.spacing[2],
  },
  sentAttachmentThumb: {
    width: 64,
    height: 64,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.linen[100],
  },
  userMessage: {
    backgroundColor: theme.colors.white,
    borderWidth: 1,
    borderColor: theme.colors.grey[100],
    borderTopStartRadius: theme.borderRadius.lg, // 16
    borderTopEndRadius: theme.borderRadius.lg,
    borderBottomStartRadius: theme.borderRadius.lg,
    borderBottomEndRadius: 4,
    paddingHorizontal: theme.spacing[3], // 12
    paddingVertical: theme.spacing[3], // 12
    maxWidth: '80%',
  },
  userMessageText: {
    ...theme.typography.textStyles.p2,
    color: theme.colors.grey[900],
  },
  assistantMessage: {
    maxWidth: '100%',
  },
  tabRow: { flexDirection: 'row', marginBottom: theme.spacing[3], gap: theme.spacing[2] },
  tab: { flex: 1, padding: theme.spacing[2], borderBottomWidth: 2, borderBottomColor: theme.colors.grey[100] },
  activeTab: { borderBottomColor: theme.colors.yale[700] },
  tabText: { ...theme.typography.textStyles.p2, color: theme.colors.grey[900], textAlign: 'center' },
  referenceList: { gap: theme.spacing[2] },
  referenceCard: { backgroundColor: theme.colors.linen[100], borderRadius: theme.borderRadius.md, padding: theme.spacing[3] },
  referenceTitle: { ...theme.typography.textStyles.subtitle1, color: theme.colors.grey[900] },
  referenceText: { ...theme.typography.textStyles.p2, color: theme.colors.grey[600] },
  thinkingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing[2], // 8
    marginBottom: theme.spacing[4], // 16
  },
  thinkingText: {
    flex: 1,
    ...theme.typography.textStyles.p2,
    color: theme.colors.grey[400],
  },
  imagesRow: {
    marginTop: theme.spacing[4], // 16
  },
  imagesRowContent: {
    gap: theme.spacing[4], // 16
  },
  citationImage: {
    width: 170,
    height: 150,
    borderRadius: theme.borderRadius.lg, // 16
    backgroundColor: theme.colors.grey[50],
  },
  imageAttribution: {
    fontSize: 10,
    color: colors.text.tertiary,
    marginTop: spacing[1],
    maxWidth: 120,
  },
  failedBlock: {
    marginTop: theme.spacing[2], // 8
    gap: theme.spacing[3], // 12
  },
  failedText: {
    ...theme.typography.textStyles.p2,
    color: theme.colors.grey[600],
  },
  retryButton: {
    flexDirection: 'row',
    alignSelf: 'flex-start',
    alignItems: 'center',
    gap: theme.spacing[2], // 8
    backgroundColor: theme.colors.yale[700],
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[4], // 16
    paddingVertical: theme.spacing[2], // 8
  },
  retryButtonText: {
    ...theme.typography.textStyles.subtitle2,
    color: theme.colors.white,
  },
  followUpSection: {
    gap: theme.spacing[4], // 16
    marginTop: theme.spacing[4], // 16
  },
  followUpHeader: {
    fontFamily: theme.typography.fontFamily.lora,
    fontWeight: '600',
    fontSize: 16,
    lineHeight: 22,
    color: theme.colors.grey[900],
  },
  followUpCard: {
    alignSelf: 'stretch',
    backgroundColor: theme.colors.white,
    borderWidth: 1,
    borderColor: theme.colors.grey[100],
    borderRadius: theme.borderRadius.input, // 16
    overflow: 'hidden',
  },
  followUpRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing[3], // 12
    paddingHorizontal: theme.spacing[4], // 16
    paddingVertical: theme.spacing[3], // 12
  },
  followUpRowDivider: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.grey[50], // #EBEBEB
  },
  followUpRowText: {
    flex: 1,
    fontFamily: theme.typography.fontFamily.interRegular,
    fontWeight: '400',
    fontSize: 16,
    lineHeight: 24,
    color: theme.colors.grey[900],
  },
  messageActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing[4], // 16
    marginTop: theme.spacing[3], // 12
  },
  actionButton: {
    padding: theme.spacing[1], // 4
  },
});
