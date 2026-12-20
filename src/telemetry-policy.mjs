import { createHmac, randomBytes } from 'node:crypto';

const SESSION_KEY = randomBytes(32);
const sessionPseudonym = value => `sid_${createHmac('sha256', SESSION_KEY).update(value).digest('hex').slice(0, 16)}`;
const preparedSessionId = value => /^sid_[a-f0-9]{16}$/.test(value) ? value : undefined;

// Only diagnostic metadata is allowed. Never add a blanket namespace rule:
// some Relay commands use arbitrary fields even under familiar prefixes.
const NONNEGATIVE = new Set(`process.pid duration_ms request_bytes response_bytes body_bytes page_count item_count binding_count work_count count errors
  db.duration_ms db.query_count db.max_query_repeats http.request.body.size http.response.body.size
  http.request.body_bytes http.response.body_bytes rpc.request.body.size rpc.response.body.size
  server.port client.port net.host.port net.peer.port network.peer.port network.local.port
  relay.duration_ms relay.request_bytes relay.response_bytes relay.retry_count relay.metric_window_id
  cli.exit_code node.tick_count board.page_count board.item_count`.split(/\s+/));
const FLAGS = new Set(['db.slow', 'db.query_fingerprints_truncated', 'db.max_query_repeats_exact', 'overflow']);
const STATUS = new Set(['http.response.status_code', 'http.status_code', 'rpc.grpc.status_code', 'error.status', 'status', 'relay.operation.status']);
const ENUMS = new Set(`service.name service.version service.namespace service.instance.id
  http.method http.request.method http.scheme url.scheme net.transport net.protocol.name net.protocol.version
  net.peer.name net.host.name network.protocol.name network.protocol.version network.transport
  server.address client.address rpc.system rpc.service rpc.method db.system db.system.name db.name db.namespace db.operation db.operation.name
  relay.command_action relay.command.action relay.target relay.operation.name relay.operation.kind relay.status relay.phase relay.outcome
  cli.command cli.action cli.phase node.operation node.phase
  board.view board.action board.phase opencode.provider herdr.operation agent.id node.id task.id execution.id
  operation method status_class command_action phase state outcome kind target`.split(/\s+/));
const ROUTES = new Set(['http.route', 'ipc.route', 'rpc.route', 'route']);
const SQL_ATTRS = new Set(['db.statement', 'db.top_query']);
const SENSITIVE_KEY = /token|password|secret|key|auth|cookie|credential|prompt|instructions|body|content|completion|message|text|payload|summary|reason|headers|stack|tracestate|baggage/i;
const STRUCTURAL_SIZE = new Set(['body_bytes', 'http.request.body.size', 'http.response.body.size', 'http.request.body_bytes',
  'http.response.body_bytes', 'rpc.request.body.size', 'rpc.response.body.size']);
