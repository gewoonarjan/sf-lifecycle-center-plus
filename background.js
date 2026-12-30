// Salesforce Lifecycle Center Plus — background service worker.
// Talks to the REST API of the org you are looking at, with the session you already have in this browser.
// Nothing goes anywhere else. It only reads, with three exceptions that each need a click of yours:
// prepareItem (Prepare), markReady (Ready to Promote) and saveTitle (a title you edited).

importScripts('settings.js');

const API = 'v68.0';          // the version this was built and tested with (Winter '27)
const mode = new Map();       // lightning host -> 'next' (standard objects) | 'legacy' (managed package)
const resolved = new Map();   // id of a running operation -> { items, stage, stageKind, org, pipelineId }: its work items, once known
const attempts = new Map();   // managed package only: id of a running operation -> { n: times its work items were looked for, org }
const IN_FLIGHT = ['NEW', 'IN_PROGRESS', 'FINALIZING']; // a request of Salesforce that is still running

// Ids are checked before they go into a query or a URL. These prefixes are the same in every org.
const WORK_ITEM_ID = /^1fk[a-zA-Z0-9]{12,15}$/;
const WORK_ITEM_NUMBER = /^[A-Za-z]{1,5}-\d+$/;
const STAGE_ID = /^1QV[a-zA-Z0-9]{12,15}$/;
const PIPELINE_ID = /^1PJ[a-zA-Z0-9]{12,15}$/;

// What a page can ask for. Each gets the host of the tab that asks and the message.
const HANDLERS = {
  'uxplus-poll': (host, m) => poll(host, m.pipelineId),
  'uxplus-workitems': (host, m) => workItems(host, m.ids || []),
  'uxplus-closed': (host, m) => closedItems(host, m.stageId, m.since, m.older),
  'uxplus-review': (host, m) => reviewItems(host, m.stageId),
  'uxplus-prepstate': (host, m) => prepareState(host, m.stageId),
  'uxplus-prepare': (host, m) => prepareItem(host, m.stageId, m.workItemId),
  'uxplus-ready': (host, m) => markReady(host, m.id),
  'uxplus-title': async (host, m) => ({ title: (await readTitle(host, m.id)).Subject || '' }),
  'uxplus-savetitle': (host, m) => saveTitle(host, m.id, m.from, m.to),
  'uxplus-authors': (host, m) => gitAuthors(host, m.ids || []),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !Object.hasOwn(HANDLERS, msg.type)) return undefined;
  Promise.resolve().then(() => HANDLERS[msg.type](pageHost(sender), msg))
    .then(sendResponse, (e) => sendResponse({ error: String((e && e.message) || e) }));
  return true; // the answer comes later
});

// The org is the one of the tab that asks. It is never taken from the message itself.
function pageHost(sender) {
  const host = new URL(sender.origin || sender.url).host;
  if (!/\.(lightning\.force|my\.salesforce)\.com$/.test(host)) throw new Error('Not a Salesforce page');
  return host;
}

async function getSession(host) {
  const apiHost = host.replace(/\.lightning\.force\.com$/, '.my.salesforce.com');
  let c = await chrome.cookies.get({ url: `https://${apiHost}/`, name: 'sid' });
  if (c && c.value) return { apiHost, sid: c.value };
  // The API domain has another name than expected: a session id starts with the id of its org, so look for that.
  const cur = await chrome.cookies.get({ url: `https://${host}/`, name: 'sid' });
  if (cur && cur.value) {
    const orgId = cur.value.split('!')[0];
    const all = await chrome.cookies.getAll({ name: 'sid', domain: 'salesforce.com', secure: true });
    c = all.find((x) => x.value.startsWith(orgId + '!') && /\.my\.salesforce\.com$/.test(x.domain));
    if (c) return { apiHost: c.domain.replace(/^\./, ''), sid: c.value };
  }
  throw new Error('No Salesforce session found for ' + host);
}

// Queries that are asked at the same moment go to Salesforce as one Composite request: up to 5 count as a single API call.
const waiting = new Map();    // apiHost + session -> queries for the next request

function query(sess, soql, tooling) {
  if (tooling) return queryNow(sess, soql, true);
  return new Promise((resolve, reject) => {
    const key = `${sess.apiHost}|${sess.sid}`;
    if (!waiting.has(key)) {
      waiting.set(key, []);
      setTimeout(() => {
        const jobs = waiting.get(key);
        waiting.delete(key);
        while (jobs.length) sendQueries(sess, jobs.splice(0, 5));
      }, 60);
    }
    waiting.get(key).push({ soql, resolve, reject });
  });
}

