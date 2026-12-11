/**
 * Which pending approvals of a conversation no message names: the ones buddi
 * raised outside a call (a reader's model download), listed for the dock.
 */
import { describe, expect, it } from 'vitest';
import { raisedOutsideCalls } from './chat.js';

const download = { id: '11111111-1111-4111-8111-111111111111', tool: 'runtimes.download', state: 'pending' };
const send = { id: '22222222-2222-4222-8222-222222222222', tool: 'mail.send', state: 'pending' };
const secret = { id: '33333333-3333-4333-8333-333333333333', tool: 'secrets.use', state: 'pending' };

describe('approvals raised outside a call', () => {
  it('lists a pending card no message names, and leaves a gated call\'s and a secret use\'s to their calls', () => {
    const messages = [
      { raw: [{ type: 'artifact_ref', artifactId: 'f1' }, { type: 'text', text: 'what does this say?' }] },
      { raw: [{ type: 'tool_result', tool_use_id: 't1', content: `awaiting owner approval (action ${send.id}); this effect has not happened` }] },
      { raw: JSON.stringify([{ type: 'tool_result', tool_use_id: 't2', content: JSON.stringify({ pending: true, actionId: secret.id }) }]) },
    ];
    expect(raisedOutsideCalls([download, send, secret], messages)).toEqual([{ approvalId: download.id, tool: 'runtimes.download' }]);
  });

  it('lists nothing decided or expired', () => {
    expect(raisedOutsideCalls([{ ...download, state: 'approved' }, { ...download, state: 'expired' }], [])).toEqual([]);
  });
});
