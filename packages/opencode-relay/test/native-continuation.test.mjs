import assert from 'node:assert/strict';
import test from 'node:test';
import { observeV2 } from '../native.mjs';
import { supportingInput } from '../native-input.mjs';

const interrupted = 'The previous response was interrupted. Continue from where you left off without repeating completed content.';
const limited = 'Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.';
const invocation = { messageId: 'owned', prompt: 'Prepare the assigned source', priorMessageIds: [] };
const user = { id: 'owned', type: 'user', text: invocation.prompt };
const failed = { id: 'failed', type: 'assistant', time: { created: 1, completed: 2 }, finish: 'error',
  error: { type: 'provider.unknown', message: 'Fixture incomplete stream' }, content: [] };
const notice = { id: 'continue', type: 'synthetic', time: { created: 3 }, text: interrupted };
const terminal = { id: 'terminal', type: 'idle', outcome: 'succeeded' };
const snapshot = messages => ({ messages, idle: true, inbox: [] });

test('native incomplete-stream and output-limit continuations support the same owned turn without becoming human input', () => {
  for (const [assistant, continuation] of [[failed, notice],
    [{ ...failed, finish: 'length', error: undefined }, { ...notice, text: limited }]]) {
    assert.equal(supportingInput(continuation, [assistant]), true);
    for (const interactive of [false, true]) {
      const result = observeV2(snapshot([user, assistant, continuation, terminal]), { ...invocation, interactive });
      assert.equal(result.state, 'finished'); assert.equal(result.messageId, terminal.id);
      if (interactive) {
        assert.deepEqual(result.interaction.inputIds, []);
        assert.equal(result.interaction.anchorId, user.id);
      }
    }
    assert.equal(observeV2(snapshot([user, assistant, continuation]), invocation).state, 'observed');
  }
});

test('synthetic messages, marked text parts and system reminders do not conflict or become human input', () => {
  for (const message of [
    { ...notice, text: 'New OpenCode continuation wording', metadata: { source: 'shell' } },
    { id: 'part', type: 'user', parts: [{ type: 'text', text: 'Resume', synthetic: true }] },
    { id: 'reminder', type: 'user', text: '<system-reminder>Different Plan mode wording</system-reminder>' },
  ]) {
    assert.equal(supportingInput(message), true);
    for (const interactive of [false, true]) {
      const result = observeV2(snapshot([user, message, terminal]), { ...invocation, interactive });
      assert.equal(result.state, 'finished');
      if (interactive) assert.deepEqual(result.interaction.inputIds, []);
    }
  }
  assert.equal(supportingInput({ ...notice, type: 'user' }), false);
});

test('native continuation cannot hide unsettled tools, a model change or foreign work', () => {
  const tool = { id: 'running', type: 'assistant', content: [{ type: 'tool', state: { status: 'running' } }] };
  assert.equal(observeV2(snapshot([user, tool, failed, notice, terminal]), invocation).reason, 'awaiting_tool_settlement');
  for (const boundary of [
    { type: 'user', text: 'Peer work', metadata: { herdrRelayInvocation: 'peer' } },
    { type: 'model-switched' }, { type: 'location-switched' }, { type: 'agent-switched' },
  ]) assert.equal(observeV2(snapshot([user, { id: 'boundary', ...boundary }, failed, notice, terminal]),
    { ...invocation, interactive: true }).state, 'conflict');
});