async function sendQueries(sess, jobs) {
  const separately = () => jobs.forEach((j) => queryNow(sess, j.soql).then(j.resolve, j.reject));
  if (jobs.length === 1) { separately(); return; }
  let answers;
  try {
    const res = await fetch(`https://${sess.apiHost}/services/data/${API}/composite`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sess.sid}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allOrNone: false,
        compositeRequest: jobs.map((j, n) => ({ method: 'GET', url: `/services/data/${API}/query/?q=${encodeURIComponent(j.soql)}`, referenceId: `q${n}` })),
      }),
    });
    if (!res.ok) {
      // An expired session, a reached limit or a server that is down fails for every query: one by one only costs more calls.
      if (res.status === 401 || res.status === 403 || res.status >= 500) {
        const error = apiError(res.status, await res.text().catch(() => ''));
        jobs.forEach((j) => j.reject(error));
        return;
      }
      throw new Error(`API ${res.status}`);
    }
    answers = new Map((await res.json()).compositeResponse.map((r) => [r.referenceId, r]));
  } catch (e) { separately(); return; }
  jobs.forEach((j, n) => {
    const r = answers.get(`q${n}`);
    if (r && r.httpStatusCode === 200) j.resolve(r.body.records || []);
    else j.reject(apiError(r ? r.httpStatusCode : 0, JSON.stringify(r ? r.body : '')));
  });
}

function apiError(status, body) {
  const code = (/"errorCode"\s*:\s*"(\w+)"/.exec(body) || [])[1]; // can be past the part that is kept
  return new Error(`API ${status}: ${code ? code + ' ' : ''}${body.slice(0, 300)}`);
}

async function queryNow(sess, soql, tooling) {
  const res = await fetch(`https://${sess.apiHost}/services/data/${API}/${tooling ? 'tooling/' : ''}query/?q=${encodeURIComponent(soql)}`, {
    headers: { Authorization: `Bearer ${sess.sid}`, Accept: 'application/json' },
  });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch (_) {}
    throw apiError(res.status, body);
  }
  return (await res.json()).records || [];
}

// A change in the org: one request. Gives the answer of Salesforce, or its message when it refuses.
async function send(sess, method, path, body) {
  const res = await fetch(`https://${sess.apiHost}/services/data/${API}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${sess.sid}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let answer = null;
  try { answer = await res.json(); } catch (_) {} // a saved record gives no content
  const first = Array.isArray(answer) ? answer[0] : answer;
  if (!res.ok) throw new Error((first && first.message) || `Salesforce answered with status ${res.status}`);
  return first;
}

const inList = (ids) => ids.map((i) => `'${i}'`).join(',');
const isAutoNumber = (s) => /^[A-Za-z]{1,5}-?\d+$/.test(s || '');

// pipelineId: the pipeline on the page, so only its promotions are shown. Without one (another page): all of the org.
async function poll(host, pipelineId) {
  if (pipelineId && !PIPELINE_ID.test(pipelineId)) throw new Error('Unknown pipeline');
  const sess = await getSession(host);
  if (mode.get(host) !== 'legacy') {
    try {
      const r = await pollNext(sess, pipelineId || '');
      mode.set(host, 'next');
      return r;
    } catch (e) {
      // Org without the next-generation objects -> managed package (sf_devops) data model
      if (mode.get(host) === 'next' || !/INVALID_TYPE|not supported|NOT_FOUND/i.test(e.message)) throw e;
      mode.set(host, 'legacy');
    }
  }
  return pollLegacy(sess); // the managed package always shows the whole org
}

// What is remembered of operations that are no longer running goes away. Only within what was asked for: another org
// or another pipeline can be open in a second window.
function forget(map, sess, live, pipelineId) {
  for (const [k, v] of map) {
    if (!live.has(k) && v.org === sess.apiHost && (!pipelineId || v.pipelineId === pipelineId)) map.delete(k);
  }
}

// ===================== Pull request of a work item =====================
// Salesforce only keeps the number of the pull request that is open now and clears it after a promotion. The last number
// is remembered here, so the link still works after that. Without a number: the merge commit, which Salesforce does keep and
// which has the same changed files, and otherwise the pull requests of the branch.
const GIT_FIELDS = ['ReviewRemoteReference', 'SourceCodeRepositoryBranch.Name', 'SourceCodeRepositoryBranch.SourceCodeRepository.Name',
  'SourceCodeRepositoryBranch.SourceCodeRepository.ExternalRepositoryName', 'SourceCodeRepositoryBranch.SourceCodeRepository.RepositoryOwner',
  'SourceCodeRepositoryBranch.SourceCodeRepository.Provider', 'SourceCodeRepositoryBranch.SourceCodeRepository.SourceCodeRepoProvider.BaseUrl'];

// make: list of extra fields -> SOQL. Without access to the repository objects the rest still works.
async function queryWithGit(sess, make) {
  try { return await query(sess, make(GIT_FIELDS.map((f) => `, ${f}`).join(''))); } catch (e) {
    if (!/INVALID_FIELD/.test(e.message)) throw e;
    return query(sess, make(''));
  }
}

let remembering = Promise.resolve();
// wis: WorkItem records with GIT_FIELDS, merged: work item id -> merge commit. Returns { work item id: { url, number, commit } }.
function gitLinks(sess, wis, merged = new Map()) {
  const run = async () => {
    const key = `pulls|${sess.apiHost}`;
    const known = (await chrome.storage.local.get(key))[key] || {};
    let changed = false;
    const links = {};
    for (const w of wis) {
      const branch = w.SourceCodeRepositoryBranch;
      const repo = branch && branch.SourceCodeRepository;
      const other = repo && repo.SourceCodeRepoProvider && repo.SourceCodeRepoProvider.BaseUrl; // a server of your own
      if (!repo || repo.Provider !== 'GITHUB' || !repo.RepositoryOwner || (other && !/^https:\/\/(api\.)?github\.com(\/|$)/i.test(other))) continue;
      const now = /^\d+$/.test(w.ReviewRemoteReference || '') ? w.ReviewRemoteReference : '';
      if (now && known[w.Id] !== now) { delete known[w.Id]; known[w.Id] = now; changed = true; }
      const number = now || known[w.Id] || '';
      const commit = number ? '' : merged.get(w.Id) || '';
      if (!number && !commit && /^(NEW|PLANNED|IN_PROGRESS)$/.test(w.Status)) continue; // no pull request yet
      const base = `https://github.com/${encodeURIComponent(repo.RepositoryOwner)}/${encodeURIComponent(repo.ExternalRepositoryName || repo.Name)}`;
      links[w.Id] = { number, commit, url: number ? `${base}/pull/${number}/files` : commit ? `${base}/commit/${commit}` : `${base}/pulls?q=${encodeURIComponent(`is:pr head:${branch.Name}`)}` };
    }
    if (changed) await chrome.storage.local.set({ [key]: Object.fromEntries(Object.entries(known).slice(-2000)) });
    return links;
  };
  const result = remembering.then(run); // one at a time, they share the same list
  remembering = result.catch(() => {});
  return result.catch(() => ({}));
}

