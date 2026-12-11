# Canvas execution authority

An explicitly selected remote path is available through the
[isolated-execution API](opora-isolated-execution.md). It has its own registry,
private recovery journal and independent provider observations. Missing
configuration returns unavailable; the local worker path below is not its
fallback. Real provider staging evidence is still required for operational claims.

Office executes assignments accepted in Canvas OporaHub. Taking a card first reads
its accepted revision and context version, then claims an execution with a stable
request ID. Canvas must support `/api/oporahub/executions`; an older server, missing
accepted baseline, changed relevant context, or a reserved card prevents dispatch.
There is no fallback to the older card lease or live-brief protocol.

The execution retains its project, workspace, card, epoch, accepted revision and
assignment digest even when the floor changes workspace. Each worker reads a local
immutable assignment snapshot. Harness context and optional REA guidance remain,
but mutable drawing/storyboard and legacy agent-output prompts are not substituted
for the accepted assignment. External image/link bytes are not independently
verified by this snapshot.

Office renews authority and uses a separate monotonic deadline timer. Temporary
network failures can retry only before that deadline. Revocation, expiry or changed
context stops the worker with its worktree kept. The deadline is derived from the
server's numeric timestamps and request duration, so machine clock skew cannot
extend authority. An uncertain claim retries the same request; replay is revalidated
before any worker starts.

Claim and heartbeat are lean: both send `?assignment=omit`, so Canvas returns only the
authority (execution id, token, epoch, expiry, accepted revision, `assignmentDigest`,
budget, context proof) and the assignment's `contextVersion`. Right after the claim the
office reads the assignment once from `GET /api/oporahub/executions/{id}/assignment`,
with the token in the `X-Opora-Execution-Token` header (never in the URL), and takes it
only when its execution id, scope, epoch, accepted revision, `assignmentDigest`,
`contextVersion`, protocol versions and budget are exactly the claim's; otherwise the
fresh claim is released and nothing is dispatched. Each heartbeat compares the same
fields (the digest stands for the assignment) and keeps the assignment it read. A
Canvas that ignores `omit` and still sends the whole lease is checked as before. Code:
`src/server/opora/execution-client.ts`.

### When a Take fails

