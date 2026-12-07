export function nodeAgentInstructions({ directTools, cli }) {
  if (directTools) return 'Use relay_questions, relay_agent_answer, or relay_agent_forward for questions; relay_messages and relay_message_inspect for peer messages; relay_owner_message for owner Inbox updates.\n';
  return `Use ${cli} questions, answer, forward, or owner-message.\n`;
}
