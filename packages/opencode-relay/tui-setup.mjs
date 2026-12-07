import { randomUUID } from 'node:crypto';
import { createEvidenceRecorder } from './evidence-log.mjs';
import { RelayRuntime } from './rpc.mjs';
import { decisionPresenter } from './decision.mjs';
import { registerHumanInbox } from './human-inbox.mjs';
import { registerEnrolmentCommands } from './enrolment-commands.mjs';
import { registerHerdrSession } from './herdr-session.mjs';
import { registerAttachmentSidebar } from './attachment-sidebar.mjs';
import { registerStatusClock } from './status-clock.mjs';
import { initTelemetry, telemetryEnabled } from '../../src/telemetry.mjs';
import { withPluginOperation } from './operation-telemetry.mjs';

export async function setupTui(ctx, { renderAttachment, renderClock } = {}) {
    if (telemetryEnabled()) {
      const { releaseVersion } = await import('../../src/release-info.mjs');
      await initTelemetry({ serviceName: 'herdr-relay-tui', serviceVersion: releaseVersion });
    }
    const clientId = randomUUID();
    const rpc = ctx.client.rpc(RelayRuntime);
    const location = ctx.location ?? ctx.data.location.default();
    let closed = false;
    // Opt-in disposable smoke evidence. Never includes prompts or credentials.
    const record = createEvidenceRecorder(ctx.options.evidenceFile, { clientId });
    const sessionId = () => {
      const route = ctx.ui.router.current();
      return route.type === 'session' ? route.sessionID : null;
    };
    let stopClock = () => {};
    try { stopClock = registerStatusClock(ctx, { renderClock, record }); }
    catch { record({ type: 'status_clock_unavailable' }); }
    let stopAttachment = () => {};
    try { stopAttachment = await registerAttachmentSidebar(ctx, { selectedSession: sessionId, record, renderAttachment }); }
    catch {
      record({ type: 'attachment_sidebar_unavailable', sessionId: sessionId() });
      ctx.ui.toast.show({ title: 'Relay sidebar unavailable', message: 'Relay commands remain available. Check the plugin log before re-enabling the sidebar.', variant: 'error' });
    }
    const stopHumanInbox = registerHumanInbox(ctx, { clientId, selectedSession: sessionId, record });
    const stopEnrolment = registerEnrolmentCommands(ctx, { selectedSession: sessionId, record });
    const stopHerdr = registerHerdrSession(ctx, { selectedSession: sessionId, record });
    const decisions = decisionPresenter({ clientId, selectedSession: sessionId,
      readSource: async sessionID => {
        const page = await ctx.client.message.list({ sessionID, order: 'desc', type: 'user', limit: 1 });
        const message = page.data[0];
        // User role is not proof of a human. The result remains explicitly
        // unverified until native invocation provenance is integrated.
        return message && { id: message.id, type: message.type, text: message.text,
          createdAt: message.time.created, synthetic: message.metadata?.synthetic === true };
      },
      confirm: async options => {
        record({ type: 'decision_displayed', sessionId: sessionId() });
        return ctx.ui.dialog.confirm(options);
      },
    });
    const stop = rpc.events.on('notification', event => {
      if (closed || event.data.clientId !== clientId || event.data.sessionId !== sessionId() ||
        event.location?.directory !== location.directory) return;
      ctx.ui.toast.show({ message: event.data.message, variant: 'success', sessionID: event.data.sessionId });
      record({ type: 'notification', sessionId: event.data.sessionId });
    });
    ctx.keymap.layer(() => ({
      mode: 'global',
      commands: [{
        id: 'herdr.relay.status', title: 'Relay: runtime status', palette: true,
        slash: { name: 'relay-status' },
        run: () => withPluginOperation('tui.command.status', {}, async () => {
          const selected = sessionId();
          if (!selected || closed) return;
          const status = await rpc.inspect({}, { location });
          if (closed || sessionId() !== selected) return;
          record({ type: 'rpc', sessionId: selected, version: status.version });
          await rpc.notify({ clientId, sessionId: selected, message: `Relay: OpenCode ${status.version}` }, { location });
        }),
      }, {
        id: 'herdr.relay.diagnostic-confirm', title: 'Relay: diagnostic confirmation', palette: true,
        slash: { name: 'relay-diagnostic-confirm' },
        run: () => withPluginOperation('tui.command.diagnostic_confirm', {}, async fail => {
          const selected = sessionId();
          if (!selected || closed) return;
          const page = await ctx.client.message.list({ sessionID: selected, order: 'desc', type: 'user', limit: 1 });
          if (closed || sessionId() !== selected || !page.data[0]) return;
          try {
            const receipt = await decisions.present({ requestId: randomUUID(), sessionId: selected,
              sourceMessageId: page.data[0].id, action: 'diagnostic confirmation', targetId: 'diagnostic-only',
              revision: '1', details: 'Confirm the disposable UI probe. This does not authorise or change any task.' });
            record({ type: 'decision', sessionId: selected, decision: receipt.decision,
              authority: receipt.authority, proposalDigest: receipt.proposalDigest });
          } catch (error) {
            fail?.();
            record({ type: 'decision_refused', sessionId: selected, reason: error.code ?? 'decision_failed' });
          }
        }),
      }],
    }));
    record({ type: 'loaded', sessionId: sessionId(), enrolmentCommandsVersion: 3 });
    return () => {
      if (closed) return;
      closed = true;
      decisions.dispose();
      stopClock();
      stopAttachment();
      stopHumanInbox();
      stopEnrolment();
      stopHerdr();
      stop();
      record({ type: 'disposed' });
    };
}