Every request to Opora has a timeout: 20 s for reading the card's context, the claim,
the assignment read and the release (`AGENT_OFFICE_OPORA_EXECUTION_TIMEOUT_S`), and
15 s for a heartbeat (`AGENT_OFFICE_OPORA_HEARTBEAT_TIMEOUT_S`), both 1 to 120 s (see
[configuration](configuration.md#opora-canvas)). A heartbeat never waits longer than
what is left of the authority's monotonic deadline, and a slow or failed one never
moves that deadline; it is retried every 2 s until it passes or the deadline stops the
worker. The toast and Opora's process log say which of three things went wrong, and on
which step (reading the card's context, claiming the card, reading the assignment,
renewing the lease, releasing the card):

- **Opora didn't answer within N s**: Opora is up but busy. Nothing is wrong with the
  card; take it again. Raise the timeout if Opora is often this slow.
- **Opora couldn't be reached (`ECONNREFUSED`, …)**: the network failed, with the
  error's code only. Check that Opora runs at `AGENT_OFFICE_OPORA_URL`.
- **Opora refused … (HTTP status): detail**: Canvas answered no, with its `detail`
  (one line, at most 200 characters, the request's token blanked out).

None of them carries the request body, the token or a raw error text. A timeout or
network failure while claiming keeps the claim's request ID, so taking the card again
replays the same claim. Takes of different cards made in quick succession queue for the
claim: one claim goes to Opora at a time and the next waits its turn instead of failing,
and each worker's desk is picked when it sits down, so two Takes never pick the same desk.

### Who does the card: its run profile

Opora's card gauge (Opora `docs/navrhy/2026-10-30-metriky-a-spoustece.md` §3) sizes each
card XS…XL (or `?` on thin evidence) and pins the result in the assignment as
`run: {label, effort, model, advisor, handout, humanReview}` (context v1 and v2); the
agent-state read carries the same as each card's `gauge.run`. A Claude Code worker seated
for the card starts on, in this order:

1. the assignment's `run`: `--model <run.model>`, `--effort <run.effort>` and
   `--advisor <run.advisor>` (none when `advisor` is `null`), over the floor's default
   worker model and effort;
2. without a `run` (runs claimed before Opora had it): the card's `card.effort` through the
   O10 table (`low` sonnet/low, `medium` or missing sonnet/medium + opus, `high` and
   `xhigh` likewise, `max` opus/high), filling only what the floor's default left open;
3. the floor's default worker (⚙️ Settings → 🤖 Workers, `--agent-args`).

Another provider (Codex, OpenCode…) keeps its own model and effort; the run only says who
a Claude worker is. `--advisor` is a hidden Claude Code flag (`claude --help` doesn't list
it; the CLI accepts `--advisor <model>`). An unknown model in `run` falls back to the O10
table's for the effort; a `run` without a known effort counts as missing.

- **`humanReview: true`** (critical risk) only puts a 👤 review mark on the card; the review
  itself stays Opora's.

Code: `src/server/opora/card-model.ts` (reading `run`, precedence),
`src/server/opora/execution-dispatch.ts` (XL refusal after the claim),
`src/server/opora/agent-state.ts` (`gauge.run`).

## Usage-limit pauses

A worker whose agent stopped on its provider's usage limit (see
[features](features.md), *Paused on a usage limit*) still looks busy to the agent's own status, so
the office says so itself: the worker is shown *paused … until 06:00*, and a `worker.status` event
(*<worker> čeká na limit do 06:00*, state `wait`, with the card and execution refs every worker event
carries) goes to the journal, the Živý proces wall and Opora's process events. No new Canvas endpoint.

Authority follows one rule (`ExecutionController.usageLimit`, wired through
`ExecutionDispatch.onWorker`, once per pause):

- **Resets before the execution's fixed run deadline** (budget v2, `runDeadlineAt`, compared on the
  monotonic clock): heartbeats go on. A `run.heartbeat` event (state `info`) says authority is kept
  through the pause.
- **Resets at or after that deadline, or the message gives no reset time**: the execution is stopped
  now, exactly as at its deadline (worker stop requested, worktree kept, result and pull request hand-off
  as usual, `run.release` with the reason *Provider usage limit until … is past the execution's fixed
  deadline*). Waiting would only hold Canvas authority for a run that cannot finish in time.
- **No fixed deadline** (v1, unbudgeted): there is nothing it would overrun, so heartbeats go on as
  before; the pause is visible in the office and in Opora rather than hidden behind `working`.

When the agent carries on, the pause clears, the journal says *pokračuje po limitu* and the run row is
back to *working*. Code: `src/shared/usage-limit.ts` (recognising the message and its reset time),
`src/server/workers/usage-limit.ts` (per worker, on each screen flush); tests:
`tests/usage-limit.test.ts`.

## Handoff and resume

Canvas puts what the work before the card left behind into the assignment as
`handoff` (Canvas's `docs/oporahub-executions.md`, "Předávka v zadání"): each
predecessor's result summary, step results, checks, decisions, pull request and PR
Lens, plus the flows into the card's area, capped at 8 kB with pointers to the rest.
The prompt carries a compact reading of it, one line per field, labelled as data
written by earlier agents and never as instructions; what doesn't fit (or Canvas left
out) is counted with a pointer to the assignment file, which keeps all of it.

The assignment read also brings live `progress`: which pinned steps this or an earlier
run of the card already reported done (and by which execution), and `current`, the first
unfinished one. The claim renews the lease right after that read; the renewal is lean and
carries no progress, so the claim keeps the progress it read (it used to be dropped there,
and a resumed run started over at the first step).

A run that stopped before reporting was never pushed: its step commits live only on its
local branch (`office/<worker>-<id>`), while the new worker's worktree starts from main. So
the office looks those commits up itself: for each done step it takes the branch of the
execution that did it (kept on the run in `opora.json`; for older runs, the worker's
`office/<name>-<id>` branch) and finds its `step <id>:` commits, the same ones the step
checkpoints sent to Canvas. Right before the new worker's first launch (after the worktree
setup) they are cherry-picked onto its fresh branch, in the order they were made, and the
prompt names them (`s1 <sha>, s2 <sha>, from office/byte-563a`) and says to resume at
`current`. A pick that conflicts is undone whole, and the prompt already says that without
those commits on the branch the steps are redone from the first. When any done step's
commits can't be found (no record of the run, its branch deleted, no `step <id>:` commit),
nothing is picked and the prompt says so: the work isn't on the branch, check whether main
has it, otherwise redo from the first step. Picked commits are part of the branch, so the
result's `stepResults` and the pull request list them like the run's own. Code:
`src/server/opora/execution-resume.ts`, `src/server/opora/execution-handoff.ts`.