const UNSAFE_TEXT = /\b(?:bearer|basic)\s+\S+|(?:token|password|secret|authorization|api[-_ ]?key|cookie|credential|prompt|instructions|body|content|completion|payload)\b["']?\s*[:=]\s*\S|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{12,}|:\/\/[^\s/@]+:[^\s/@]+@/i;

export const safeEnum = value => typeof value === 'string' && /^[\w.-]{1,100}$/.test(value) && !UNSAFE_TEXT.test(value) ? value : undefined;
const KNOWN_EVENT_NAMES = new Set(['exception', 'event']);
export const safeEventName = value => KNOWN_EVENT_NAMES.has(value) ? value : 'event';

// Recognised Relay protocol errors (including local CLI and plugin refusals).
// This is a diagnostic allowlist: remote or dependency codes are not trusted
// just because they use the same shape as our codes.
export const KNOWN_ERROR_CODES = new Set(`
  acceptance_required access_authentication_required agent_busy agent_cli_read_only agent_deleted agent_directory_changed
  agent_identity_changed agent_in_use agent_limit agent_missing agent_name_unchanged agent_owner_changed agent_scope_mismatch
  already_bootstrapped already_escalated already_running already_waiting ambiguous_placement attachment_already_detached
  attachment_conflict attachment_detached attachment_failed attachment_limit attachment_recovery_ineligible attachment_refused
  attachment_required attachment_superseded attachment_transport_error backend_error backend_failed backend_identity_changed
  backend_identity_mismatch backend_or_context_unavailable backend_unavailable backend_upgrade_required backup_conflict backup_failed
  backup_invalid binding_not_found blob_digest_mismatch blob_invalid blob_missing blob_not_found blob_size_mismatch blob_too_large
  branch_occupied cancellation_not_requested candidate_changed candidate_setup_failed candidate_setup_unconfirmed child_work_pending
  children_pending cli_activation_required cli_context_mismatch cli_context_unavailable cli_failed collaboration_deadline
  collaboration_not_expired collaboration_peer_not_allowed collaboration_round_limit configuration_conflict context_conflict
  continuation_ineligible continuation_not_due contract_activation_busy contract_activation_pending contract_activation_unavailable
  conversation_adoption_required conversation_alias credential_superseded database_busy database_compacting decision_already_pending
  decision_conflict decision_failed decision_missing decision_pending decision_presenter_disposed decision_source_changed
  decision_storage_required decision_unavailable decision_uncertain delegation_not_authorised delivery_preflight_failed delivery_transport_error
  dependencies_pending directory_creation_forbidden directory_creation_uncertain directory_identity_changed directory_migration_required
  directory_parent_missing dirty_cleanup_blocked dispatch_not_authorised duplicate_binding empty_candidate enrolment_ambiguous
  enrolment_exists enrolment_missing enrolment_outbox_conflict enrolment_scope_mismatch event_conflict exact_schedule_transfer_forbidden
  execution_blocked execution_cli_scope execution_context_required execution_identity_changed execution_inactive execution_ineligible
  execution_path_forbidden execution_path_outside_workspace execution_source_required execution_terminal execution_unsettled
  execution_workspace_mismatch execution_workspace_required file_exists finalisation_changed finalisation_required finalisation_uncertain
  folder_schedule_transfer_forbidden forbidden grant_scope_outside_node grant_unavailable handback_ambiguous headless_access_retry_ineligible
  headless_admission_refused headless_artifact_conflict headless_artifact_file_forbidden headless_artifact_history_conflict
  headless_artifact_inventory_limit headless_artifact_json_invalid headless_artifact_not_authorised headless_artifact_path_forbidden
  headless_artifact_readback_failed headless_authority_refused headless_authority_unavailable headless_binding_blocked headless_binding_unavailable
  headless_capabilities_unverified headless_capability_not_authorised headless_directory_changed headless_execution_blocked
  headless_execution_inactive headless_grant_inactive headless_grant_required headless_grant_unavailable headless_human_context_required
  headless_legacy_conflict headless_legacy_unreconciled headless_mcp_tool_forbidden headless_model_changed headless_not_ready
  headless_observation_unverified headless_occurrence_stale headless_operation_forbidden headless_operations_unsettled headless_outcome_staged
  headless_outcome_unverified headless_plugin_upgrade_required headless_probe_external_effect_forbidden headless_probe_failed headless_probe_forbidden headless_probe_unsettled
  headless_projection_pending headless_publication_pending headless_readiness_required headless_receipts_unsettled headless_requester_scope
  headless_scope_mismatch headless_session_conflict headless_setup_conflict headless_source_forbidden headless_state_recovery_required
  headless_task_busy headless_task_forbidden headless_tool_scope_required headless_workspace_changed herdr_link_not_applied herdr_setup_failed
  herdr_uncertain history_conflict human_coordinator_required human_grant_decision_required human_grant_transport_required human_source_changed
  human_source_required identity_conflict incomplete_collection installer_activation_changed installer_entrypoint_missing
  installer_protocol_unsupported interactive_admission_required interactive_cli_required interactive_human_context_required
  interactive_node_upgrade_required interactive_not_configured integration_inspection_unavailable internal_error interrupt_uncertain invalid_action invalid_advertisement
  invalid_agent_name invalid_answer invalid_artifact invalid_attachment invalid_backend invalid_backend_response invalid_binding invalid_bootstrap
  invalid_bundle invalid_candidate_root invalid_capacity invalid_child_wait invalid_collaboration invalid_config invalid_context invalid_contract_update
  invalid_credentials invalid_cron invalid_cursor invalid_database invalid_decision_proposal invalid_decision_receipt invalid_decision_source
  invalid_delay invalid_delegation invalid_delivery_receipt invalid_directory invalid_enrolment invalid_events invalid_expiry invalid_failure
  invalid_git_ref invalid_grant_decision invalid_grant_kind invalid_grant_request invalid_grant_scope invalid_graph invalid_handback invalid_handover
  invalid_headless invalid_headless_artifact invalid_headless_capabilities invalid_headless_observation invalid_headless_permissions
  invalid_headless_request invalid_headless_setup invalid_herdr_config invalid_herdr_response invalid_herdr_snapshot invalid_installer_request
  invalid_installer_response invalid_interactive_repair invalid_json invalid_key invalid_launch invalid_mcp_arguments invalid_monitor
  invalid_native_auth invalid_native_config invalid_native_cursor invalid_native_identity invalid_native_invocation invalid_native_response
  invalid_now invalid_occurrence invalid_output invalid_owner_message invalid_owner_message_receipt invalid_permissions invalid_policy
  invalid_private_context invalid_profile invalid_provider invalid_provisioning_scope invalid_query invalid_receipt invalid_recipient
  invalid_reference invalid_reference_grant invalid_release invalid_relocation invalid_reminder invalid_request invalid_review invalid_review_grant
  invalid_run_result_delivery invalid_run_result_notifications invalid_schedule invalid_service invalid_settlement invalid_state
  invalid_task_lookup invalid_task_reference invalid_timezone invalid_topic invalid_transfer invalid_transport invalid_upgrade_record invalid_user
  invalid_worker_context invalid_worker_transport invalid_workspace_label invalid_worktree job_contract_changed job_contract_missing
  legacy_cli_not_supported maintenance maintenance_active mcp_namespace_conflict mcp_permission_alias_forbidden message_delivery_ineligible
  memory_content_too_long memory_secret_rejected
  media_too_large media_staging_full media_staging_failed matrix_room_forbidden matrix_media_disabled matrix_not_configured matrix_media_failed
  matrix_media_phase_required matrix_media_ticket_invalid
  message_fanout_limit message_publication_pending message_queue_full message_reply_not_authorised missing_access_credentials model_connection_changed
  model_connection_unavailable model_integration_mismatch model_unavailable monitor_expired monitor_not_expired
  native_create_uncertain native_decision_inspection_unavailable native_delivery_uncertain native_delivery_unproven native_disconnected
  native_error native_identity_mismatch native_integration_unavailable native_model_changed native_model_unavailable native_observer_unavailable
  native_or_backend_unavailable native_placement_mismatch native_project_identity_changed native_reservation_required native_rpc_error
  native_service_unavailable native_session_busy native_session_reserved native_setup_unavailable native_shell_unavailable
  native_snapshot_incomplete native_timeout native_unavailable native_unsettled node_error node_failed node_identity_mismatch node_not_ready
  node_policy_unavailable node_tick_failed not_found occurrence_identity_changed occurrence_ineligible occurrence_terminal operation_conflict
  operator_scope_mismatch origin_not_allowed outbox_full owner_message_read pane_occupied path_occupied permissions_readiness_not_proven
  placement_changed preparation_approval_pending preparation_repair_required profile_forbidden protocol_mismatch provider_history_connection_mismatch
  provider_migration_required provider_unavailable provision_conflict provisioning_busy provisioning_directory_forbidden provisioning_forbidden
  provisioning_grant_inactive provisioning_grant_insufficient provisioning_inactive provisioning_not_ready provisioning_scope_mismatch
  publication_ineligible publication_pending publication_uncertain question_closed read_unavailable readiness_execution_failed
  readiness_submission_missing readiness_terminal_missing readiness_timeout receiver_replaced recovery_backup_invalid recovery_failed
  recovery_ineligible recovery_publication_pending recovery_state_missing reference_conflict relay_not_attached release_audit_failed
  release_checksum_mismatch release_conflict release_download_failed release_too_large release_version_mismatch repair_checkpoint_changed
  repair_not_eligible replacement_forbidden request_aborted request_timeout request_too_large requester_not_enrolled resource_busy resource_conflict
  resource_missing resource_not_found resource_not_ready resource_retired result_not_ready retirement_pending review_already_notified review_grant_inactive
  review_ineligible review_not_authorised review_not_ready review_required rollback_failed root_session_required run_identity_reused run_not_found
  run_result_delivery_identity_conflict run_result_information_only runtime_busy runtime_conflict runtime_identity_mismatch runtime_launch_uncertain
  runtime_stop_uncertain schedule_cancelled schedule_conflict schedule_exists schedule_inactive schedule_mode_locked schedule_transfer_pending
  schedule_transfer_required schedule_unavailable scheduled_execution_missing service_unavailable session_creation_uncertain session_lookup_failed
  skill_conflict skill_path_conflict skill_setup_failed skill_source_missing snapshot_identity_mismatch socket_conflict socket_exists source_not_fenced
  stable_node_required stale_agent_name stale_binding stale_candidate stale_contract_preview stale_decision_context stale_grant_request stale_handback
  stale_input_revision stale_recovery_preview stale_relocation_preview stale_repair_checkpoint stale_repair_preview stale_revision stale_schedule_preview
  standing_enrolment_required stream_interrupted target_conversation_mismatch target_conversation_replaced target_not_enrolled task_blocked task_busy
  task_identity_recovery_required task_missing task_not_found task_reference_ambiguous task_reference_conflict task_reference_exhausted
  task_reference_forbidden task_reference_immutable task_scope_mismatch task_terminal task_waiting terminal_required transport_error transport_uncertain
  unauthorised unknown_error unmanaged_service unsafe_permissions unsupported_candidate_entry unsupported_command unsupported_native_version
  unsupported_operation unsupported_platform unsupported_policy unsupported_provider_lifecycle unsupported_schema upgrade_agent_deletion_protocol_required
  upgrade_backup_failed upgrade_busy upgrade_collaboration_protocol_required upgrade_configuration_changed upgrade_disk_space upgrade_failed
  upgrade_health_failed upgrade_identity_changed upgrade_in_progress upgrade_incompatible upgrade_interactive_protocol_required upgrade_pending_decisions
  upgrade_plugin_state_migration_required upgrade_plugin_state_unavailable upgrade_recovery_required upgrade_rolled_back upgrade_state_invalid
  upgrade_state_missing upgrade_superseded work_abandoned work_ambiguous worker_failed workspace_relocation_required

  invalid_secret_format invalid_secret_field invalid_secrets_config child_process_debug_forbidden secrets_unavailable secret_not_found secret_ambiguous secret_access_denied secrets_backend_forbidden
  secret_cli_forbidden origin_mismatch invalid_cdp_endpoint cdp_unavailable headless_notice_forbidden headless_shell_denied secret_exec_busy
  secret_exec_cleanup_failed secret_exec_containment_unavailable

  ABORT_ERR EACCES EADDRINUSE EADDRNOTAVAIL EAGAIN EAI_AGAIN EAI_FAIL EBADF EBUSY ECONNABORTED ECONNREFUSED ECONNRESET EEXIST
  EFBIG EHOSTUNREACH EINTR EINVAL EIO EISDIR ELOOP EMFILE ENAMETOOLONG ENETDOWN ENETUNREACH ENFILE ENOENT ENOMEM ENOSPC
  ENOTCONN ENOTDIR ENOTEMPTY ENOTFOUND EPERM EPIPE EROFS ESRCH ETIMEDOUT EXDEV ERR_CHILD_PROCESS_STDIO_MAXBUFFER ERR_HTTP_HEADERS_SENT
  ERR_INVALID_ARG_TYPE ERR_INVALID_ARG_VALUE ERR_INVALID_STATE ERR_INVALID_URL ERR_OUT_OF_RANGE ERR_SOCKET_CLOSED ERR_SQLITE_ERROR
  ERR_SQLITE_MISUSE ERR_STREAM_DESTROYED ERR_STREAM_PREMATURE_CLOSE ERR_STREAM_WRITE_AFTER_END RELAY_TELEMETRY_CLOSED
  SQLITE_BUSY SQLITE_CANTOPEN SQLITE_CONSTRAINT SQLITE_CORRUPT SQLITE_ERROR SQLITE_FULL SQLITE_IOERR SQLITE_LOCKED SQLITE_NOTADB
  SQLITE_PERM SQLITE_PROTOCOL SQLITE_READONLY UND_ERR_ABORTED UND_ERR_BODY_TIMEOUT UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT
  UND_ERR_SOCKET TimeoutError AbortError
`.trim().split(/\s+/));
export const safeErrorCode = value => value == null || value === '' ? undefined : KNOWN_ERROR_CODES.has(value) ? value : 'unknown_error';

// Diagnostic allowlist, not authorisation. Keep in sync with the command dispatcher
// and delegated handlers; never accept whole namespaces or caller-provided labels.
export const KNOWN_COMMAND_ACTIONS = new Set(`
  agent.adopt agent.advertise agent.attach agent.delete agent.enrol agent.enrol_folder agent.headless_grant agent.headless_revoke
  agent.lifecycle agent.register agent.relocate agent.remote agent.rename agent.schedule_cancel agent.schedule_install agent.schedule_pause
  agent.schedule_result_notifications agent.schedule_resume artifact.attach comment.create credential.revoke
  execution.admit execution.agent_review execution.cancel execution.check_children execution.check_time execution.collaboration_timeout
  execution.continue execution.delay execution.delegate execution.handback execution.monitor_end execution.monitor_result execution.monitor_review
  execution.progress execution.request execution.review execution.review_children execution.settle execution.submit execution.wait_children
  grant.create grant.repair_request grant.request_decide grant.revoke
  headless.activate headless.block headless.capability_probe headless.contract_applied headless.contract_request headless.grant
  headless.probe headless.register headless.request headless.retry_access headless.revoke headless.task
  interactive.attach interactive.cancel interactive.dispatch interactive.enrol interactive.grant interactive.progress interactive.repair_checkpoint
  interactive.repair_request interactive.request interactive.reserve interactive.revoke
  message.admit message.progress message.send node.enrol node.heartbeat notification.acknowledge occurrence.review
  owner_message.read owner_message.send question.answer question.ask question.close question.forward reference.attach review.grant review.revoke
  run_result.delivery schedule.acknowledge schedule.admit schedule.ask schedule.cancel schedule.fail schedule.install schedule.pause
  schedule.publish schedule.remind schedule.result_notifications schedule.resume schedule.transfer_activate schedule.transfer_fenced schedule.transfer_request
  task.attach task.create task.detach task.reference_namespace.grant task.reference_namespace.revoke task.update
`.trim().split(/\s+/));
const COMMAND_ACTION_KEYS = new Set(['relay.command_action', 'relay.command.action', 'command_action']);
export const safeCommandAction = value => value === undefined ? undefined : KNOWN_COMMAND_ACTIONS.has(value) ? value : 'unknown_action';
const OPERATION_NAME = /^(?:relay|sqlite|backend|node|cli|tui|board|opencode|herdr|http|auth|store|blob|attachment|enrol)\.[a-z0-9._-]{1,64}$/;
const SQLITE_NAME = /^sqlite\.(?:SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|PRAGMA|CREATE|OTHER)$/;
const REQUEST_NAME = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|CONNECT|TRACE) (\/[^\s]*)$/;
export function safeName(value) {
  if (typeof value === 'string') {
    if ((OPERATION_NAME.test(value) || SQLITE_NAME.test(value)) && !UNSAFE_TEXT.test(value)) return value;
    const request = REQUEST_NAME.exec(value);
    if (request) {
      const template = knownRequestRoute(request[2], request[1]);
      if (template) return `${request[1]} ${template}`;
    }
  }
  return 'relay.span.redacted';
}
export const nonnegative = value => Number.isFinite(value) && value >= 0 ? value : undefined;

