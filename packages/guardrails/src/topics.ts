import type { ChatMessage } from '@tomato/shared';

export interface TopicCheckResult {
  blocked: boolean;
  topic: string | null;
  reason: string | null;
}

function messageText(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.role === 'user' || m.role === 'system')
    .map((m) => {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content
          .filter((p) => p.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text!)
          .join(' ');
      }
      return '';
    })
    .join('\n')
    .toLowerCase();
}

export function checkBlockedTopics(messages: ChatMessage[], blockedTopics: string[]): TopicCheckResult {
  if (!blockedTopics || blockedTopics.length === 0) {
    return { blocked: false, topic: null, reason: null };
  }
  const haystack = messageText(messages);
  for (const rawTopic of blockedTopics) {
    const topic = rawTopic.trim().toLowerCase();
    if (!topic) continue;
    // Match phrase directly or word-boundary token
    const escaped = topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = topic.includes(' ') ? new RegExp(escaped, 'i') : new RegExp(`\\b${escaped}\\b`, 'i');
    if (re.test(haystack) || haystack.includes(topic)) {
      return {
        blocked: true,
        topic: rawTopic,
        reason: `Request blocked by team policy: topic "${rawTopic}" is not allowed.`,
      };
    }
  }
  return { blocked: false, topic: null, reason: null };
}
