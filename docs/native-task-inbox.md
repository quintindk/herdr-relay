# Task Inbox and human decisions

`herdr-relay tui` exposes Tasks, Agents, Inbox, Grants and Schedule. The board and
OpenCode human-decision commands use the same native backend records and revision
checks. There is no external task-tracker board.

## Plain messages

From **0.2.10**, `relay_owner_message` and the scoped CLI `work owner-message` add a
plain **Message** addressed to the human owner. It contains the agent's subject,
full body and sender identity. It creates no question, task, approval, notification
or model continuation. See [owner Inbox messages](owner-inbox-messages.md).

**Enter** opens the full text. **m** in the list marks it read directly. In plain
message details, **m** or **Enter** marks it read without confirmation. Opening and
closing alone changes nothing. Messages retain their body and sender history.

## Questions

Human-addressed questions appear in Inbox and the related task detail. Inspect the
exact prompt and context, enter an answer, preview and confirm. Agent-addressed
questions remain with their coordinator until explicitly forwarded to the human.

Answering a blocking question makes its original continuation eligible; it does
not create a second execution. An answer to cancelled/ended work does not restart
it. Source attribution and the exact answer are preserved in the decision record.

## Reviews

Inspect the submitted report and exact candidate, choose acceptance or requested
changes, give a reason and confirm. Native terminal success and submission alone
cannot satisfy a required human review. Requested changes return ordinary work to
Todo without automatically dispatching another turn. Monitoring checks retain
their distinct bounded-window review semantics.

A human handback is not a shortcut around review. Submitted results and active
child assignments require their own decisions. See [the board](task-board.md).

## Informational results and reminders

Scheduled run results are optional per schedule. **Mark result read** acknowledges
the notification only. It does not approve the candidate, complete a task, change
the cron, advance business coverage or start model work. Reports preserve partial
coverage and failure diagnostics. See [run result notifications](run-result-notifications.md).

From **0.2.10**, **m** in the Inbox list marks the selected plain message, informational result or reminder read
without opening a confirmation dialog. Questions, reviews and publications are not
handled by that shortcut. Only a confirmed acknowledgement removes the card, and
unknown replies retain the original local operation for reconciliation.

List previews are limited to five wrapped message-body lines. **Enter** opens the
complete scrollable text, and search continues to match the full message.

Acknowledging a reminder similarly starts no model turn. A published report and an
external-message delivery receipt are different kinds of evidence.

## Uncertain publication

Confirmed decisions persist locally before POST. Lost replies retain their exact
payload, operation key and backend identity. Reconciliation reuses that original
command; it must not create another question answer, handback or execution request.

Definitive refusal is shown for inspection. Dismissing a refused decision does not
erase its evidence. Unknown effects remain fenced; a backend outage is not an
empty Inbox or proof that a decision did not apply.

Work/result decisions recover under Inbox. Security decisions recover under
Grants. Permission approval resumes the saved authorised request; it does not
grant unrelated work or messaging authority.

## OpenCode integration

`plugin install` configures the native Relay server/TUI plugins using the joined
node's operator context. It may be installed before an agent session exists.
OpenCode exposes only `/enrol` and `/attach` for agent and receiver setup. Use
the Relay board's Inbox for human questions and candidate reviews. See the
[OpenCode plugin](../packages/opencode-relay/README.md).
