/* MOVING A FREELANCER'S ASSET ON THEIR BEHALF (Prompt 86 Part B).
 *
 * A freelancer has no login, so nobody can press Accept and Start or Submit on
 * their work. This is the named table of the moves internal staff may make for
 * them — and it is DERIVED from src/asset-workflow.js rather than written out,
 * because a second opinion about what the pipeline allows is how two parts of
 * an application come to disagree about the same asset.
 *
 * Each row names a graph action. The `from` and `to` of every move come from
 * that action's own entry, checked at module load: if somebody changes the
 * graph, this either follows it or fails loudly, and cannot quietly describe a
 * pipeline that no longer exists.
 *
 * ===========================================================================
 * TWO MOVES THE BRIEF ASKED FOR THAT THE GRAPH DOES NOT HAVE.
 *
 * 1. "TL Feedbacks / CD Feedbacks / Game Feedback -> In Progress (Freelancer
 *    started rework)". There is no transition from any feedback status to
 *    in_progress. `accept` runs from `assigned` and nowhere else. The normal
 *    artist flow does not pass through In Progress on rework either: `submit`
 *    accepts tl_changes_requested, cd_changes_requested and game_feedback
 *    directly. The brief says these moves should work "as the normal artist
 *    flow allows", and the normal artist flow allows resubmitting from the
 *    feedback status itself — so that is the move below, and there is no
 *    separate "started rework" step because the pipeline has no such state.
 *
 * 2. "Move back one stage to correct a mistake". No backward transition
 *    exists. Today the only way to move an asset against the flow is the
 *    forced-status edit on PATCH /assets/:id, which answers 409 — "Status
 *    moves through review are handled by the submit/review/deliver actions,
 *    not a direct edit" — to anybody without asset.override_stage, and limits
 *    everybody else to the three FREE_STATUSES.
 *
 *    The brief asks for it under freelancers.move_stage, which is a WIDENING:
 *    status-forcing on a freelancer asset becomes available to the holders of
 *    that key rather than to override_stage's. It is built as asked and kept
 *    as narrow as the words allow — only on an asset a freelancer actually
 *    holds, only back along this table's own edges, only one step, and only
 *    with a reason, which is required rather than optional. It is reported as
 *    a widening rather than slipped in.
 * ===========================================================================
 */
const workflow = require('./asset-workflow');

/* The graph's entry for an action, narrowed to one `from` status. An action
   like `submit` appears three times in TRANSITIONS with different `from` sets
   and different destinations, so the row has to say which one it means. */
function edge(action, from) {
  const found = workflow.TRANSITIONS.filter((t) => t.action === action
    && t.from.includes(from));
  if (found.length !== 1) {
    throw new Error(`freelancer-stage: ${action} from ${from} matches `
      + `${found.length} transitions in the workflow graph — the table and the `
      + 'graph have drifted');
  }
  return found[0];
}

/* THE TABLE. `label` is what the button says and what the event note begins
   with; `needsLink` is the graph's own submission rule, not a second one. */
const ROWS = [
  { from: 'assigned', action: 'accept', label: 'Freelancer started' },
  { from: 'in_progress', action: 'submit', label: 'Freelancer submitted', needsLink: true },
  { from: 'tl_changes_requested', action: 'submit', label: 'Freelancer resubmitted', needsLink: true },
  { from: 'cd_changes_requested', action: 'submit', label: 'Freelancer resubmitted', needsLink: true },
  { from: 'game_feedback', action: 'submit', label: 'Freelancer resubmitted', needsLink: true },
];

/* Resolved against the graph once, at load. A `to` that the graph computes
   from context — submit out of cd_changes_requested goes to the CD or the TL
   depending on a setting — is left as the function the graph gave, and
   resolved per request. */
const MOVES = ROWS.map((row) => {
  const found = edge(row.action, row.from);
  return {
    ...row,
    to: found.to,
    describe: found.describe || row.label,
  };
});

const BY_FROM = new Map();
for (const m of MOVES) {
  if (!BY_FROM.has(m.from)) BY_FROM.set(m.from, []);
  BY_FROM.get(m.from).push(m);
}

/* THE BACK EDGES, derived from the forward ones rather than listed.
 *
 * "One stage back" means: the status this asset would have come from, by this
 * table's own forward move. So the only destinations a move-back can reach are
 * ones a freelancer asset genuinely passed through on the way here — it cannot
 * be used to park an asset in a state the proxy flow never produces. */
const BACK = new Map();
for (const m of MOVES) {
  if (typeof m.to !== 'string') continue;
  /* The LAST forward move into a status wins where several reach it: submit
     lands on pending_tl_review from three different places, and the honest
     answer to "where did this come from" is ambiguous, so a move back out of
     it is offered to the one the asset's own history names. The route reads
     the history; this map is only what the page offers. */
  if (!BACK.has(m.to)) BACK.set(m.to, []);
  BACK.get(m.to).push(m.from);
}

const forwardFrom = (status) => (BY_FROM.get(status) || []);
const backFrom = (status) => (BACK.get(status) || []);

/* Is this a move this table knows about, from this status? */
function findMove(from, to) {
  return forwardFrom(from).find((m) => (typeof m.to === 'string' ? m.to === to : false)) || null;
}

module.exports = { MOVES, forwardFrom, backFrom, findMove, edge };
