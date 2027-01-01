// Lifetime free allowances. chats counts document sessions; medicalChats counts questions across all chats.
export const FREE_TIER_LIMITS = {
  notes: 1,
  quizzes: 1,
  flashcards: 1,
  chats: 1,
  medicalChats: 2,
} as const;

export type QuotaFeature = 'notes' | 'quizzes' | 'flashcards' | 'chats' | 'medicalChats';