// Log identifiers are static machine codes, not sentences or interpolated text.
export const safeEventCode = value => typeof value === 'string' && value.length <= 80 &&
  /^[a-z][a-z0-9]*(?:[._][a-z0-9]+)+$/.test(value) && !SENSITIVE_KEY.test(value) ? value : 'telemetry.event_redacted';

const UNKNOWN_ROUTE = '<unknown route>';
export function httpSpanName(method, route, role) {
  const name = `${method} ${route}`;
  return route !== UNKNOWN_ROUTE && REQUEST_NAME.test(name) ? name : `http.${role}.unknown`;
}

const COLLECTION_ROUTES = new Set(('tasks task_attachments task_reference_grants review_grants grant_requests grant_decisions ' +
  'executions questions agents nodes comments schedules occurrences notifications monitor_results artifacts provision_grants ' +
  'provision_requests headless_grants headless_setups memories messages owner_messages secrets').split(' '));
const STATIC_ROUTES = new Set(['info', 'identity', 'name-pool', 'snapshot', 'task-identity', 'activity', 'references', 'events', 'commands',
  'interactive-repair-preview', 'grants/ui-session', 'node-credentials', 'node-credentials/rotate', 'node-bootstrap',
  'headless/read', 'run-result-messages/take', 'memories/search', 'memories/boot-context', 'secrets/resolve', 'secrets/audit']);

