import { Message } from './types';

/** Keep useful suggestions when a later message is still loading or has failed. */
export function lastFollowupMessageId(messages: Message[]): string | undefined {
  return [...messages].reverse().find(
    item => item.role === 'assistant' && item.status !== 'failed' && !!item.followUpQuestions?.length
  )?.id;
}
