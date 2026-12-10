// Pure decision: how a client's reaction moves the conversation in the list.
// Deno-compatible: no external imports, no database/network access.
//
// last_client_message_at is deliberately absent: Meta only documents messages
// and calls as opening the 24h window. Marking it open on a reaction would make
// the CRM allow free-form sends that Meta rejects with 131047.

export interface ReactionConversationInput {
  emoji: string;
  reactionTime: Date;
  lastMessageAt: string | null | undefined;
  alreadyHadSameReaction: boolean;
}

export interface ReactionConversationUpdate {
  last_message_at: string;
  last_message_preview: string;
  last_message_is_from_me: false;
  is_unread: true;
}

export function buildReactionConversationUpdate(
  input: ReactionConversationInput,
): ReactionConversationUpdate | null {
  const { emoji, reactionTime, lastMessageAt, alreadyHadSameReaction } = input;
  const time = reactionTime.getTime();

  if (!emoji || alreadyHadSameReaction || Number.isNaN(time)) return null;
  if (lastMessageAt && time <= new Date(lastMessageAt).getTime()) return null;

  return {
    last_message_at: reactionTime.toISOString(),
    last_message_preview: `Reagiu ${emoji}`,
    last_message_is_from_me: false,
    is_unread: true,
  };
}
