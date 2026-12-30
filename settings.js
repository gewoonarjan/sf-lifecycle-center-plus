// Salesforce Lifecycle Center Plus — settings, shared by the content script, the service worker and the popup.
const LCP = (() => {
  const DEFAULTS = {
    promotions: 'days',   // last stage of the pipeline: 'days' = per date, 'latest' = Salesforce standard
    showCopy: true,       // Copy list per date, in the overview of 'days'
    showInReview: true,   // block with work items in review below Approved Work Items
    showReady: true,      // Ready to Promote button on the work items in review
    showPrepare: true,    // prepare buttons on the work items in the stage before the last one
    showGit: true,        // link to the pull request on work items
    editTitles: true,     // pencil next to the work item number in the pipeline
    // test option that is chosen when Promotion Options opens; 'Default' = as Salesforce does it
    testsLast: 'Default',  // promotions to the last stage (Production)
    testsOther: 'Default', // promotions to the other stages
    hideAgentforce: false, // Agentforce Vibes Org + Resolve Using Agentforce
    hideClosed: true,     // hide older closed work items in work item lists
    showStalled: true,    // Stalled badges on work items and running deployments
    // hours a work item may stay in a status before it counts as stalled; 0 = off
    limits: { NEW: 0, IN_PROGRESS: 24, IN_REVIEW: 24, MERGE_CONFLICT: 24, READY_TO_PROMOTE: 24, PROMOTED: 48 },
    skipWeekends: true,
    deployMinutes: 30,    // running deployment; 0 = off
  };
  const DAYS = 2;         // days of closed work items to show, including today
  const merge = (s) => ({ ...DEFAULTS, ...s, limits: { ...DEFAULTS.limits, ...((s && s.limits) || {}) } });
  const load = async () => merge((await chrome.storage.sync.get('settings')).settings);
  const save = (s) => chrome.storage.sync.set({ settings: s });
  return { DEFAULTS, DAYS, merge, load, save };
})();
