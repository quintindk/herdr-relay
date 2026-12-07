import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { readFile } from 'node:fs/promises';

// SDK exporters handle endpoints, compression, headers and HTTP serialisation.
// Own the agents so a short-lived caller can cancel requests at its one
// shutdown deadline instead of waiting for the SDK's next export attempt.
export function createOtlpTransport(env, codes, shutdownSignal) {
  const agents = new Set(), requests = new Set(), callbacks = new Set();
  const cancelled = Object.assign(new Error('Telemetry transport closed'), { code: 'RELAY_TELEMETRY_CLOSED' });
  const failure = { code: codes.FAILED, error: cancelled };

  shutdownSignal.addEventListener('abort', () => {
    // This includes periodic exports started before shutdown. Settle their SDK
    // callbacks immediately and reject later attempts with the same failure.
    for (const request of requests) request.destroy(cancelled);
    for (const agent of agents) agent.destroy();
    requests.clear();
    agents.clear();
    for (const callback of callbacks) callback(failure);
  }, { once: true });

  const agentFactory = signal => async protocol => {
    shutdownSignal.throwIfAborted();
    const secure = protocol === 'https:';
    const Base = secure ? HttpsAgent : HttpAgent;
    const agentOptions = { keepAlive: true, proxyEnv: env };
    if (secure) {
      await Promise.all(Object.entries({ ca: 'CERTIFICATE', cert: 'CLIENT_CERTIFICATE', key: 'CLIENT_KEY' }).map(async ([option, suffix]) => {
        const path = env[`OTEL_EXPORTER_OTLP_${signal}_${suffix}`] || env[`OTEL_EXPORTER_OTLP_${suffix}`];
        // If an explicitly configured credential is unavailable, fail closed.
        if (path) agentOptions[option] = await readFile(path, { signal: shutdownSignal });
      }));
      shutdownSignal.throwIfAborted();
    }
    const agent = new class extends Base {
      addRequest(request, options) {
        if (shutdownSignal.aborted) { request.destroy(cancelled); return; }
        requests.add(request);
        request.once('close', () => requests.delete(request));
        super.addRequest(request, options);
      }
    }(agentOptions);
    agents.add(agent);
    return agent;
  };

  return {
    agentFactory,
    wrap(exporter) {
      return {
        export(data, callback) {
          if (shutdownSignal.aborted) { callback(failure); return; }
          const finish = result => { if (callbacks.delete(finish)) callback(result); };
          callbacks.add(finish);
          try { exporter.export(data, finish); } catch (error) { finish({ code: codes.FAILED, error }); }
        },
        selectAggregationTemporality: exporter.selectAggregationTemporality?.bind(exporter),
        selectAggregation: exporter.selectAggregation?.bind(exporter),
        forceFlush: () => shutdownSignal.aborted ? Promise.resolve() : exporter.forceFlush?.(),
        shutdown: () => shutdownSignal.aborted ? Promise.resolve() : exporter.shutdown(),
      };
    },
  };
}