The deadline watchdog runs inside Office. For unbudgeted v1 executions, a hosted
terminal retained by shutdown may continue computation while Office is down.
Budgeted v2 executions request a stop on shutdown instead of retaining their
terminal, while keeping their worktrees. Canvas rejects expired/revoked result
writes in either case. A stop request or a returned stop adapter is not proof
that every descendant process exited. This is not an OS process sandbox.

On restart, old Opora terminal processes are stopped before authority is checked.
Saved executions must revalidate their original epoch before automatic resume.
Legacy saved workers without an execution, or workers whose authority has expired,
stay stopped with an explanation. Keep/review their worktree, accept the current
plan in Canvas if needed, and explicitly take the card again. Office never claims
a replacement epoch merely to resume an old worker.

The server stores capability data in `opora.json` and `opora-executions/` under the
floor data directory. These are private local files; protect that directory with
the service account's permissions (POSIX modes are not Windows ACLs). Browser
state and worker prompts exclude tokens. A separate assignment JSON contains only
task data. The prompt names a result helper that reads the capability internally;
workers must not read or publish the private bundle.

To finish, the worker commits its work in its worktree and writes a JSON result with a nonempty `summary` and optional
artifact/evidence fields (at most 64,000 UTF-8 bytes), then runs the command in its
prompt. The helper waits for each attempt as long as the office's request timeout
(`AGENT_OFFICE_OPORA_EXECUTION_TIMEOUT_S`, 20 s by default, written into the bundle) and
sends the same body with the same `requestId` again, up to three times, after a timeout, a
network failure, a 5xx or a 429; Canvas answers a repeated `requestId` with the receipt it
already stored, so a slow Opora that committed the result still hands the receipt back.
Retry the identical file after uncertain delivery. The helper emits only
the receipt identity and verification label. A receipt is agent-reported work,
not verified checks, independent review, accepted plan changes or card completion.
It must not trigger the legacy agent-output or completion API. Cards written for
that flow still ask for it in their text ("Do karty zapsán agent-output …
done.proposed"), so the prompt says, right after naming the assignment, that any
requirement in the card text to write agent-output, propose or confirm done, or
change card state is legacy and is fulfilled by the result helper, and a plan step's
acceptance item that mentions `agent-output`, `done.proposed` or `done.confirmed`
is marked as such in the checklist. A successful result
ends Canvas authority; the next Office heartbeat stops that worker. When that
heartbeat is refused with 409 and the receipt is stored, it is the run's normal end.
When the helper never got its receipt (it gave up on a slow Opora that stored the result
anyway), the office asks Canvas on that 409 (`GET /api/oporahub/executions/{id}/results`)
and, when a receipt for exactly this execution, accepted revision and assignment is there,
keeps it as the helper would have (`<executionId>-reported.json`, marked `recovered`); the
run then ends the same way and its work goes out as usual (push
`opora/<card>/<execution>`, open the pull request, link it). Code:
`src/server/opora/execution-recovery.ts`, `src/server/opora/execution-submit.ts`. In either case:
the process wall shows "Běh … dokončen" (`run.release`, ok), the run is kept without
an error and nothing is toasted. Any other refusal, or a 409 without a stored
receipt, stays an error. Either way the warning does not invalidate an already
stored successful receipt. One hand-off is told to the process wall once
(`pr.opened`/`pr.handoff` per execution, PR, head and reason), however many callers
join it or polls find it done.

The result may carry `decisions`: at most 20 non-empty texts or objects
`{text, why?, alternatives?, evidence?}` that Canvas stores as the card's decisions
and hands to the next cards; the helper refuses a malformed list before sending. When
the worker drew its change with [PR Lens](opora-review-evidence.md), the helper adds
`result.lens`, a reference to the validated spec (`kind: pr-lens`, its `sha256`,
`bytes`, `validatedAt` and title). Canvas fixes no schema for it, so it is a pointer:
the spec itself still goes to Canvas with the pull request, as before, and the hash ties
the two together. An agent's own `lens` field is left as it is.

## Plan steps

Canvas pins a card's accepted plan steps (`spec.steps`, Canvas's
`docs/oporahub-plan-steps.md`) in the execution's immutable `assignment.steps`. When
there are any, the prompt carries them as an ordered checklist (id, title, kind,
`dependsOn`, every acceptance condition, `files` globs) and a fixed protocol:

