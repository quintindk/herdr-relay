import assert from 'node:assert/strict';
import test from 'node:test';
import { attachmentView } from '../attachment-status.mjs';

test('attachment sidebar directs the selected unattached chat to /attach only', () => {
  const status = { state: 'not_attached', sessionId: 'ses_selected', remote: true, matrixUsername: 'another-agent' };
  assert.equal(attachmentView(status, 'ses_selected').detail, 'Use /attach');
  assert.equal(attachmentView(status, 'ses_other').detail, '');
});

test('attachment sidebar shows Matrix on or off when available, leaving unconfigured chats unchanged', () => {
  const status = { state: 'attached', sessionId: 'ses_selected', obligations: 0 };
  const view = matrix => attachmentView({ ...status, ...matrix }, 'ses_selected').detail;
  assert.equal(view({ remote: false, matrixAvailable: true }), '0 outstanding · Matrix: off');
  assert.equal(view({ remote: true, matrixUsername: 'lisa', matrixAvailable: true }), '0 outstanding · Matrix: @lisa');
  assert.equal(view({ remote: true, matrixUsername: 'lisa', matrixAvailable: false }), '0 outstanding · Matrix: @lisa');
  assert.equal(view({ remote: false, matrixAvailable: false }), '0 outstanding');
  assert.equal(attachmentView(status, 'ses_other').detail, '');
});
