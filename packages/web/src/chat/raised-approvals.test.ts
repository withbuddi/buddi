/**
 * A card buddi raised in a conversation outside any call (a reader's model
 * download) is docked with the others, once, with no Canvas tab to point at.
 */
import { describe, expect, it } from 'vitest';
import { pendingApprovals, raisedApprovals } from './thread-actions';
import type { ChatConversation } from './types';

const conversation = (over: Partial<ChatConversation> = {}): ChatConversation => ({
  conversationId: 'c1', agentId: 'scout', messages: [], ...over,
}) as ChatConversation;

describe('raised approvals in the chat dock', () => {
  it('docks a card raised outside a call, with no tool call behind it', () => {
    const raised = conversation({ raisedApprovals: [{ approvalId: 'a-1', tool: 'runtimes.download' }] });
    expect(raisedApprovals(raised)).toEqual([{ approvalId: 'a-1', toolUseId: '' }]);
    expect(pendingApprovals(raised, [])).toEqual([{ approvalId: 'a-1', toolUseId: '' }]);
    expect(raisedApprovals(conversation())).toEqual([]);
    expect(raisedApprovals(null)).toEqual([]);
  });
});