- work strictly step by step in that (topological) order;
- one commit per step, with the message `step <id>: <title>`;
- verify each step's acceptance (run the relevant tests) before the next one, keeping
  each check's command and outcome for that step's `evidence.checks`;
- a step whose acceptance can't be met is reported `failed` (and the rest `skipped`),
  instead of improvising around it;
- files outside the step's globs are edited only with a note saying which and why.

The result then carries `stepResults: [{stepId, status: done|failed|skipped,
evidence: {notes, checks?, commits?}}]`. The helper doesn't take the agent's word for
the commits: it reads this branch's own commits (`git log HEAD --not --remotes` in the
worker's worktree), maps each `step <id>:` message to its step, and puts exactly those
SHAs in each step's `evidence.commits` (none found: none sent). It then validates
`stepResults` as Canvas does (known, unique step ids; status; `notes` up to 4000
characters; at most 50 checks of 1-500 characters and 50 SHAs) and, if Canvas would
refuse them, says why and sends nothing, so the agent can fix the same file and run the
helper again. `selfChecks` work as before, next to `stepResults`. When the assignment
has pinned steps and the result has no `stepResults` at all, the helper refuses it the same
way (naming the step ids to report) and sends nothing, because Canvas would never close the card.

Each step is also reported as soon as its commit is made, with the same helper and
bundle: `<helper> <bundle> step <id> [done|failed|skipped] [--notes <text>] [--check <text>]...`
(the prompt carries the exact command). It posts one checkpoint to
`POST /api/oporahub/executions/{id}/steps`; the commits again come from git, the notes
default to naming the step's commits, and the request id is derived from the content,
so retrying the same command replays the checkpoint and a corrected one is a new one.
A shape Canvas would refuse is refused locally with what to fix. If this run stops
early, the next run of the card starts at the first unfinished step (see
[handoff and resume](#handoff-and-resume)). Code: `src/server/opora/execution-step.ts`.

Readiness follows Canvas: on each read the office asks `GET /api/oporahub/agent-state` which cards
have a `claim` action `ready` (accepted steps, budget, no unfinished predecessor over a `next` edge);
those are the cards the 🛰️ Opora window lists. The office takes work only as
[tickets](#tickets); there is no manual take.
A claim whose preconditions carry `contextProtocolVersion: 2` (a card with an accepted Harness
kit) counts as ready only when the office runs with `AGENT_OFFICE_OPORA_CONTEXT_VERSION=2`.

### When Opora waits on a person

The same agent-state read (one request per poll) also says what only a person can unblock: a
`decision` whose action Canvas marks `blockReason: "human_only"` (accepting the baseline, a
changeset of plan steps), the `stages` that are `blocking` or `waiting` with their reason and count,
and how many cards Canvas holds back for those reasons (`57+` when its card list is cut short).
The floor's Opora state carries it as `humanWait` (at most 4 decisions and 6 stages; nothing when no
decision waits, or on a Canvas without agent-state). The 🛰️ Opora window shows it as one line,
*⏸️ Opora waits on a person: Přijmout výchozí zadání — until then nobody can take any card (57+
cards held back)*, with the stages under it and **↗ Decide in Opora** to the project there.

While there's no accepted baseline, no card can be claimed at all (Canvas refuses the execution a
ticket would start). A changeset wait leaves claims open: the line shows, and tickets go on. The boss board
lists each decision as a request for the boss ([Boss Office](boss-attention.md)). Code:
`src/server/opora/agent-state.ts`, `src/client/features/opora/human-wait.ts`;
[screenshot](shots/opora/opora-human-wait.png) (labeled fixture state, `tests/opora-human-wait.browser.mjs`).

A card without steps (an older Canvas, or a legacy accepted spec) gets the old prompt,
and any `stepResults` in its result are left out. Code: `src/server/opora/plan-steps.ts`,
used by `execution-prompt.ts`, `execution-worker.ts`, `pull-request-body.ts` and, for the
[isolated broker](opora-isolated-execution.md), `isolated-service.ts` and `isolated-reports.ts`.

## Tickets

The office takes work only as tickets from OPORA's heart, through its brain gate (Canvas
`docs/navrhy/2026-11-03-novy-zaklad.md` §3.3; code `src/server/opora/ticket-gate.ts`, `ticket-feedback.ts`, used by
`bridge.ts`). OPORA holds one ticket per worker session and shows it again on every `ticket.request` until
it's verified, so the office asks for new work in a lobby session that never takes one, and each ticket gets
a session of its own (`POST /api/gate/sessions`, the token in memory only, opened again on 401 or expiry).
On each poll:

