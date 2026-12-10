import assert from 'node:assert/strict';
import test from 'node:test';
import { setupTui } from '../tui-setup.mjs';
import { RelayRuntime } from '../rpc.mjs';

test('TUI registers only enrol, attach and matrix alongside the sidebar and clock slots', async () => {
  const commands = [], slots = new Set(), subscriptions = new Set(), requests = [];
  const ctx = { options: { ownerContextFile: '/private/operator.json' }, location: { directory: '/workspace' },
    ui: { router: { current: () => ({ type: 'session', sessionID: 'ses_current' }) },
      slot: ({ append }) => { slots.add(append); return () => slots.delete(append); } },
    client: { rpc: contract => {
      assert.equal(contract, RelayRuntime);
      return { attachment: async (input, scope) => {
        requests.push({ input, scope });
        return { ...input, state: 'not_attached' };
      } };
    } }, keymap: { layer: factory => commands.push(...factory().commands) },
    storage: { store: (_name, { initial }) => [initial, async () => {}] },
    data: { on: (_name, fn) => { subscriptions.add(fn); return () => subscriptions.delete(fn); } } };
  const dispose = await setupTui(ctx, { renderAttachment() {}, renderClock() {}, runEnrolmentCli: async () => [] });
  try {
    assert.deepEqual(commands.map(command => command.slash?.name), ['enrol', 'attach', 'matrix']);
    assert.deepEqual([...slots], ['home.footer.status', 'prompt.footer.status', 'sidebar.content']);
    assert.deepEqual(requests, [{ input: { sessionId: 'ses_current' }, scope: { location: ctx.location } }]);
  } finally { dispose(); }
  assert.equal(slots.size, 0);
  assert.equal(subscriptions.size, 0);
});
