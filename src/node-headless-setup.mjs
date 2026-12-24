import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { digest, requireValue } from './protocol.mjs';
import { NativeReceivers } from './native-receivers.mjs';
import { nativeConnection } from './native-enrol.mjs';
import { writePrivateJson } from './private-files.mjs';
import { HeadlessAccess, accessReferences } from '../packages/opencode-relay/headless-access.mjs';
import { setupTerminal, headlessProbeId, headlessAccessBlockers } from './headless-setup-contract.mjs';
import { headlessSessionPermissions } from './headless-permissions.mjs';
import { inspectContract } from './node-headless-contract.mjs';

export async function assertHeadlessAccess(api, client, setupId, directory, authority) {
  authority ??= await api('GET', `/v1/headless_setups/${encodeURIComponent(setupId)}/authority`);
  const check = await client.rpc(HeadlessAccess).check(accessReferences(authority.grant), { location: { directory } });
  requireValue(check.allowed, check.blocker, 'Existing authorised integration is unavailable or changed');
  return { ...authority, check };
}

export async function tickHeadlessSetups(journal, api, config, load, resolveBinding, dependencies = {}) {
  const records = new NativeReceivers(journal);
  const native = dependencies.native ?? (() => nativeConnection({ serviceRegistration: config.headless?.serviceRegistration }));
  for (const setup of records.list('headless-setup')) {
    const recoveringAccess = setup.state === 'blocked' && headlessAccessBlockers.includes(setup.blocker);
    let op = records.get(`headless-op:${setup.id}`) ?? { phase: 'requested', attempt: setup.attempt ?? 1 };
    if ((setup.attempt ?? 1) > (op.attempt ?? 1)) op = { ...op, attempt: setup.attempt, phase: op.binding ? 'binding' : 'requested' };
    const commandKey = action => `headless:${setup.id}:${setup.attempt ?? 1}:${action}`;
    const finishingActivation = setup.state === 'ready' && op.phase === 'activating';
    if (setupTerminal.includes(setup.state) && !recoveringAccess && !finishingActivation) continue;
    let activationConfirmed = finishingActivation ||
      op.phase === 'activating' && journal.receipt(commandKey('headless.activate'))?.state === 'recorded';
    const save = patch => {
      const current = records.get(`headless-op:${setup.id}`);
      const binding = current?.binding?.id === op.binding?.id ? current?.binding : op.binding;
      op = records.put(`headless-op:${setup.id}`, { ...op, ...(binding && { binding }), ...patch });
    };
    const command = async (action, payload = { id: setup.id }) => {
      const key = commandKey(action);
      journal.queue({ key, action, payload }); await journal.flush(api);
      const receipt = journal.receipt(key);
      requireValue(receipt?.state === 'recorded', receipt?.error ?? 'headless_publication_pending', 'Headless setup mutation is not confirmed');
      return receipt.receipt;
    };
    try {
      requireValue(config.identityVersion === 2, 'stable_node_required', 'Stable joined node required');
      requireValue(realpathSync(setup.directory) === setup.directory && statSync(setup.directory).isDirectory(), 'headless_directory_changed', 'Workspace must remain canonical');
      const connection = await native();
      const { grant, check, secretsPolicy = null } = await assertHeadlessAccess(api, connection.client, setup.id, setup.directory);
      if (setup.connectionRebind) inspectContract(journal, setup, grant);
      const contract = join(setup.directory, grant.contract);
      requireValue(existsSync(contract) && realpathSync(contract) === contract && statSync(contract).isFile(), 'job_contract_missing', 'Exact workspace job skill must exist without symlink redirection');
      const contractDigest = digest(readFileSync(contract, 'utf8'));
      if (recoveringAccess) {
        // The owning node recovers access without a live coordinator or grant
        // rewrite. Never retry a business run or an unrelated readiness failure.
        if (!(await api('GET', '/v1/info')).features?.activeProviderConnections) continue;
        const existing = async path => {
          try { return await api('GET', path); } catch (error) { if (error.status !== 404) throw error; return null; }
        };
        const probe = await existing(`/v1/executions/${headlessProbeId(setup)}`);
        if (probe && !['completed', 'cancelled', 'failed', 'rejected'].includes(probe.state)) continue;
        if ((await existing(`/v1/schedules/${setup.scheduleId}`))?.cancelled) continue;
        await command('headless.retry_access', { id: setup.id, expectedRevision: setup.revision });
        save({ blocker: null }); continue;
      }
      const mcpTools = (check.mcpToolIds ?? []).map(id => ({ id }));
      const permissionsFor = readiness => headlessSessionPermissions({ ...grant, readiness }, mcpTools, { secretsPolicy });
      const updatePermissions = permissions => connection.client.session.update({ sessionID: setup.sessionId, permissions });
      const saveProbePermissions = () => {
        const probePermissions = permissionsFor(true);
        if (digest(probePermissions) !== digest(op.binding.sessionPermissions ?? [])) {
          save({ binding: { ...op.binding, sessionPermissions: probePermissions } });
        }
        return probePermissions;
      };
      if (op.phase === 'requested') {
        const probePermissions = permissionsFor(true);
        let session;
        try { session = await connection.client.session.get({ sessionID: setup.sessionId }); }
        catch (error) { if (error.status !== 404 && !['NotFoundError', 'SessionNotFoundError'].includes(error._tag ?? error.name)) throw error; }
        if (!session) session = await connection.client.session.create({ id: setup.sessionId, location: { directory: setup.directory }, title: setup.name,
          model: { providerID: grant.model.providerID, id: grant.model.id }, permissions: probePermissions, metadata: { relayHeadlessSetup: setup.id } });
        requireValue(session.metadata?.relayHeadlessSetup === setup.id && session.location.directory === setup.directory && !session.parentID && !session.time.archived,
          'headless_session_conflict', 'Do not adopt or replace an unrelated session');
        const authFile = join(config.stateDirectory, `headless-auth-${digest(setup.id)}.json`);
        writePrivateJson(authFile, { password: connection.password });
        const binding = { id: setup.bindingId, agentId: setup.agentId, name: setup.name, mode: 'headless', harness: 'opencode-v2', reserved: true,
          headlessSetupId: setup.id, url: connection.url, authFile, directory: setup.directory, sessionPermissions: probePermissions,
          ...(config.headless?.serviceRegistration && { serviceRegistration: config.headless.serviceRegistration }),
          identity: { sessionId: session.id, projectId: session.projectID, directory: setup.directory, createdAt: session.time.created } };
        // Journal the complete binding before registration/hot-loading. No node.json rewrite/restart.
        save({ binding, contractDigest, accessDigest: check.accessDigest, phase: 'binding' });
        continue;
      }
      if (op.phase === 'binding') {
        saveProbePermissions();
        await command('headless.register'); await load(op.binding); save({ phase: 'probe' }); continue;
      }
      if (op.phase === 'probe') {
        const agent = await api('GET', `/v1/agents/${setup.agentId}`);
        if (agent.availability !== 'available' || agent.conversationId !== setup.sessionId) continue;
        // A retry can reuse a loaded session that previously ran active jobs.
        await updatePermissions(saveProbePermissions());
        await command('headless.probe'); save({ phase: 'checking', deadline: Date.now() + 60000 }); continue;
      }
      if (op.phase === 'checking') {
        const probe = await api('GET', `/v1/executions/${headlessProbeId(setup)}`);
        if (['failed', 'cancelled', 'rejected'].includes(probe.state)) throw Object.assign(Error('Readiness execution did not succeed'), { code: 'readiness_execution_failed' });
        if (probe.state !== 'completed') {
          requireValue(Date.now() < op.deadline, 'readiness_timeout', 'Bounded readiness probe timed out; schedule remains absent'); continue;
        }
        const binding = await resolveBinding(setup.agentId);
        requireValue(binding, 'headless_binding_unavailable', 'Prepared worker is not loaded');
        const work = journal.work(probe.id), snapshot = await binding.native.snapshot();
        requireValue(work?.invocation && work.observation?.state === 'finished' && work.observation.outcome === 'succeeded', 'readiness_terminal_missing', 'Correlated native terminal evidence required');
        const begin = snapshot.messages.findIndex(m => m.id === work.invocation.messageId);
        const end = snapshot.messages.findIndex(m => m.id === work.observation.messageId);
        requireValue(begin >= 0 && end > begin, 'readiness_terminal_missing', 'Probe transcript bounds must be exact');
        const tools = snapshot.messages.slice(begin + 1, end).filter(m => m.type === 'assistant').flatMap(m => m.content.filter(c => c.type === 'tool'));
        const read = tools.find(t => t.name === 'relay_headless_permissions' && t.state.status === 'completed' &&
          digest(t.state.metadata?.headlessPermissions) === digest(grant.permissions) && t.state.metadata?.headlessSetupId === setup.id);
        requireValue(read && read.state.content?.length && read.state.metadata?.isError !== true, 'permissions_readiness_not_proven', 'A successful native capability inspection is required, not a model-authored success claim');
        requireValue(tools.some(t => t.name === 'relay_work_submit' && t.state.status === 'completed'), 'readiness_submission_missing', 'Actual native result submission required');
        let capabilities;
        if (grant.capabilities) {
          const row = journal.db.prepare('SELECT value FROM settings WHERE key=?').get(`headless-capability-proof:${probe.id}:${probe.runId}`);
          const proof = row && JSON.parse(row.value);
          requireValue(proof && tools.some(t => t.name === 'relay_headless_capabilities' && t.state.status === 'completed' && t.state.metadata?.headlessCapabilitiesDigest === proof.digest),
            'headless_capabilities_unverified', 'Actual scoped task/artifact capability canaries are required before activation');
          capabilities = { taskDigest: proof.task.digest, fileDigest: proof.files.digest, digest: proof.digest };
        }
        // Journal the proven activation before the backend can publish a ready event.
        save({ phase: 'activating', activationReceipt: { nativeTerminalId: work.observation.messageId,
          permissionsToolCallId: read.id, permissions: grant.permissions,
          accessDigest: check.accessDigest, ...(capabilities ? { capabilities } : {}) } });
      }
      if (op.phase === 'activating') {
        if (!activationConfirmed) await command('headless.activate', { id: setup.id, receipt: op.activationReceipt });
        activationConfirmed = true;
        const activePermissions = permissionsFor(false);
        await updatePermissions(activePermissions);
        save({ phase: 'ready', activationReceipt: null, binding: { ...op.binding, sessionPermissions: activePermissions } });
      }
    } catch (error) {
      // Activation is committed. A failed native update must not block or re-probe the ready worker.
      if (activationConfirmed) continue;
      if (['headless_publication_pending', 'headless_not_ready'].includes(error.code)) continue;
      if (recoveringAccess && (!error.code || error.status >= 500 || [...headlessAccessBlockers, 'headless_grant_inactive', 'headless_probe_unsettled'].includes(error.code))) continue;
      const blocker = /^[a-z][a-z0-9_]{1,95}$/.test(error.code ?? '') ? error.code : 'native_setup_unavailable';
      // No raw errors, provider bodies, credential material or MCP content is published.
      await command('headless.block', { id: setup.id, reason: blocker });
      save({ phase: 'blocked', blocker });
    }
  }
}