// ===================== Status and time in status of work items =====================
// LastModifiedDate also moves on every sync, so the last status transition in the activity log is used.
async function workItems(host, ids) {
  // approved items in the pipeline are only known by their number
  const names = ids.filter((i) => WORK_ITEM_NUMBER.test(i)).slice(0, 150);
  ids = ids.filter((i) => WORK_ITEM_ID.test(i)).slice(0, 150);
  if (!ids.length && !names.length) return { items: {} };
  const where = (id, name) => [ids.length && `${id} IN (${inList(ids)})`, names.length && `${name} IN (${inList(names)})`].filter(Boolean).join(' OR ');
  const sess = await getSession(host);
  // a sandbox shows the work items of Production in the DX Inspector bar, but does not have their data
  const noData = (e) => { if (/INVALID_FIELD|INVALID_TYPE/.test(e.message)) return []; throw e; };
  const [wis, logs, merges] = await Promise.all([
    queryWithGit(sess, (git) => `SELECT Id, Name, Status, CreatedDate${git} FROM WorkItem WHERE ${where('Id', 'Name')}`).catch(noData),
    // one row per work item, not every transition it ever made
    query(sess, 'SELECT WorkItemId, MAX(ActivityDate) latest FROM DevopsActivityLog ' +
      `WHERE (${where('WorkItemId', 'WorkItem.Name')}) AND ActivityType = 'WORK_ITEM_STATE_TRANSITION' GROUP BY WorkItemId`).catch(noData),
    query(sess, 'SELECT WorkItemId, MergeRemoteReference FROM DevopsPipelnStgPromWkItem ' +
      `WHERE (${where('WorkItemId', 'WorkItem.Name')}) AND MergeRemoteReference != null ORDER BY MergeCompletionDate`).catch(() => []),
  ]);
  const last = new Map(logs.map((l) => [l.WorkItemId, l.latest]));
  const items = {};
  const git = await gitLinks(sess, wis, new Map(merges.filter((m) => /^[0-9a-f]{7,64}$/i.test(m.MergeRemoteReference)).map((m) => [m.WorkItemId, m.MergeRemoteReference]))); // the last one stays
  for (const w of wis) items[w.Id] = items[w.Name] = { status: w.Status, since: last.get(w.Id) || w.CreatedDate, git: git[w.Id] || null };
  return { items };
}

// ===================== Work items promoted to the last stage =====================
async function closedItems(host, stageId, since, knownOlder) {
  if (!STAGE_ID.test(stageId || '')) throw new Error('Unknown stage');
  const from = new Date(since);
  const sess = await getSession(host);
  const base = 'FROM DevopsPipelnStgPromWkItem WHERE ' +
    `DevopsPipelnStgProm.PipelineStageId = '${stageId}' AND DevopsPipelnStgProm.Status = 'SUCCESS' AND WorkItem.Status = 'CLOSED' `;
  // a promotion can start before midnight and finish after it: read one extra day and filter on the finish time
  const start = new Date(from.getTime() - 864e5).toISOString();
  const [rows, before] = await Promise.all([
    query(sess, 'SELECT WorkItem.Id, WorkItem.Name, WorkItem.Subject, DevopsPipelnStgProm.CreatedDate, ' +
      `DevopsPipelnStgProm.RequestInfo.RequestCompletionDate ${base}AND DevopsPipelnStgProm.CreatedDate >= ${start} ` +
      'ORDER BY DevopsPipelnStgProm.CreatedDate DESC LIMIT 1000'),
    knownOlder ? [{}] : query(sess, `SELECT Id ${base}AND DevopsPipelnStgProm.CreatedDate < ${start} LIMIT 1`),
  ]);
  const seen = new Map();
  let older = before.length > 0;
  for (const r of rows) {
    const p = r.DevopsPipelnStgProm;
    const at = (p.RequestInfo && p.RequestInfo.RequestCompletionDate) || p.CreatedDate;
    if (seen.has(r.WorkItem.Id)) continue;
    if (new Date(at) < from) { older = true; continue; }
    seen.set(r.WorkItem.Id, { id: r.WorkItem.Id, name: r.WorkItem.Name, subject: r.WorkItem.Subject || '', at });
  }
  return { items: [...seen.values()].sort((a, b) => new Date(b.at) - new Date(a.at)), older };
}

