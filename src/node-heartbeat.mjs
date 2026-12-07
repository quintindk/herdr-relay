import { nodeHeartbeatPayload } from './node-discovery.mjs';
import { withSpan } from './telemetry.mjs';

export function nodeHeartbeat({ journal, api, receivers, bindings, availability, reportError, machine, advertisedAgents = new Map() }) {
  const remember = agent => {
    if (agent.deletedAt) { advertisedAgents.delete(agent.id); return; }
    const previous = advertisedAgents.get(agent.id);
    if (!previous || agent.revision >= previous.revision) advertisedAgents.set(agent.id, { revision: agent.revision });
  };
  const drop = id => { advertisedAgents.delete(id); bindings.delete(id); };
  const forgetDeleted = agent => {
    drop(agent.id);
    receivers.markDeleted(agent);
  };
  const advertiseBindings = async (stamp, conversationId) => {
    if (!bindings.size) return;
    for (const { entity } of journal.cached('agent')) if (bindings.has(entity.id)) {
      if (entity.deletedAt) forgetDeleted(entity);
      else remember(entity);
    }
    const agents = [...bindings];
    let next = 0;
    const worker = async () => {
      while (next < agents.length) {
        const [agentId, binding] = agents[next++];
        try {
          await withSpan('node.advertise', { 'agent.id': agentId }, async () => {
            if (receivers.isDeleted(agentId)) { drop(agentId); return; }
            const currentAvailability = await availability(binding);
            const fetchAgent = () => api('GET', `/v1/agents/${encodeURIComponent(agentId)}`);
            let revision = advertisedAgents.get(agentId)?.revision;
            if (revision === undefined) {
              const agent = await fetchAgent();
              if (agent.deletedAt) { forgetDeleted(agent); return; }
              remember(agent); revision = agent.revision;
            }
            const advertise = expectedRevision => api('POST', '/v1/commands', {
              key: `advertise:${agentId}:${stamp}`, action: 'agent.advertise',
              payload: { id: agentId, expectedRevision, availability: currentAvailability, conversationId: conversationId(agentId, binding),
                bindingRevision: binding.receiverGeneration ?? binding.runtime?.descriptor.generation ?? 1 },
            });
            let agent;
            try { agent = await advertise(revision); }
            catch (error) {
              if (error.status === 410) {
                drop(agentId);
                const tombstone = await fetchAgent();
                if (tombstone.deletedAt) forgetDeleted(tombstone);
                return;
              }
              if (!(error.status === 409 && ['stale_revision', 'agent_deleted'].includes(error.code))) throw error;
              const fresh = await fetchAgent();
              if (fresh.deletedAt) { forgetDeleted(fresh); return; }
              remember(fresh);
              agent = await advertise(fresh.revision);
            }
            if (agent.deletedAt) forgetDeleted(agent);
            else remember(agent);
          });
        } catch (error) {
          if (error.status === 410) drop(agentId);
          else reportError('node.advertise', error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, agents.length) }, worker));
  };
  const cycle = async (stamp, info, conversationId) => {
    try {
      try {
        await withSpan('node.heartbeat', {}, () => api('POST', '/v1/commands', {
          key: `heartbeat:${stamp}`, action: 'node.heartbeat', payload: nodeHeartbeatPayload(journal.nodeId, info, machine),
        }));
      } catch (error) { reportError('node.heartbeat', error); }
      await advertiseBindings(stamp, conversationId);
    } finally {
      for (const id of advertisedAgents.keys()) if (!bindings.has(id)) advertisedAgents.delete(id);
    }
  };
  return { remember, cycle };
}