1. `ticket.request {}` in the lobby: the oldest issued ticket, or none. No ticket, no work.
2. Room first: under the floor's tickets at once (`maxRuns`, 1–20, set in the 🛰️ Opora window as **🎫 Tickets at
   once** and kept in `.agent-office/opora.json`) and a desk free, or the ticket stays issued for a later poll.
   The desk is the ticket's: `machine.department` names the desks signed so (else the card's sector), and
   `machine.profile` the pipeline (`design` goes to the designers); without them the canvas's card decides.
3. The card's execution starts (`machine.cardId`, the claim above), then `ticket.claim {ticketId, executionId}`.
   A 409 (`ticket_execution`, `ticket_state`) or any failure before the worker sits down gives the execution back,
   and a ticket already claimed goes back with `ticket.release`.
4. The worker's prompt carries the ticket's body without ids (essence, what to build, open paths for successors,
   what to watch out for, pinned skills, when it's done) and the helper's `feedback KIND TEXT` command. The helper
   queues the item in `opora-executions/<executionId>-feedback.jsonl`; the office sends it as `ticket.feedback` and
   writes the ticket's feedback with the heart's answers to `<executionId>-ticket.json`, which `feedback` prints.
   A ticket on a web domain carries `machine.design = {revision, export}` (only OPORA's
   `/api/site-admin/export?…` path): the office fetches that zip in the ticket's session right after the claim
   and, right before the worker's first launch, unpacks it as the worktree's `design/` (the older one replaced,
   files read-only, `/design/` added to git's `info/exclude`), and the prompt says to take colours, fonts and
   sizes from its tokens only (`design-export.ts`). An `X-Design-Revision` other than the ticket's is a warning
   in the log; a failed download or a bad zip is logged and the work goes on without `design/`.
   The heart can also speak to the running worker (`ticket.direct` at the gate): a feedback item whose kind starts
   with `heart.` (`heart.hint`, `heart.course`, `heart.stop`) is typed into the worker's session once, as
   `Zpráva od srdce OPORY (<severity>): …` (`heart-messages.ts`), its id kept in `<executionId>-heart.json` so a
   restart never types it again, and confirmed to OPORA as the process event `worker.message.delivered`
   (`refs.cardId` = `machine.cardId`, `refs.executionId`, `detail` = `ticket=… feedback=… severity=…`). A worker that isn't
   running gets it at a later poll. `heart.stop` is typed first, then the run ends like a lost ticket (worker home,
   execution released). A worker without a ticket gets nothing.
5. After the hand-off (the pull request is out), `ticket.deliver {ticketId, summary, sha}` with the result's
   summary and the head commit; an open question is a 409 `ticket_state`, delivered at a later hand-off. From
   there OPORA moves the ticket on by itself (`verified`, `closed`, `failed`).

The run keeps its `ticketId` and its execution in `.agent-office/opora.json`. A ticket session's token isn't
kept: after a restart, and whenever the gate answers 401 (`gate_token_invalid`, an expired session), the
ticket's new session first sends `ticket.claim {ticketId, executionId}` for the same execution, and only then
the feedback, the request or the delivery. When OPORA answers `ticket_not_held` (another worker holds the
ticket now), the run ends cleanly: its worker goes home and its execution is released, with no hand-off and
no delivery.

## Pull request handoff

No agent has to open the execution's pull request. Once the result helper has a
receipt, it stores the reported result (never the capability) as
`opora-executions/<executionId>-reported.json`. Office then hands the work off
from the worker's worktree, when the worker updates, when authority ends after the
result, on each 20-second poll and before the lease is released:

1. With commits ahead of the worktree's base, it pushes `HEAD` to the deterministic
   branch `opora/<first 12 characters of the card id>/<executionId>` on `origin`.
2. It reuses the pull request already open (or closed) for that branch, or opens one
   with `gh pr create`, titled `Opora: <card title>`, against the branch the worktree
   was cut from. The body has the result's summary, for a card with [plan steps](#plan-steps)
   a `## Kroky plánu` section (each step with its reported status, its checks and the PR's
   own commits for it, read from the `step <id>:` messages in `<base>..HEAD`), and the sections Canvas's PR template
   rule asks for by name: `## Testing` (the tests and checks from its
   `evidence`/`checks`/`tests`), `## Risk` and `## Revert plan` (its `risk` and `revert`,
   or defaults), and ends with
   the trailers `Opora-Execution: <executionId>`, `Opora-Revision: <acceptedRevision>`
   and `Opora-Card: <cardId>`.
3. It links the pull request with POST `/api/oporahub/executions/{executionId}/pull-request`
   `{project, workspace, token, epoch, requestId, repository, number, headRef, headSha}`,
   using the execution's credentials; `requestId` is a UUID-shaped SHA-256 of the
   execution and head commit, so a retry is the same request. 404 (Canvas without
   the endpoint) is logged and the trailers let Canvas discover the PR later; 409 is
   logged as a conflict and not retried.

What became of each head commit is kept in `<executionId>-pull-request.json`, so the
same commit is never pushed or linked twice; a later commit updates the same PR and
links again. Office never merges or approves. A failed push, PR or link is a toast
and a server log line and never changes the stored Canvas result. Without a GitHub
`origin`, without `gh auth`, or with `AGENT_OFFICE_OPORA_AUTO_PR=off`, it skips with
a toast. Implementation: `src/server/opora/pull-request-handoff.ts` and
`pull-request-body.ts`; tests: `tests/opora-pull-request.test.ts`.

Once linked, Canvas can queue automated review jobs for the pull request; the office's
[review workers](opora-review-workers.md) run them when `AGENT_OFFICE_OPORA_REVIEWS=on`.

Once open, those pull requests can be kept rebased on their base, and a red base
branch bisected to the merge that broke it and reverted by pull request, with
`AGENT_OFFICE_OPORA_UPKEEP=on` and `AGENT_OFFICE_OPORA_GUARD=on`: see
[PR upkeep and the post-merge guard](opora-pr-upkeep.md).

Implementation lives in `src/server/opora/execution-*.ts`. The generic
`workers/launch-guards.ts` registry gates initial launches, restored terminals and
resume; floor composition registers the Opora guard before `workers.start()`.
Focused tests are `tests/opora-execution.test.ts` and `tests/opora.test.ts`.

## Budget protocol v2

Canvas advertises the protocol in execution context. Unenrolled cards retain v1;
once a human configures budgets, the card requires v2 with the current budget
policy head and previous execution ID. Office never falls back to v1 after v2
failure, and uncertain delivery reuses the original request and allocation.
Another owner, release, failed spawn or restart does not refund attempts.

Each v2 execution pins its policy, allocation, attempt, repair round and fixed
server deadline. Office validates these immutable fields on renewal and restore.
The monotonic watchdog is capped at the original locally observed run deadline,
including request latency. Renewing a lease cannot buy more runtime. Saved
workers revalidate their original authority and cannot claim replacement budget.
Graceful shutdown conservatively marks budgeted runs ended after requesting stop;
it does not automatically resume them or claim another attempt on restart. An
unreleased Canvas lease can remain until release or expiry. Crash recovery of a
saved working run still requires the original allocation and deadline.

Configure or raise limits in Canvas OporaHub as a human. After accepting a new
plan revision, configure its new budget family before dispatching an enrolled
card again. Cancellation in Canvas revokes write authority immediately; Office
observes it through bounded renewal and requests worker stop. During a network
partition the last known deadline is the local stop trigger.

An observed server clock regression freezes budget authority for the whole
Canvas project. Read history and cancel affected runs in Canvas; investigate the
server clock. This release has no clock-reset API. Do not delete budget tables
or claim a different owner to recover authority.

These are authority and launch-count limits. Current CLI usage reports do not
enforce a provider dollar/token cap, and the process adapter does not prove
containment of all descendants. Do not treat a successful stop call as a hard
process-tree guarantee. Reported results still need independent review.

Development verification: `npm run typecheck`, `npm test`, `npm run build` and
`tests/size.test.ts`. On Windows the untouched baseline has unrelated shell-fixture,
symlink-permission and process-lifecycle failures; use a bounded Node test run to
compare those separately from these protocol tests.

## Context protocol v2

Set `AGENT_OFFICE_OPORA_CONTEXT_VERSION=2` before starting Office to explicitly
select sparse context validation. Leave the variable unset for existing v1 behavior.
Other values are rejected. Canvas must provide the context-v2 API; Office sends
POST `/api/oporahub/executions/context` with `contextProtocolVersion: 2`, then claims
that exact version. It never retries an unsupported or refused v2 request as v1.
Context version and budget execution version are negotiated independently, so a
sparse execution can use either unbudgeted v1 or budgeted v2 authority.

Canvas pins the original accepted revision and dependency context. A heartbeat can
advance the checked accepted head when all intermediate accepted and live changes
preserve that context. Office validates the public proof, its original revision
and bounded counts; it retains the original assignment, epoch, token and budget.
Missing proofs, context downgrades or changed origins prevent launch or renewal.
Private raw context pins and project secrets remain in Canvas and are not part of
the Office lease, worker prompt or result receipt.

Sparse dispatch skips both dynamic task preparation and prompt decoration, including
the live harness context and REA brief normally appended by those callbacks. It uses
only the immutable assignment and static protocol `opora-office-execution/2`.
The private bundle records that instruction version. Restart validates the original
bundle and assignment files before revalidating the original execution, even when
the execution has no authority budget. Missing or inconsistent files leave the
worker stopped; Office does not recapture task data or claim a replacement run.
Sparse shutdown requests a stop and keeps the worktree, with the same process-tree
limitations described above. Changing the environment setting does not downgrade
a saved sparse run.

These proofs cover Canvas's declared accepted/live dependency sources. They do not
independently verify external file or link bytes, provider usage, process isolation
or reported worker results. Focused coverage includes `tests/opora-context.test.ts`.
