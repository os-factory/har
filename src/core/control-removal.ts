/**
 * Mission Control leaves in HAR 3.0. Everything keeps working through 2.x; the
 * notice tells people early enough to plan for it.
 */
export const CONTROL_REMOVAL_GUIDE_URL = 'https://harproject.dev/docs/guides/mission-control/#removal-in-har-30';

export const CONTROL_REMOVAL_NOTICE =
  'Mission Control will be removed in HAR 3.0. It keeps working in every 2.x release. ' +
  `har tui shows your slots and runs in the terminal. What changes and when: ${CONTROL_REMOVAL_GUIDE_URL}`;