// ===================== Work items in review, for the projects of a pipeline =====================

// The stages hardly ever change: ask once per browser session. Not in memory only, Edge and Chrome stop this worker when it is idle.
const stagesAsked = new Map(); // storage key -> request that is under way, for callers at the same moment

async function stageInfo(sess, stageId) {
  if (!STAGE_ID.test(stageId || '')) throw new Error('Unknown stage');
  const key = `stages|${sess.apiHost}`;
  let all = (await chrome.storage.session.get(key))[key];
  if (!all || !all[stageId]) {
    if (!stagesAsked.has(key)) stagesAsked.set(key, readStages(sess, key).finally(() => stagesAsked.delete(key)));
    all = await stagesAsked.get(key);
    if (!all[stageId]) throw new Error('Unknown stage');
  }
  return all[stageId];
}

async function readStages(sess, key) {
  const all = {};
  for (const s of await query(sess, 'SELECT Id, DevopsPipelineId, NextStageId, NextStage.NextStageId FROM DevopsPipelineStage')) {
    all[s.Id] = { pipelineId: s.DevopsPipelineId, nextId: s.NextStageId, beforeLast: !!s.NextStageId && !s.NextStage.NextStageId };
  }
  await chrome.storage.session.set({ [key]: all });
  return all;
}

async function reviewItems(host, stageId) {
  const sess = await getSession(host);
  const { pipelineId } = await stageInfo(sess, stageId);
  const rows = await query(sess, "SELECT Id, Name, Subject, AssignedTo.Name, AssignedTo.SmallPhotoUrl FROM WorkItem WHERE Status = 'IN_REVIEW' " +
    `AND DevopsProjectId IN (SELECT DevopsProjectId FROM DevopsProjectPipeline WHERE DevopsPipelineId = '${pipelineId}') ORDER BY Name LIMIT 200`);
  return {
    items: rows.map((w) => ({
      id: w.Id, name: w.Name, subject: w.Subject || '',
      user: (w.AssignedTo && w.AssignedTo.Name) || '', photo: (w.AssignedTo && w.AssignedTo.SmallPhotoUrl) || '',
    })),
  };
}

// Same request as Salesforce's own CLI: only from In Review, and through the DevOps API so Salesforce handles the change of status.
async function markReady(host, id) {
  const { showReady, showInReview } = await LCP.load();
  if (!showReady || !showInReview) throw new Error('Ready to Promote is turned off in the settings');
  if (!WORK_ITEM_ID.test(id || '')) throw new Error('Unknown work item');
  const sess = await getSession(host);
  const [w] = await query(sess, `SELECT Status, DevopsProjectId FROM WorkItem WHERE Id = '${id}'`);
  if (!w) throw new Error('Work item not found');
  if (w.Status === 'READY_TO_PROMOTE') return { success: true };
  if (w.Status !== 'IN_REVIEW') throw new Error('This work item is no longer in review. Refresh the page.');
  const answer = await send(sess, 'PATCH', `connect/devops/projects/${w.DevopsProjectId}/workitem/${id}`, { status: 'READY_TO_PROMOTE' });
  if (answer && String(answer.success) === 'false') throw new Error(answer.errorMessage || 'Salesforce did not change the status');
  return { success: true };
}

// ===================== Prepare a work item for promotion to the last stage =====================
// Same rules as Salesforce's own Custom Promotion window (WorkItem.RebaseStatus + ReviewRemoteReference).

async function prepareState(host, stageId) {
  const sess = await getSession(host);
  if (!(await stageInfo(sess, stageId)).beforeLast) return { beforeLast: false, items: {} };
  const rows = await queryWithGit(sess, (git) => `SELECT Id, Name${git || ', ReviewRemoteReference'}, RebaseStatus.Id, RebaseStatus.Status, RebaseStatus.Message, ` +
    `RebaseStatus.ErrorDetails FROM WorkItem WHERE DevopsPipelineStageId = '${stageId}' AND Status = 'PROMOTED'`);
  const items = {};
  const git = await gitLinks(sess, rows);
  for (const w of rows) {
    const r = w.RebaseStatus || {};
    const state = r.Status === 'ERROR' ? 'failed'
      : IN_FLIGHT.includes(r.Status) ? 'preparing'
        : r.Status === 'SUCCESS' && w.ReviewRemoteReference ? 'ready' : 'none';
    items[w.Id] = {
      name: w.Name, state, git: (w.ReviewRemoteReference && git[w.Id]) || null, request: r.Id || '',
      error: state === 'failed' ? r.ErrorDetails || r.Message || 'Preparation failed' : '',
    };
  }
  return { beforeLast: true, items };
}

