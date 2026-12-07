import { recordOperationMetric, telemetryEnabled, withSpan } from '../../src/telemetry.mjs';

// A handled failure can retain its existing return value, toast or fallback
// while still being visible in both the span and the metric.
export function withPluginOperation(name, options, run, { metricName = name, attributes } = {}) {
  if (!telemetryEnabled()) return run();
  return withSpan(name, options, async span => {
    const started = performance.now();
    let status = 'ok';
    const fail = () => { status = 'error'; span.setStatus({ code: 2 }); };
    try { return await run(fail); }
    catch (error) { status = 'error'; throw error; }
    finally { recordOperationMetric({ name: metricName, durationMs: performance.now() - started, status, attributes }); }
  });
}
