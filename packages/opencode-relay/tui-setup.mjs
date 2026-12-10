import { randomUUID } from 'node:crypto';
import { createEvidenceRecorder } from './evidence-log.mjs';
import { registerEnrolmentCommands } from './enrolment-commands.mjs';
import { registerHerdrSession } from './herdr-session.mjs';
import { registerAttachmentSidebar } from './attachment-sidebar.mjs';
import { registerStatusClock } from './status-clock.mjs';
import { initTelemetry, telemetryEnabled } from '../../src/telemetry.mjs';

export async function setupTui(ctx, { renderAttachment, renderClock, runEnrolmentCli } = {}) {
    if (telemetryEnabled()) {
      const { releaseVersion } = await import('../../src/release-info.mjs');
      await initTelemetry({ serviceName: 'herdr-relay-tui', serviceVersion: releaseVersion });
    }
    const clientId = randomUUID();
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
    const stopEnrolment = registerEnrolmentCommands(ctx, { selectedSession: sessionId, record, runCli: runEnrolmentCli, refreshSidebar: stopAttachment.refresh });
    const stopHerdr = registerHerdrSession(ctx, { selectedSession: sessionId, record });
    record({ type: 'loaded', sessionId: sessionId(), enrolmentCommandsVersion: 4 });
    return () => {
      if (closed) return;
      closed = true;
      stopClock();
      stopAttachment();
      stopEnrolment();
      stopHerdr();
      record({ type: 'disposed' });
    };
}