async function prepareItem(host, stageId, workItemId) {
  if (!(await LCP.load()).showPrepare) throw new Error('Preparing work items is turned off in the settings');
  if (!WORK_ITEM_ID.test(workItemId || '')) throw new Error('Unknown work item');
  // the page can be out of date, so look again right before the change
  const { beforeLast, items } = await prepareState(host, stageId);
  const item = items[workItemId];
  if (!beforeLast || !item) throw new Error('This work item is no longer in this stage. Refresh the page.');
  if (item.state === 'ready' || item.state === 'preparing') return { success: true };
  if (Object.values(items).some((i) => i.state === 'preparing')) throw new Error('Another work item is being prepared. Try again when it is done.');
  const sess = await getSession(host);
  const { pipelineId, nextId } = await stageInfo(sess, stageId);
  const answer = await send(sess, 'POST', `connect/devops/pipelines/${pipelineId}/promote/oneoff/prepare`,
    { selectedWorkItemId: workItemId, sourceStageId: stageId, targetStageId: nextId });
  if (!answer || String(answer.success) !== 'true') throw new Error((answer && answer.errorMessage) || 'Salesforce did not start the preparation');
  return { success: true };
}

// ===================== Edit the title of a work item =====================
// id: record id or number, because approved items in the pipeline only have their number.
async function readTitle(host, id) {
  const byId = WORK_ITEM_ID.test(id || '');
  if (!byId && !WORK_ITEM_NUMBER.test(id || '')) throw new Error('Unknown work item');
  const rows = await query(await getSession(host), `SELECT Id, Subject FROM WorkItem WHERE ${byId ? 'Id' : 'Name'} = '${id}' LIMIT 2`);
  if (rows.length !== 1) throw new Error('Work item not found');
  return rows[0];
}

async function saveTitle(host, id, from, to) {
  if (!(await LCP.load()).editTitles) throw new Error('Editing titles is turned off in the settings');
  to = String(to || '').trim();
  if (!to) throw new Error('Enter a title');
  if (to.length > 255) throw new Error('Use at most 255 characters');
  const w = await readTitle(host, id);
  if ((w.Subject || '') !== from) throw new Error(`Not saved: the title was changed in the meantime to "${w.Subject || ''}"`);
  if (to === from) return { title: to };
  await send(await getSession(host), 'PATCH', `sobjects/WorkItem/${w.Id}`, { Subject: to });
  return { title: to };
}

// ===================== Git author of commits made outside the UI =====================
// Salesforce records such a commit under the user whose session ran the sync. The real author is
// kept in WorkItemComponent.ChangedBy ("Name <email>"); these commits have OperationType INSPECT.

// Shown as the Salesforce user with the same e-mail address, otherwise as the Git name.
const userNames = new Map();  // apiHost|email -> Salesforce user name ('' = no such user)
const soqlStr = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

