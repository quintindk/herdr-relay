---
name: relay-work
description: Carry out a Relay assignment, collaborate within its budget, and submit results.
license: MIT
compatibility: opencode
---

# Relay work

1. Read `relay_work_read` for the assignment, current input and cancellation
   state. Use its tools and pinned task context to do the work.
2. Delegate bounded work with `relay_delegate`. For a collaborative job, end the
   turn after delegating so Relay can resume it when peers finish. Otherwise use
   `relay_wait_children`. A parent can use `relay_review_child` to review direct
   child candidates with agent review enabled.
3. Ask a focused question with `relay_work_ask` if a decision blocks work. Set
   `humanRequired` when only the owner can make it. For an update that needs no
   reply, use `relay_owner_message`.
4. Submit the candidate, checks and limitations with `relay_work_submit`, then
   end the turn. Use the same key if you need to retry a mutation and check its
   receipt before assuming the operation failed.

Never expose secrets. Get explicit confirmation before irreversible external
actions. Respect collaboration budgets and stop retrying if the result is uncertain.
