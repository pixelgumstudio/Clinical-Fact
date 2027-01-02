import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, ScrollView, Linking, Modal, StyleSheet, Alert } from 'react-native';
import { theme } from '@clinicalfact/design-system';
import { Icon } from '@clinicalfact/design-system';
import api, { MedicalChatGroundingSource, MedicalChatSource } from '../../../services/api';
import { formatSourceMeta, hostnameOf } from './citationHelpers';
import { sheetChromeStyles } from './sheetChromeStyles';
import { useTranslation } from 'react-i18next';

interface ChatCitationsSheetProps {
  /** Null keeps the sheet closed. */
  sources: MedicalChatSource[] | null;
  /** Web pages the answer drew on; listed after the citations and opened in the browser. */
  webSources?: MedicalChatGroundingSource[];
  onClose: () => void;
}

/** "Check citations" sheet — opened by tapping the sources row, a citation pill, or the "Thinking..."
 *  disclosure row on an assistant message. */
export const ChatCitationsSheet: React.FC<ChatCitationsSheetProps> = ({ sources, webSources = [], onClose }) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<number | null>(null);
  useEffect(() => { setExpanded(null); }, [sources]);
  const openPage = async (source: MedicalChatSource) => {
    if (!source.fileId || !source.page) return;
    try {
      const result = await api.getUploadedFileUrl(source.fileId);
      if (!result.success || !result.data?.url) throw new Error('File unavailable');
      await Linking.openURL(`${result.data.url}#page=${source.page}`);
    } catch {
      Alert.alert(t('chat.citations.openFailed'), t('common.pleaseTryAgain'));
    }
  };
  // Headings only help when there are two groups to tell apart.
  const showHeadings = !!sources?.length && webSources.length > 0;

  return (
    <Modal
      visible={!!sources}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <TouchableOpacity style={sheetChromeStyles.overlay} activeOpacity={1} onPress={onClose}>
        <TouchableOpacity activeOpacity={1} style={sheetChromeStyles.sheet}>
          <View style={sheetChromeStyles.handle} />
          <View style={sheetChromeStyles.header}>
            <TouchableOpacity onPress={onClose} style={sheetChromeStyles.closeButton} activeOpacity={0.7}>
              <Icon name="close" size={20} color={theme.colors.grey[900]} />
            </TouchableOpacity>
            <Text style={sheetChromeStyles.title}>{t('chat.chatCitationsSheet.checkCitations')}</Text>
            <View style={sheetChromeStyles.closeButton} />
          </View>
          <ScrollView style={styles.citationsList} showsVerticalScrollIndicator={false}>
            {showHeadings && <Text style={styles.sectionLabel}>{t('chat.chatCitationsSheet.citations')}</Text>}
            {sources?.map((source) => (
              <TouchableOpacity
                key={source.index}
                style={styles.citationCard}
                onPress={() => source.page ? setExpanded(expanded === source.index ? null : source.index) : source.doi && Linking.openURL(source.doi)}
                activeOpacity={source.page || source.doi ? 0.7 : 1}
              >
                <View style={styles.citationCardText}>
                  <Text style={styles.citationCardMeta} numberOfLines={1}>
                    {formatSourceMeta(source)}
                  </Text>
                  <Text style={styles.citationCardTitle} numberOfLines={2}>{source.title}</Text>
                  {!!source.page && <Text style={styles.citationCardMeta}>{t('chat.citations.page', { page: source.page })}</Text>}
                  {expanded === source.index && !!source.excerpt && <Text selectable style={styles.citationCardMeta}>{source.excerpt}</Text>}
                  {expanded === source.index && !!source.fileId && !!source.page && (
                    <Text accessibilityRole="link" onPress={() => void openPage(source)} style={{ color: theme.colors.yale[700] }}>{t('chat.citations.openPage', { page: source.page })}</Text>
                  )}
                </View>
                <Icon name="foward" size={16} color={theme.colors.grey[300]} />
              </TouchableOpacity>
            ))}

            {webSources.length > 0 && (
              <>
                {showHeadings && <Text style={styles.sectionLabel}>{t('chat.chatCitationsSheet.fromTheWeb')}</Text>}
                {webSources.map((source, i) => (
                  <TouchableOpacity
                    key={`web-${i}`}
                    style={styles.citationCard}
                    onPress={() => Linking.openURL(source.uri)}
                    activeOpacity={0.7}
                  >
                    <View style={styles.citationCardText}>
                      <Text style={styles.citationCardMeta} numberOfLines={1}>
                        {hostnameOf(source.uri)}
                      </Text>
                      <Text style={styles.citationCardTitle} numberOfLines={2}>{source.title}</Text>
                    </View>
                    <Icon name="foward" size={16} color={theme.colors.grey[300]} />
                  </TouchableOpacity>
                ))}
              </>
            )}
          </ScrollView>
        </TouchableOpacity>
      </TouchableOpacity>
    </Modal>
  );
};

const styles = StyleSheet.create({
  citationsList: {
    width: '100%',
    maxHeight: 420,
  },
  sectionLabel: {
    ...theme.typography.textStyles.label1,
    color: theme.colors.grey[600],
    marginBottom: theme.spacing[2], // 8
  },
  citationCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing[3], // 12
    backgroundColor: theme.colors.linen[100],
    borderRadius: theme.borderRadius.md, // 12
    padding: theme.spacing[4], // 16
    marginBottom: theme.spacing[3], // 12
  },
  citationCardText: {
    flex: 1,
    gap: theme.spacing[1.5],
  },
  citationCardMeta: {
    ...theme.typography.textStyles.caption1,
    color: theme.colors.grey[600],
  },
  citationCardTitle: {
    ...theme.typography.textStyles.subtitle1,
    color: theme.colors.grey[900],
  },
});