// ids: DevopsActivityLog (9Ka) and WorkItemComponent (1Qk) record ids shown on the page.
// Returns { authors: { id: { name, raw, sha } }, retry: [ids whose components are not there yet] }.
async function gitAuthors(host, ids) {
  ids = ids.filter((i) => /^(9Ka|1Qk)[a-zA-Z0-9]{12,15}$/.test(i)).slice(0, 200);
  const acts = ids.filter((i) => i.startsWith('9Ka'));
  const comps = ids.filter((i) => i.startsWith('1Qk'));
  const sess = await getSession(host);
  const sel = 'SELECT Id, ChangedBy, WorkItemComponentList.WorkItemId, WorkItemComponentList.CommitDate, ' +
    "WorkItemComponentList.CommitReference FROM WorkItemComponent WHERE WorkItemComponentList.RequestInfo.OperationType = 'INSPECT' " +
    'AND ChangedBy != null AND ';
  const found = new Map(); // id -> WorkItemComponent
  const retry = [];

  // both at the same moment, so they are one API call
  const [listed, logged] = await Promise.all([
    comps.length ? query(sess, `${sel}Id IN (${inList(comps)})`) : [],
    // The activity log has no link to the commit; an external commit has no request info and its
    // activity date is exactly the commit date.
    acts.length ? query(sess, 'SELECT Id, WorkItemId, ActivityDate FROM DevopsActivityLog ' +
      `WHERE Id IN (${inList(acts)}) AND ActivityType LIKE 'COMMIT%' AND DevopsRequestInfoId = null AND WorkItemId != null`) : [],
  ]);
  for (const r of listed) found.set(r.Id, r);
  if (logged.length) {
    const wis = [...new Set(logged.map((r) => r.WorkItemId))];
    const byCommit = new Map();
    for (const r of await query(sess, `${sel}WorkItemComponentList.WorkItemId IN (${inList(wis)})`)) {
      byCommit.set(r.WorkItemComponentList.WorkItemId + r.WorkItemComponentList.CommitDate, r);
    }
    for (const a of logged) {
      const r = byCommit.get(a.WorkItemId + a.ActivityDate);
      if (r) found.set(a.Id, r); else retry.push(a.Id);
    }
  }

  const parse = (raw) => {
    const m = /^(.*?)\s*<([^>]*)>\s*$/.exec(raw);
    const mail = (m ? m[2] : '').trim().toLowerCase();
    return { gitName: (m ? m[1] : raw).trim(), mail };
  };
  const mails = [...new Set([...found.values()].map((r) => parse(r.ChangedBy).mail))]
    .filter((m) => m && !userNames.has(sess.apiHost + '|' + m));
  if (mails.length) {
    try {
      const users = await query(sess, `SELECT Name, Email FROM User WHERE Email IN (${mails.map(soqlStr).join(',')}) ORDER BY IsActive`);
      mails.forEach((m) => userNames.set(sess.apiHost + '|' + m, ''));
      for (const u of users) userNames.set(sess.apiHost + '|' + u.Email.toLowerCase(), u.Name); // active users last, so they win
    } catch (e) { console.debug('[Salesforce Lifecycle Center Plus] User:', e.message); } // the Git name is shown instead
  }

  const authors = {};
  for (const [id, r] of found) {
    const p = parse(r.ChangedBy);
    authors[id] = {
      name: userNames.get(sess.apiHost + '|' + p.mail) || p.gitName || p.mail,
      raw: r.ChangedBy,
      sha: r.WorkItemComponentList.CommitReference || '',
    };
  }
  return { authors, retry };
}

// ===================== Lifecycle Center (standard objects) =====================

async function pollNext(sess, pipelineId) {
  const warnings = [];
  const running = `Status IN (${inList(IN_FLIGHT)}) AND CreatedDate = LAST_N_DAYS:2` +
    (pipelineId ? ` AND PipelineStage.DevopsPipelineId = '${pipelineId}'` : '');
  // both at the same moment, so they are one API call
  const depsAsked = query(sess,
    "SELECT Id, DevopsPipelnStgPromId, Status, DeployStatus, DeploymentIdentifier, IsCheckDeploy, CheckDeployIdentifier, " +
    "CheckDeployStatus, SelectedWorkItemIds, TargetDeployOrg.Name, TargetDeployOrg.OrgUrl, " +
    "TargetDeployOrg.OrgIdentifier, DeployRequestInfo.Message FROM DevopsEnvDeployment " +
    `WHERE DevopsPipelnStgPromId IN (SELECT Id FROM DevopsPipelnStgProm WHERE ${running}) ORDER BY CreatedDate`);
  depsAsked.catch(() => {}); // handled below
  const proms = await query(sess,
    "SELECT Id, CreatedDate, CreatedBy.Name, PipelineStageId, PipelineStage.Name, PipelineStage.DevopsPipelineId, RequestInfo.Message " +
    "FROM DevopsPipelnStgProm " +
    `WHERE ${running} ORDER BY CreatedDate DESC LIMIT 10`);

  forget(resolved, sess, new Set(proms.map((p) => p.Id)), pipelineId);
  if (!proms.length) return { ops: [], warnings };
  const ids = proms.map((p) => p.Id);

  // Environment deployments of these promotions (status + deployment id + target org)
  let deps = [];
  try {
    deps = (await depsAsked).filter((d) => ids.includes(d.DevopsPipelnStgPromId));
  } catch (e) { warnings.push('DevopsEnvDeployment: ' + e.message); }

  // Work items of these promotions (cached once known)
  const need = ids.filter((i) => !resolved.has(i));
  if (need.length) {
    const found = new Map(need.map((i) => [i, new Map()]));
    const add = (pid, wi) => { if (wi && wi.Id && found.has(pid)) found.get(pid).set(wi.Id, { id: wi.Id, name: wi.Name, subject: wi.Subject || '' }); };
    try {
      const rows = await query(sess,
        "SELECT DevopsPipelnStgPromId, WorkItem.Id, WorkItem.Name, WorkItem.Subject " +
        `FROM DevopsPipelnStgPromWkItem WHERE DevopsPipelnStgPromId IN (${inList(need)})`);
      for (const r of rows) add(r.DevopsPipelnStgPromId, r.WorkItem);
    } catch (e) { warnings.push('DevopsPipelnStgPromWkItem: ' + e.message); }
    // fallback: work item ids listed on the environment deployment
    for (const pid of need) {
      if (found.get(pid).size) continue;
      const wiIds = [...new Set(deps.filter((d) => d.DevopsPipelnStgPromId === pid)
        .flatMap((d) => (d.SelectedWorkItemIds || '').match(/\b[a-zA-Z0-9]{15,18}\b/g) || []))].slice(0, 100);
      if (!wiIds.length) continue;
      try {
        const rows = await query(sess, `SELECT Id, Name, Subject FROM WorkItem WHERE Id IN (${inList(wiIds)})`);
        for (const r of rows) add(pid, r);
      } catch (e) { warnings.push('WorkItem: ' + e.message); }
    }
    for (const [pid, m] of found) {
      if (!m.size) continue;
      const stage = proms.find((p) => p.Id === pid).PipelineStage;
      resolved.set(pid, {
        items: [...m.values()].sort((a, b) => a.name.localeCompare(b.name)),
        org: sess.apiHost, pipelineId: (stage && stage.DevopsPipelineId) || '',
      });
    }
  }

  // Live progress from the target org (needs a session for that org in this browser)
  const deployInfo = await Promise.all(deps.map((d) => deployProgress(d, warnings)));

  return {
    warnings,
    ops: proms.map((p) => ({
      id: p.Id,
      operation: 'PROMOTE',
      message: (p.RequestInfo && p.RequestInfo.Message) || '',
      startedAt: p.CreatedDate,
      startedBy: (p.CreatedBy && p.CreatedBy.Name) || '',
      items: (resolved.get(p.Id) || { items: [] }).items,
      stage: (p.PipelineStage && p.PipelineStage.Name) || '',
      stageKind: 'target',
      stageId: p.PipelineStageId || '',
      pipelineId: (p.PipelineStage && p.PipelineStage.DevopsPipelineId) || '',
      deploys: deployInfo.filter((d) => d.promId === p.Id),
    })),
  };
}