// Exact node-service.mjs paths, not arbitrary actions after /agent or /work.
const NODE_ROUTES = new Set([
  ...`agents answer comments forward headless-access headless-connections headless-contract-preview headless-contract-request
    headless-grant headless-grants headless-revoke headless-setup headless-status interactive-cancel interactive-context
    interactive-dispatch interactive-driver interactive-grants interactive-prepare interactive-reconcile-apply interactive-reconcile-preview
    interactive-repair-preview interactive-repair-request interactive-status matrix-send-media memory-boot-context memory-delete memory-list memory-put memory-search
    message messages message-send native-api notifications
    owner-message questions relations schedule-cancel schedule-install schedule-pause schedule-result-notifications schedule-resume
    schedules secret-browser-fill secret-exec secret-get secret-list status task task-identity tasks`.split(/\s+/).map(action => `/agent/${action}`),
  ...`ask blob children current delay delegate headless-access headless-artifacts headless-capabilities headless-observation
    headless-reference headless-scope headless-task native-api owner-message read review-child submit task-attachment-content
    wait-children`.split(/\s+/).map(action => `/work/${action}`),
  '/agent/:action', '/work/:action', '/worker/:action',
]);

export function normaliseBackendRoute(method, pathname) {
  const path = typeof pathname === 'string' ? pathname.split(/[?#]/, 1)[0] : '';
  if (!path.startsWith('/v1/')) return UNKNOWN_ROUTE;
  const suffix = path.slice(4);
  if (suffix === 'matrix/media/send') return '/v1/matrix/media/send';
  if (/^matrix\/media\/[^/]+$/.test(suffix)) return '/v1/matrix/media/:id';
  if (method === 'DELETE' && /^secrets\/[^/]+$/.test(suffix)) return '/v1/secrets/:id';
  if (method === 'PUT' && /^secrets\/policy\/[^/]+$/.test(suffix)) return '/v1/secrets/policy/:id';
  if (STATIC_ROUTES.has(suffix)) return `/v1/${suffix}`;
  const [collection, id, subroute, attachmentId, content, ...tail] = suffix.split('/');
  const base = `/v1/${collection}`;
  if (id && !subroute && suffix === `${collection}/${id}`) {
    if (collection === 'blobs') return `${base}/:sha256`;
    if (collection === 'command-receipts' || collection === 'task-attachment-receipts') return `${base}/:key`;
    if (COLLECTION_ROUTES.has(collection)) return `${base}/:id`;
  }
  if (id && subroute && suffix === `${collection}/${id}/${subroute}` &&
      ((collection === 'nodes' && ['provisioning-policy', 'stream'].includes(subroute)) || (collection === 'agents' && subroute === 'delete-preview') ||
       (['provision_requests', 'headless_setups'].includes(collection) && subroute === 'authority'))) return `${base}/:id/${subroute}`;
  if (collection === 'tasks' && id && subroute === 'attachments' && attachmentId && content === 'content' && !tail.length)
    return '/v1/tasks/:id/attachments/:attachmentId/content';
  return COLLECTION_ROUTES.has(suffix) ? base : UNKNOWN_ROUTE;
}

export function normaliseNodeRoute(_method, pathname) {
  const path = typeof pathname === 'string' ? pathname.split(/[?#]/, 1)[0] : '';
  return NODE_ROUTES.has(path) ? path : UNKNOWN_ROUTE;
}

function knownRequestRoute(pathname, method) {
  if (pathname.startsWith('/v1/')) {
    const template = normaliseBackendRoute(method, pathname);
    return template === UNKNOWN_ROUTE ? undefined : template;
  }
  const template = normaliseNodeRoute(undefined, pathname);
  if (template !== UNKNOWN_ROUTE) return template;
}

export function safeRoute(value) {
  if (value === UNKNOWN_ROUTE) return value;
  if (typeof value !== 'string') return;
  return value.startsWith('/') ? knownRequestRoute(value) ?? UNKNOWN_ROUTE : safeEnum(value);
}

// Consume comments, literals and bind names before collapsing whitespace.
// SQLite can interpret a double-quoted identifier as a string literal, so mask
// all quoted names as well. Unterminated quotes are masked through end of input.
const SQL_TOKEN = /(--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$))|(?:[xX])?'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|`(?:``|[^`])*(?:`|$)|\[[^\]]*(?:\]|$)|\?\d*|[:@$][\p{L}_\d][\p{L}\p{N}_$]*(?:::[\p{L}\p{N}_$]+)*(?:\([^)]*\))?|(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)\b|[\p{L}_][\p{L}\p{N}_$]*/gu;

export function normaliseSql(sql) {
  return sql.replace(SQL_TOKEN, (token, comment) => {
    if (comment) return ' ';
    if (/^(?:[xX])?'/.test(token)) return "'?'";
    if ('"`['.includes(token[0])) return '"?"';
    return /^[\p{L}_]/u.test(token) ? token : '?';
  }).trim().replace(/\s+/g, ' ').slice(0, 240);
}

const SQL_START = /^(?:SELECT|WITH|EXPLAIN|INSERT|REPLACE|UPDATE|DELETE|BEGIN|END|COMMIT|ROLLBACK|PRAGMA|CREATE|ALTER|DROP|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|SAVEPOINT|RELEASE)\b/i;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE', '_OTHER']);
const EXCEPTION_TYPES = new Set(['Error', 'RelayError', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'AggregateError',
  'ReferenceError', 'EvalError', 'URIError']);

export function sanitiseDiagnostics(attributes) {
  return sanitiseAttributes(attributes, sessionPseudonym);
}

function sanitiseAttributes(attributes, sanitiseSession) {
  if (!attributes || typeof attributes !== 'object') return {};
  const safe = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (SENSITIVE_KEY.test(key) && !STRUCTURAL_SIZE.has(key)) continue;
    let kept;
    if (NONNEGATIVE.has(key)) kept = nonnegative(value);
    else if (FLAGS.has(key) && typeof value === 'boolean') kept = value;
    else if (STATUS.has(key)) kept = Number.isInteger(value) && value >= 0 && value <= 599 ? value :
      ['status', 'relay.operation.status'].includes(key) ? safeEnum(value) : undefined;
    else if (ROUTES.has(key)) kept = safeRoute(value);
    else if (key === 'http.method' || key === 'http.request.method' || key === 'method') kept = METHODS.has(value) ? value : undefined;
    else if (key === 'exception.type') kept = EXCEPTION_TYPES.has(value) ? value : 'Error';
    else if (key === 'error.code' || key === 'error_code') kept = safeErrorCode(value);
    else if (key === 'error.type' || key === 'error_type') kept = EXCEPTION_TYPES.has(value) ? value : safeErrorCode(value);
    else if (key === 'session.id' && typeof value === 'string') kept = sanitiseSession(value);
    else if (COMMAND_ACTION_KEYS.has(key)) kept = safeCommandAction(value);
    else if (ENUMS.has(key)) kept = safeEnum(value);
    else if (SQL_ATTRS.has(key) && typeof value === 'string' && value.length <= 8192) {
      const fingerprint = normaliseSql(value);
      if (SQL_START.test(fingerprint)) kept = fingerprint;
    }
    if (kept !== undefined) safe[key] = kept;
  }
  return safe;
}

function exportContext(context) {
  if (!context || !/^[a-f0-9]{32}$/.test(context.traceId) || !/^[a-f0-9]{16}$/.test(context.spanId)) return;
  return { traceId: context.traceId, spanId: context.spanId, traceFlags: context.traceFlags & 255, isRemote: context.isRemote === true };
}

// The globally registered tracer also feeds this processor. Scrub copies at
// the export boundary without mutating the SDK span or its live W3C context.
export class RedactingSpanProcessor {
  #preparedSpans = new WeakSet();
  constructor(processors) { this.processors = processors; }
  // Relay's façade already sanitises all caller-supplied attributes. Track
  // that by SDK span identity, never by trusting a caller-supplied sid_ prefix.
  markPrepared(span) { this.#preparedSpans.add(span); }
  onStart() {}
  onEnd(span) {
    const context = exportContext(span.spanContext());
    if (!context) return;
    const sanitise = this.#preparedSpans.has(span) ? preparedSessionId : sessionPseudonym;
    const attributes = sanitiseAttributes(span.attributes, sanitise);
    const links = span.links.flatMap(link => {
      const context = exportContext(link.context);
      return context ? [{ context, attributes: sanitiseAttributes(link.attributes, sanitise), droppedAttributesCount: link.droppedAttributesCount }] : [];
    });
    const cleaned = {
      name: safeName(span.name), kind: [0, 1, 2, 3, 4].includes(span.kind) ? span.kind : 0, spanContext: () => context,
      parentSpanContext: exportContext(span.parentSpanContext), startTime: span.startTime, endTime: span.endTime,
      duration: span.duration, status: { code: [0, 1, 2].includes(span.status.code) ? span.status.code : 0 },
      attributes, ended: span.ended, resource: span.resource,
      events: span.events.map(event => ({ name: safeEventName(event.name), time: event.time,
        attributes: sanitiseAttributes(event.attributes, sanitise), droppedAttributesCount: event.droppedAttributesCount })),
      links,
      instrumentationScope: { name: safeEnum(span.instrumentationScope.name) ?? 'external', version: safeEnum(span.instrumentationScope.version) },
      droppedAttributesCount: span.droppedAttributesCount + Object.keys(span.attributes).length - Object.keys(attributes).length,
      droppedEventsCount: span.droppedEventsCount, droppedLinksCount: span.droppedLinksCount + span.links.length - links.length,
    };
    for (const processor of this.processors) processor.onEnd(cleaned);
  }
  async forceFlush() { await Promise.allSettled(this.processors.map(processor => processor.forceFlush())); }
  async shutdown() { await Promise.allSettled(this.processors.map(processor => processor.shutdown())); }
}
