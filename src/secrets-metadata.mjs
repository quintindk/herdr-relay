// Console projections accept only the documented metadata fields and their
// scalar/array shapes. Never serialise a provider or audit row wholesale.
const text = value => typeof value === 'string' ? value : null;
const strings = values => Array.isArray(values) ? values.filter(value => typeof value === 'string') : [];

export const secretMetadata = item => ({ id: text(item.id), key: text(item.key), projectId: text(item.projectId), projectName: text(item.projectName),
  fields: strings(item.fields), allowedOrigins: strings(item.allowedOrigins), totpFields: strings(item.totpFields),
  hasNote: item.hasNote === true, invalidFormat: item.invalidFormat === true });

export const secretAuditMetadata = item => ({ id: text(item.id), at: text(item.at), actorType: text(item.actorType), actorId: text(item.actorId),
  agentId: text(item.agentId), nodeId: text(item.nodeId), key: text(item.key), project: text(item.project), fields: strings(item.fields),
  mode: text(item.mode), origin: text(item.origin), reason: text(item.reason), decision: text(item.decision) });