async function sessionForOrg(orgId, orgUrl) {
  const all = await chrome.cookies.getAll({ name: 'sid', domain: 'salesforce.com', secure: true });
  let c = null;
  if (orgId) c = all.find((x) => x.value.startsWith(orgId.slice(0, 15) + '!') && /\.my\.salesforce\.com$/.test(x.domain));
  if (!c && orgUrl) {
    try {
      const h = new URL(orgUrl).host.replace(/\.lightning\.force\.com$/, '.my.salesforce.com');
      c = all.find((x) => x.domain.replace(/^\./, '') === h);
    } catch (_) {}
  }
  return c ? { apiHost: c.domain.replace(/^\./, ''), sid: c.value } : null;
}

const DR_FIELDS = 'Id, Status, CheckOnly, NumberComponentsDeployed, NumberComponentsTotal, NumberComponentErrors, ' +
  'NumberTestsCompleted, NumberTestsTotal, NumberTestErrors, StateDetail';

async function deployProgress(d, warnings) {
  const org = d.TargetDeployOrg || {};
  const checkRunning = d.IsCheckDeploy && !d.DeploymentIdentifier;
  const out = {
    promId: d.DevopsPipelnStgPromId,
    org: org.Name || '',
    orgUrl: org.OrgUrl || '',
    status: d.DeployStatus || d.CheckDeployStatus || d.Status || '',
    checkOnly: !!checkRunning,
    message: (d.DeployRequestInfo && d.DeployRequestInfo.Message) || '',
    progress: null,
    needLogin: false,
  };
  try {
    const sess = await sessionForOrg(org.OrgIdentifier, org.OrgUrl);
    if (!sess) { out.needLogin = true; return out; }
    const depId = d.DeploymentIdentifier || d.CheckDeployIdentifier;
    let rows = [];
    if (depId && /^0Af[a-zA-Z0-9]{12,15}$/.test(depId)) {
      rows = await query(sess, `SELECT ${DR_FIELDS} FROM DeployRequest WHERE Id = '${depId}'`, true);
    }
    if (!rows.length) { // id not (yet) known: whatever is deploying in that org right now
      rows = await query(sess,
        `SELECT ${DR_FIELDS} FROM DeployRequest WHERE Status IN ('Pending','InProgress','Canceling') ORDER BY CreatedDate DESC LIMIT 1`, true);
      if (rows.length) out.guess = true;
    }
    const r = rows[0];
    if (r) {
      out.progress = {
        status: r.Status || '', checkOnly: !!r.CheckOnly, detail: r.StateDetail || '',
        compDone: r.NumberComponentsDeployed || 0, compTotal: r.NumberComponentsTotal || 0, compErr: r.NumberComponentErrors || 0,
        testDone: r.NumberTestsCompleted || 0, testTotal: r.NumberTestsTotal || 0, testErr: r.NumberTestErrors || 0,
      };
    }
  } catch (e) {
    if (/ 401:|INVALID_SESSION/.test(e.message)) out.needLogin = true;
    else warnings.push(`Deploy progress (${out.org}): ` + e.message);
  }
  return out;
}

