import assert from 'node:assert/strict';
import test from 'node:test';
import { attachmentView } from '../attachment-status.mjs';

test('attachment sidebar directs the selected unattached chat to /attach only', () => {
  const status = { state: 'not_attached', sessionId: 'ses_selected' };
  assert.equal(attachmentView(status, 'ses_selected').detail, 'Use /attach');
  assert.equal(attachmentView(status, 'ses_other').detail, '');
});
