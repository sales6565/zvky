/* WHICH MEETING CONTROL A PERSON GETS ON A PROJECT (Prompt 91 Part B).
 *
 * THE BUG THIS EXISTS TO CLOSE. The two lists were built independently:
 * projectMeetingProjectsFor() returned the projects somebody can see MINUS the
 * ones they lead, and tlActionProjectsFor() returned the ones they lead but
 * only if they hold timesheet.tl_action. A lead without that key therefore
 * fell between them and saw NEITHER control — the Project Meeting box was
 * taken away because they lead the project, and the TL Action box was never
 * offered because they lack the key. Nothing in either function was wrong on
 * its own; the gap was between them, which is why it needed one function.
 *
 * THE RULE, in order, and it can never answer "nothing" to somebody who holds
 * the plain key while its switch is on:
 *
 *   TL Action        they lead this project, hold timesheet.tl_action, and its
 *                    switch is on.
 *   Project Meeting  otherwise, if they hold timesheet.project_meeting and its
 *                    switch is on — INCLUDING when they lead the project. That
 *                    "including" is the fix: leading a project is a reason to
 *                    offer the richer control, never a reason to withdraw the
 *                    plain one.
 *   nothing          only when they hold neither key, or both switches are off.
 *
 * MIRRORED INTO public/index.html so the page and the server cannot drift. A
 * test compares the block character for character; there is no build step.
 */

/* ===== MIRROR START: meeting-controls ===== */
const MEETING_CONTROL = { tlAction: 'tl_action', projectMeeting: 'project_meeting', none: null };

function meetingControlFor({
  leadsProject = false,
  hasTlAction = false,
  tlActionEnabled = false,
  hasProjectMeeting = false,
  projectMeetingEnabled = false,
} = {}) {
  if (leadsProject && hasTlAction && tlActionEnabled) return MEETING_CONTROL.tlAction;
  if (hasProjectMeeting && projectMeetingEnabled) return MEETING_CONTROL.projectMeeting;
  return MEETING_CONTROL.none;
}
/* ===== MIRROR END: meeting-controls ===== */

module.exports = { MEETING_CONTROL, meetingControlFor };