// ===================== Managed package DevOps Center (sf_devops__ objects) =====================
async function pollLegacy(sess) {
  const warnings = [];
  const ops = await query(sess,
    "SELECT Id, Name, sf_devops__Operation__c, sf_devops__Message__c, sf_devops__Dependent_Records__c, " +
    "CreatedDate, CreatedBy.Name FROM sf_devops__Async_Operation_Result__c " +
    "WHERE sf_devops__Status__c = 'In Progress' AND CreatedDate = LAST_N_DAYS:2 " +
    "ORDER BY CreatedDate DESC LIMIT 20");

  // forget finished operations
  const live = new Set(ops.map((o) => o.Id));
  forget(resolved, sess, live);
  forget(attempts, sess, live);

  const todo = ops.filter((o) => {
    if (resolved.has(o.Id)) return false;
    const n = ((attempts.get(o.Id) || {}).n || 0) + 1;
    attempts.set(o.Id, { n, org: sess.apiHost });
    return n <= 6 || n % 10 === 0; // keep API usage low for operations without work items
  });
  if (todo.length) await resolveOps(sess, todo, warnings);

  return {
    warnings,
    ops: ops.map((o) => {
      const r = resolved.get(o.Id) || { items: [] };
      return {
        id: o.Id,
        operation: o.sf_devops__Operation__c || '',
        message: o.sf_devops__Message__c || '',
        startedAt: o.CreatedDate,
        startedBy: (o.CreatedBy && o.CreatedBy.Name) || '',
        items: r.items,
        stage: r.stage || '',
        stageKind: r.stageKind || '',
      };
    }),
  };
}

async function resolveOps(sess, ops, warnings) {
  const ids = ops.map((o) => o.Id);
  const found = new Map(ids.map((i) => [i, { items: new Map(), stage: '', stageKind: '' }]));
  const add = (opId, wi) => {
    if (wi && wi.Id && found.has(opId)) {
      found.get(opId).items.set(wi.Id, { id: wi.Id, name: wi.Name, subject: wi.sf_devops__Subject__c || '' });
    }
  };

  // 1) Unbundled promotions: Work Item Promote -> work item + target stage
  try {
    const rows = await query(sess,
      "SELECT sf_devops__Status__c, sf_devops__Work_Item__r.Id, sf_devops__Work_Item__r.Name, " +
      "sf_devops__Work_Item__r.sf_devops__Subject__c, sf_devops__Pipeline_Stage__r.Name " +
      `FROM sf_devops__Work_Item_Promote__c WHERE sf_devops__Status__c IN (${inList(ids)})`);
    for (const r of rows) {
      add(r.sf_devops__Status__c, r.sf_devops__Work_Item__r);
      const st = r.sf_devops__Pipeline_Stage__r && r.sf_devops__Pipeline_Stage__r.Name;
      const f = found.get(r.sf_devops__Status__c);
      if (f && st && !isAutoNumber(st)) { f.stage = st; f.stageKind = 'target'; }
    }
  } catch (e) { warnings.push('Work Item Promote: ' + e.message); }

  // 2) Any work item that is part of the operation (also covers commits, etc.)
  try {
    const rows = await query(sess,
      "SELECT Id, Name, sf_devops__Subject__c, sf_devops__Operation_Status__c " +
      `FROM sf_devops__Work_Item__c WHERE sf_devops__Operation_Status__c IN (${inList(ids)})`);
    for (const r of rows) add(r.sf_devops__Operation_Status__c, r);
  } catch (e) { warnings.push('Work Item: ' + e.message); }

  // 3) Fallback (e.g. bundled promotions): ids mentioned in Dependent Records
  for (const o of ops) {
    const f = found.get(o.Id);
    if (f.items.size) continue;
    const dep = [...new Set((o.sf_devops__Dependent_Records__c || '').match(/\b[a-zA-Z0-9]{18}\b/g) || [])]
      .filter((i) => /^[a-zA-Z0-9]{3}[0-9A-Za-z]{15}$/.test(i) && /\d/.test(i)).slice(0, 80);
    if (!dep.length) continue;
    try {
      const rows = await query(sess,
        "SELECT Id, Name, sf_devops__Subject__c FROM sf_devops__Work_Item__c " +
        `WHERE Id IN (${inList(dep)}) OR sf_devops__Change_Bundle__c IN (${inList(dep)}) ORDER BY Name LIMIT 200`);
      for (const r of rows) add(o.Id, r);
    } catch (e) { warnings.push('Dependent records: ' + e.message); }
  }

  // 4) Stage name where still unknown
  const noStage = ids.filter((i) => !found.get(i).stage);
  if (noStage.length) {
    try {
      const rows = await query(sess,
        `SELECT Name, sf_devops__Status__c FROM sf_devops__Pipeline_Stage__c WHERE sf_devops__Status__c IN (${inList(noStage)})`);
      for (const r of rows) {
        const f = found.get(r.sf_devops__Status__c);
        if (f && r.Name && !isAutoNumber(r.Name)) { f.stage = r.Name; f.stageKind = 'stage'; }
      }
    } catch (e) { warnings.push('Pipeline Stage: ' + e.message); }
  }

  for (const [opId, f] of found) {
    if (f.items.size) {
      const items = [...f.items.values()].sort((a, b) => a.name.localeCompare(b.name));
      resolved.set(opId, { items, stage: f.stage, stageKind: f.stageKind, org: sess.apiHost });
    }
  }
}
