// OpenCode can persist synthetic input as a separate message or a marked text part.
const reminder = text => typeof text === 'string' && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(text);
export function supportingInput(message) {
  if (message?.type === 'synthetic') return true;
  if (message?.type !== 'user') return false;
  const parts = (message.content ?? message.parts ?? []).filter?.(part => part.type === 'text') ?? [];
  return message.synthetic === true || message.metadata?.synthetic === true ||
    (parts.length ? parts.every(part => part.synthetic === true || reminder(part.text)) : reminder(message.text));
}

export const terminalShellStatuses = new Set(['exited', 'timeout', 'killed']);

// TUI `!` shell output is passive context, not human input or a tool receipt.
function userShellCompletionInput(message, preceding) {
  if (message?.type !== 'synthetic') return false;
  const metadata = message.metadata;
  if (metadata?.source !== 'shell' || typeof metadata.shellID !== 'string' || !/^sh_[A-Za-z0-9_-]+$/.test(metadata.shellID) ||
    !['completed', 'failed', 'cancelled'].includes(metadata.state)) return false;
  return !Object.hasOwn(metadata, 'herdrRelayInvocation') && !Object.hasOwn(metadata, 'notification') && !Object.hasOwn(metadata, 'synthetic') &&
    preceding.some(entry => entry?.type === 'shell' && entry.shellID === metadata.shellID && terminalShellStatuses.has(entry.status));
}

export function passiveShellInboxItem(item, messages) {
  return item?.type === 'synthetic' && userShellCompletionInput({ type: 'synthetic', metadata: item.payload?.metadata }, messages);
}

export function blockingInboxItems(inbox, messages, { idle = true } = {}) {
  if (!Array.isArray(inbox)) return [];
  if (!idle) return inbox;
  return inbox.filter(item => !passiveShellInboxItem(item, messages));
}

// Native user input is collaboration only inside a verified interactive binding.
// Relay/peer envelopes and synthetic prose never become human permission.
export function humanInput(message) {
  const metadata = message?.metadata ?? {};
  return message?.type === 'user' && typeof message.text === 'string' && !!message.text.trim() &&
    !metadata.herdrRelayInvocation && !Object.hasOwn(metadata, 'herdrRelayRunResult') &&
    !supportingInput(message) && !metadata.synthetic && !metadata.notification && !metadata.source &&
    (!Object.hasOwn(metadata, 'herdrRelayMatrixChat') || metadata.matrixOwnerOriginated === true);
}

export function humanSource(message) {
  if (!humanInput(message)) throw new Error('Current human-source message required');
  return { id: message.id, text: message.text, createdAt: message.time.created };
}

export function agentReference(value) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value) ? value : null;
}

// Native primary-agent selection (e.g. Tab between build/plan or initial TUI
// commit on a Home-created session) is local UI control, not a foreign prompt.
export function agentSelectionInput(message) {
  return message?.type === 'agent-switched' && Number.isSafeInteger(message.time?.created) && message.time.created > 0 &&
    !message.metadata?.source && !message.metadata?.herdrRelayInvocation && !message.metadata?.synthetic && !message.metadata?.notification &&
    !!agentReference(message.agent) && (message.previous === undefined || !!agentReference(message.previous));
}

export function modelReference(value) {
  const valid = text => typeof text === 'string' && text.trim() === text && text.length > 0 && text.length <= 256 && !/[\x00-\x1f]/.test(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    !Object.keys(value).every(key => ['providerID', 'id', 'variant'].includes(key)) || !valid(value.providerID) || !valid(value.id) ||
    value.variant !== undefined && !valid(value.variant)) return null;
  return { providerID: value.providerID, id: value.id, ...(value.variant && value.variant !== 'default' ? { variant: value.variant } : {}) };
}

// Native model selection is control evidence, not a human instruction. The
// observer also requires a later human input and a matching current selection.
export function modelSelectionInput(message) {
  return message?.type === 'model-switched' && Number.isSafeInteger(message.time?.created) && message.time.created > 0 &&
    !message.metadata?.source && !message.metadata?.herdrRelayInvocation && !message.metadata?.synthetic && !message.metadata?.notification &&
    !!modelReference(message.model) && (message.previous === undefined || !!modelReference(message.previous));
}
