// Salesforce Lifecycle Center Plus — content script.
// Runs on every Salesforce page and adds to Lifecycle Center what the README lists: the work items of a running
// promotion, Stalled badges, promotions per date, work items in review, Prepare, pull request links, title editing
// and Git authors. Everything it puts on the page carries a data-uxplus attribute. The data comes from background.js.
(() => {
  const INLINE = true;          // set to false to disable the in-pipeline list
  const POLL_ACTIVE = 10000;    // ms while something is running
  // While nothing is running, the pipeline page itself tells when something starts (see pageSignal). These are a safety net.
  const POLL_PIPELINE = 15 * 60000;
  const POLL_OTHER = 2 * 60000;    // DevOps Center pages without the pipeline do not show deployments
  const OP_LABEL = {
    AD_HOC_PROMOTE: 'Promotion', PROMOTE: 'Promotion', VERSIONED_PROMOTE: 'Bundle promotion',
    METADATA_COMMIT: 'Commit', COMBINE: 'Combine',
  };

  const BADGE = 'display:inline-block;border-radius:4px;padding:0 6px;font-size:12px;line-height:1.5;font-weight:700;white-space:nowrap;';

  let settings = LCP.merge();
  let data = { ops: [] };
  let lastError = '';
  let collapsed = false;
  let stopped = false;
  let host, root;

  // Lifecycle Center, or the DevOps Center of the managed package. The host name does not count: an org can be called "devops".
  const onDevOpsCenter = () => !!document.querySelector('c-pipeline-stage, runtime_alm_devops-pipeline-body') ||
    /devops|lifecycle/i.test(location.pathname + location.hash) || /devops center|lifecycle center/i.test(document.title);
  const el = (tag, style, text) => {
    const e = document.createElement(tag);
    if (style) e.style.cssText = style;
    if (text != null) e.textContent = text;
    return e;
  };
  const elapsed = (iso) => {
    const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    const m = Math.floor(s / 60);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}:${String(s % 60).padStart(2, '0')}`;
  };
  const opLabel = (o) => OP_LABEL[o.operation] || (o.operation ? o.operation.replace(/_/g, ' ').toLowerCase() : 'Operation');
  const wiUrl = (id) => `${location.origin}/${id}`;
  // The pipeline on the page ('' on other pages): only its promotions are asked for.
  const pipelineId = () => (/\/DevopsPipeline\/(1PJ[a-zA-Z0-9]{12,15})(\/|$)/.exec(location.pathname) || [])[1] || '';

  // After a failure: wait a minute, then twice as long each time, up to fifteen minutes. Something that keeps failing
  // (no access, no such object in this org) then costs a few calls an hour instead of one every minute.
  const retryIn = (fails) => Math.min(60000 * 2 ** Math.min(fails, 4), 15 * 60000);
  const failed = (o) => { o.waitUntil = Date.now() + retryIn(o.fails || 0); o.fails = (o.fails || 0) + 1; };
  const worked = (o) => { o.fails = 0; o.waitUntil = 0; };

  // ---------- panel ----------
  function ensurePanel() {
    if (host && host.isConnected) return;
    host = el('div', 'position:fixed;right:16px;bottom:16px;z-index:2147483000;');
    host.setAttribute('data-uxplus', 'panel');
    root = host.attachShadow({ mode: 'open' });
    document.documentElement.appendChild(host);
  }
  // What was put in the pipeline for a running operation is remembered, so there is no need to search the page for it.
  const inlineBlocks = new Set();   // our blocks below the message of a stage
  const highlighted = new Set();    // cards of Salesforce that got a blue edge
  const unmark = (card) => { card.style.boxShadow = ''; card.removeAttribute('data-uxplus-hl'); highlighted.delete(card); };

  function removeUi() {
    if (host) host.remove();
    highlighted.forEach(unmark);
    inlineBlocks.forEach((n) => n.remove());
    inlineBlocks.clear();
    if (stopped) clearExtras();
  }

  let placed = 0; // operations shown inside the pipeline itself
  let panelSig = '';
  function renderPanel() {
    if (!lastError && placed >= data.ops.length) { if (host) host.remove(); return; } // everything is shown in the pipeline
    // Only built again when something changed, so its text can be selected and its links clicked. tickClock keeps the time going.
    const s = JSON.stringify([lastError, collapsed, data.ops, data.ops.map(opStalled)]);
    if (host && host.isConnected && s === panelSig) return;
    panelSig = s;
    ensurePanel();
    root.textContent = '';
    const box = el('div',
      'font:13px/1.4 "Salesforce Sans",Arial,sans-serif;color:#181818;background:#fff;border:1px solid #c9c9c9;' +
      'border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.18);max-width:420px;min-width:220px;overflow:hidden;');
    const head = el('div',
      `display:flex;align-items:center;gap:8px;padding:8px 12px;cursor:pointer;user-select:none;` +
      `background:${lastError ? '#fef1ee' : '#d8e6fe'};font-weight:700;`);
    head.append(el('span', `width:9px;height:9px;border-radius:50%;flex:none;background:${lastError ? '#ba0517' : '#0176d3'}`));
    head.append(el('span', 'flex:1', lastError ? 'Lifecycle Center Plus · cannot read deployments'
      : `Deploying now (${data.ops.reduce((n, o) => n + o.items.length, 0)} work items)`));
    head.append(el('span', 'color:#5c5c5c;font-weight:400', collapsed ? '▸' : '▾'));
    head.title = 'Salesforce Lifecycle Center Plus — click to collapse/expand';
    head.onclick = () => { collapsed = !collapsed; renderPanel(); };
    box.append(head);

    if (!collapsed) {
      if (lastError) box.append(el('div', 'padding:8px 12px;color:#5c5c5c;white-space:pre-wrap;word-break:break-word', lastError));
      for (const o of data.ops) box.append(opBlock(o, false));
    }
    root.append(box);
  }

  const opStalled = (o) => settings.showStalled && settings.deployMinutes > 0 && Date.now() - new Date(o.startedAt) > settings.deployMinutes * 60000;

  function opBlock(o, compact) {
    const b = el('div', compact
      ? 'font-size:12px;line-height:1.4;color:#181818;background:#fff;border-radius:4px;box-shadow:0 0 2px rgba(0,0,0,.18),0 2px 4px rgba(0,0,0,.12),inset 4px 0 0 #0176d3;padding:8px 12px;margin:0 0 12px;text-align:left;'
      : 'padding:8px 12px;border-top:1px solid #e5e5e5;');
    const stage = o.stage ? (o.stageKind === 'target' ? ` → ${o.stage}` : ` · ${o.stage}`) : '';
    const title = el('div', 'font-weight:700', compact ? 'Deploying now' : `${opLabel(o)}${stage}`);
    if (opStalled(o)) {
      const s = el('span', BADGE + 'margin-left:8px;background:#fddde3;color:#8e030f', 'Stalled');
      s.title = `Running longer than ${settings.deployMinutes} minutes`;
      title.append(s);
    }
    b.append(title);
    const meta = el('div', 'color:#5c5c5c;font-size:12px;margin-bottom:4px');
    const time = el('span', '', elapsed(o.startedAt));
    time.setAttribute('data-uxplus-since', o.startedAt);
    meta.append(time, document.createTextNode(`${o.startedBy ? ' · ' + o.startedBy : ''}${!compact && o.message ? ' · ' + o.message : ''}`));
    b.append(meta);
    for (const d of o.deploys || []) b.append(deployBlock(d));
    if (!o.items.length) {
      b.append(el('div', 'color:#5c5c5c;font-style:italic', 'Work items not (yet) known'));
    }
    for (const it of o.items) {
      const row = el('div', 'display:flex;gap:6px;align-items:baseline;padding:1px 0;');
      const a = el('a', 'color:#0176d3;text-decoration:none;font-weight:700;white-space:nowrap', it.name);
      a.href = wiUrl(it.id); a.target = '_blank'; a.rel = 'noopener';
      const subj = el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0', it.subject);
      subj.title = it.subject;
      row.append(a, subj);
      b.append(row);
    }
    return b;
  }

  function bar(label, done, total, err) {
    const w = el('div', 'margin:3px 0');
    const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const top = el('div', 'display:flex;justify-content:space-between;font-size:12px');
    top.append(el('span', '', label), el('span', err ? 'color:#ba0517;font-weight:700' : 'color:#5c5c5c',
      `${done}/${total}${err ? ` · ${err} failed` : ''}`));
    const track = el('div', 'height:6px;border-radius:3px;background:#e5e5e5;overflow:hidden');
    track.append(el('div', `height:100%;width:${pct}%;background:${err ? '#ba0517' : '#0176d3'}`));
    w.append(top, track);
    return w;
  }

  function deployBlock(d) {
    const w = el('div', 'margin:4px 0 6px;padding:6px 8px;background:#f3f3f3;border-radius:6px');
    const p = d.progress;
    const kind = (p ? p.checkOnly : d.checkOnly) ? 'Validation' : 'Deployment';
    const status = (p && p.status) || d.status;
    w.append(el('div', 'font-size:12px;font-weight:700',
      `${kind}${d.org ? ' in ' + d.org : ''}${status ? ' · ' + status : ''}${d.guess ? ' (active deployment in org)' : ''}`));
    if (p) {
      if (p.compTotal) w.append(bar('Components', p.compDone, p.compTotal, p.compErr));
      if (p.testTotal) w.append(bar('Apex tests', p.testDone, p.testTotal, p.testErr));
      if (p.detail) w.append(el('div', 'font-size:12px;color:#5c5c5c;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', p.detail));
      if (!p.compTotal && !p.testTotal && !p.detail) w.append(el('div', 'font-size:12px;color:#5c5c5c', 'Waiting for the deployment to start…'));
    } else if (d.needLogin) {
      const line = el('div', 'font-size:12px;color:#5c5c5c', 'For component/test progress, ');
      if (/^https:\/\//.test(d.orgUrl)) {
        const a = el('a', 'color:#0176d3', `log in to ${d.org || 'the target org'}`);
        a.href = d.orgUrl; a.target = '_blank'; a.rel = 'noopener';
        line.append(a);
      } else line.append(document.createTextNode(`log in to ${d.org || 'the target org'}`));
      line.append(document.createTextNode(' in this browser.'));
      w.append(line);
    } else if (d.message) {
      w.append(el('div', 'font-size:12px;color:#5c5c5c', d.message));
    }
    return w;
  }

  // ---------- inline (best effort) ----------
  function deepAll(node, selector, out = []) {
    if (node.querySelectorAll) {
      node.querySelectorAll(selector).forEach((n) => out.push(n));
      node.querySelectorAll('*').forEach((n) => { if (n.shadowRoot) deepAll(n.shadowRoot, selector, out); });
    }
    return out;
  }
  const parentOf = (n) => n.parentElement || (n.getRootNode && n.getRootNode().host) || null;

  function findPills() {
    const pills = new Set();
    for (const sp of deepAll(document, '.slds-spinner, lightning-spinner')) {
      if (sp.closest && sp.closest('[data-uxplus]')) continue;
      let n = sp;
      for (let i = 0; i < 5 && n; i++) {
        const t = (n.innerText || '').trim();
        if (t.length >= 3 && t.length <= 120 && !t.includes('\n\n')) { pills.add(n); break; }
        n = parentOf(n);
      }
    }
    return [...pills];
  }

  function stageAnchor(op) {
    if (!/^[a-zA-Z0-9]{15,18}$/.test(op.stageId || '')) return null;
    const stage = document.querySelector(`c-pipeline-stage[data-stage-id="${op.stageId}"]`);
    if (!stage) return null;
    const sp = stage.querySelector('.slds-spinner');
    const note = sp && sp.closest('.slds-scoped-notification');
    let anchor = (note && note.parentElement) || (sp && sp.parentElement);
    if (!anchor) { const t = stage.querySelector('.promote-text-container'); anchor = t && t.parentElement; }
    if (!anchor) { const body = stage.querySelector('.pipeline-body'); anchor = body && body.firstElementChild; }
    return anchor ? { stage, anchor } : null;
  }

  function highlightCards(pairs) {
    const want = new Set();
    for (const [stage, op] of pairs) {
      const ids = new Set(op.items.map((i) => i.id));
      stage.querySelectorAll('a.work-item-link[data-work-item-id]').forEach((a) => {
        const card = ids.has(a.getAttribute('data-work-item-id')) && a.closest('.pipeline-work-item-card');
        if (card) want.add(card);
      });
    }
    highlighted.forEach((c) => { if (!want.has(c)) unmark(c); });
    want.forEach((c) => { c.style.boxShadow = 'inset 4px 0 0 #0176d3'; c.setAttribute('data-uxplus-hl', '1'); highlighted.add(c); });
  }

  function renderInline() {
    placed = 0;
    if (!INLINE) return;
    const wanted = new Map(); // anchor element -> op
    const pairs = [];
    for (const o of data.ops) {
      const s = stageAnchor(o);
      if (s) { wanted.set(s.anchor, o); pairs.push([s.stage, o]); placed++; }
    }
    highlightCards(pairs);
    // The managed package tells no stage: there the block goes below the message with the spinner.
    const ops = data.ops.filter((o) => !o.stageId && o.items.length);
    const pills = ops.length ? findPills() : [];
    for (const p of pills) {
      const t = p.innerText.trim().toLowerCase();
      let op = ops.find((o) => o.message && t.includes(o.message.trim().toLowerCase()));
      if (!op && ops.length === 1 && /deploy|promot|merg|initiat|progress|validat/i.test(t)) op = ops[0];
      if (op && !wanted.has(p)) { wanted.set(p, op); placed++; }
    }
    // remove stale
    for (const n of [...inlineBlocks]) {
      const prev = n.isConnected && n.previousElementSibling;
      const op = prev && wanted.get(prev);
      if (!op || n.getAttribute('data-sig') !== sig(op)) { n.remove(); inlineBlocks.delete(n); } else wanted.delete(prev);
    }
    for (const [p, op] of wanted) {
      const n = opBlock(op, true);
      n.setAttribute('data-uxplus', 'inline');
      n.setAttribute('data-sig', sig(op));
      try { p.insertAdjacentElement('afterend', n); inlineBlocks.add(n); } catch (_) {}
    }
  }
  const sig = (o) => o.id + ':' + o.items.map((i) => i.id).join(',') + ':' + o.stage + ':' + opStalled(o) + ':' + JSON.stringify(o.deploys || []);

  // ---------- Git author of commits made outside the UI ----------
  // Rows of Activity History (DevopsActivityLog, 9Ka) and Change List (WorkItemComponent, 1Qk) carry the record id.
  const ROWS = 'tr[data-row-key-value^="9Ka"], tr[data-row-key-value^="1Qk"]';
  const NAME_CELL = 'td[data-col-key-value^="PerformedBy"], td[data-col-key-value^="lastModifiedBy"]';
  const authorOf = new Map();   // record id -> { name, raw, sha } | null (not an external commit)
  const authorTries = new Map(); // record id -> times asked while the sync could still be making its components
  let authorsBusy = false;
  const authorsWait = { waitUntil: 0 };
  let authorsError = '';
  let authorHost;

  function clearAuthor(cell) {
    cell.querySelectorAll('[data-uxplus="author"]').forEach((n) => n.remove());
    const orig = cell.querySelector('[data-uxplus-orig]');
    if (orig) { orig.style.display = ''; orig.removeAttribute('data-uxplus-orig'); }
  }

  function renderAuthors(rows) {
    const missed = [];
    for (const tr of rows) {
      const id = tr.getAttribute('data-row-key-value');
      const a = authorOf.get(id);
      const cell = tr.querySelector(NAME_CELL);
      if (!cell) { if (a) missed.push(a); continue; }
      const cur = cell.querySelector('[data-uxplus="author"]');
      if (cur && a && cur.getAttribute('data-id') === id) continue;
      clearAuthor(cell); // the table reuses its rows when sorting or refreshing
      if (!a) continue;
      const badge = el('div', 'line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis');
      badge.append(el('span', BADGE + 'background:#d8e6fe;color:#014486', `External commit: ${a.name}`));
      badge.setAttribute('data-uxplus', 'author');
      badge.setAttribute('data-id', id);
      badge.title = `Git author: ${a.raw}\nCommit: ${a.sha}`;
      // Salesforce shows the user whose session synced the commit, not who made it: hide that name
      const orig = cell.firstElementChild;
      if (orig) { orig.setAttribute('data-uxplus-orig', '1'); orig.style.display = 'none'; }
      cell.prepend(badge);
    }
    renderAuthorPanel(missed);
  }

  // Only when the names cannot be placed in the table, or cannot be read.
  function renderAuthorPanel(missed) {
    const commits = [...new Map(missed.map((a) => [a.sha, a])).values()];
    const key = authorsError + '|' + commits.map((a) => a.sha).join(',');
    if (key === '|') { if (authorHost) { authorHost.remove(); authorHost = null; } return; }
    if (authorHost && authorHost.getAttribute('data-key') === key) return;
    if (authorHost) authorHost.remove();
    authorHost = el('div', 'position:fixed;left:16px;bottom:48px;z-index:2147483000;');
    authorHost.setAttribute('data-uxplus', 'panel');
    authorHost.setAttribute('data-key', key);
    const box = el('div', 'font:13px/1.4 "Salesforce Sans",Arial,sans-serif;color:#181818;background:#fff;border:1px solid #c9c9c9;' +
      'border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.18);max-width:420px;padding:8px 12px');
    box.append(el('div', 'font-weight:700', authorsError ? 'Lifecycle Center Plus · cannot read Git authors' : 'External commits'));
    if (authorsError) box.append(el('div', 'color:#5c5c5c;word-break:break-word', authorsError));
    for (const a of commits) { const r = el('div', '', `${a.sha.slice(0, 8)} · ${a.name}`); r.title = a.raw; box.append(r); }
    authorHost.attachShadow({ mode: 'open' }).append(box);
    document.documentElement.appendChild(authorHost);
  }

  async function authorTick() {
    if (stopped || document.hidden) return;
    const rows = [...document.querySelectorAll(ROWS)];
    if (!rows.length) { authorsError = ''; renderAuthorPanel([]); return; }
    renderAuthors(rows);
    const todo = [...new Set(rows.map((r) => r.getAttribute('data-row-key-value')))].filter((i) => !authorOf.has(i)).slice(0, 200);
    if (!todo.length || authorsBusy || Date.now() < authorsWait.waitUntil) return;
    authorsBusy = true;
    try {
      const res = await ask({ type: 'uxplus-authors', ids: todo });
      authorsError = '';
      worked(authorsWait);
      for (const i of todo) {
        // the sync can still be creating the components: ask again for two minutes, then take it as an ordinary commit
        const tries = res.retry.includes(i) ? (authorTries.get(i) || 0) + 1 : 0;
        if (tries && tries < 8) authorTries.set(i, tries); else authorOf.set(i, res.authors[i] || null);
      }
      if (todo.some((i) => !authorOf.has(i))) authorsWait.waitUntil = Date.now() + 15000;
      renderAuthors([...document.querySelectorAll(ROWS)]);
    } catch (e) {
      if (stopped) return; // the extension was reloaded
      authorsError = String((e && e.message) || e);
      failed(authorsWait);
    } finally { authorsBusy = false; }
  }
  setInterval(authorTick, 1000);

  // ---------- stalled work items + older closed work items in lists ----------
  const LINKS = 'a.work-item-link';                          // pipeline cards; approved items only have their number
  const WI_ROWS = 'tr[data-row-key-value^="1fk"]';            // work item lists
  const HEADER = 'runtime_alm_devops-work-item-id-display';   // work item page
  const FRESH = 5 * 60000;
  const SLOW = 30 * 60000;        // for what is also refreshed as soon as the page itself changes
  // On the clock instead of counting from the last time, so different checks fall together and count as one API call.
  const due = (at, every) => Math.floor(Date.now() / every) !== Math.floor(at / every);
  const itemInfo = new Map();     // work item id or number -> { status, since, git, at, places }
  let itemsBusy = false;
  const itemsWait = { waitUntil: 0 };
  let showOlder = false;          // older closed items in lists, until the page is reloaded
  const shown = (n) => n.getClientRects().length > 0;

  // Time since the last status change, without weekends when that setting is on.
  function idleMs(since) {
    let t = new Date(since).getTime();
    const now = Date.now();
    if (!settings.skipWeekends) return now - t;
    let ms = 0;
    while (t < now) {
      const d = new Date(t);
      const end = Math.min(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(), now);
      if (d.getDay() % 6) ms += end - t;
      t = end;
    }
    return ms;
  }
  const duration = (ms) => { const h = Math.floor(ms / 36e5); return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`; };
  const firstDay = (days) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days + 1); };

  function stalledBadge(id, right) {
    const i = itemInfo.get(id);
    const limit = i && settings.limits[i.status];
    if (!limit) return null;
    const ms = idleMs(i.since);
    if (ms < limit * 36e5) return null;
    const red = ms >= 2 * limit * 36e5;
    const b = el('span', BADGE + `margin-left:${right ? 'auto' : '8px'};background:${red ? '#fddde3;color:#8e030f' : '#fedfb1;color:#5f3e02'}`, `Stalled · ${duration(ms)}`);
    b.setAttribute('data-uxplus', 'stalled');
    b.setAttribute('data-id', id);
    b.title = `In this status since ${new Date(i.since).toLocaleString()}\nLimit: ${limit} hours${settings.skipWeekends ? ', weekends not counted' : ''}`;
    return b;
  }

  function renderStalled(targets) {
    const old = new Set(document.querySelectorAll('[data-uxplus="stalled"]'));
    for (const { id, holder, place, right } of targets) {
      const b = stalledBadge(id, right);
      if (!b) continue;
      const cur = holder.querySelector('[data-uxplus="stalled"]');
      if (cur && cur.getAttribute('data-id') === id && cur.style.cssText === b.style.cssText && cur.textContent === b.textContent && cur.title === b.title) old.delete(cur);
      else place(b);
    }
    old.forEach((n) => n.remove());
  }

  function renderHidden(rows) {
    const from = firstDay(LCP.DAYS);
    const tables = new Map(); // datatable -> number of older closed items
    for (const tr of rows) {
      const i = itemInfo.get(tr.getAttribute('data-row-key-value'));
      // a real boolean: toggleAttribute(name, undefined) flips the attribute on every round
      const old = !!(settings.hideClosed && i && i.status === 'CLOSED' && new Date(i.since) < from);
      const table = tr.closest('lightning-datatable') || tr.closest('table');
      if (old) tables.set(table, (tables.get(table) || 0) + 1);
      const hide = old && !showOlder;
      if (hide !== tr.hasAttribute('data-uxplus-hidden')) tr.toggleAttribute('data-uxplus-hidden', hide); // see content.css
    }
    document.querySelectorAll('[data-uxplus="hidden-bar"]').forEach((n) => { if (!tables.has(n.nextElementSibling)) n.remove(); });
    for (const [table, n] of tables) {
      const text = `${n} closed work item${n === 1 ? '' : 's'} older than ${LCP.DAYS} days ${showOlder ? 'shown' : 'hidden'}`;
      let bar = table.previousElementSibling;
      if (bar && bar.getAttribute('data-uxplus') === 'hidden-bar') { if (bar.getAttribute('data-sig') === text) continue; bar.remove(); }
      bar = el('div', 'display:flex;gap:12px;align-items:center;padding:4px 16px;font-size:12px;background:#f3f3f3;color:#444;border-bottom:1px solid #e5e5e5', '');
      bar.setAttribute('data-uxplus', 'hidden-bar');
      bar.setAttribute('data-sig', text);
      bar.append(el('span', '', text), linkButton(showOlder ? 'Hide' : 'Show', () => { showOlder = !showOlder; extrasTick(); }));
      table.insertAdjacentElement('beforebegin', bar);
    }
    if (!showOlder) tables.forEach((_, table) => loadMore(table));
  }

  // Lists load more rows on scroll. With most rows hidden there is nothing to scroll, so ask for the next rows.
  const loadTries = new WeakMap();
  function loadMore(table) {
    const box = table.querySelector('.slds-scrollable_y');
    if (!box || !box.clientHeight || box.scrollHeight > box.clientHeight + 1) return;
    const rows = table.querySelectorAll(WI_ROWS).length;
    const t = loadTries.get(table);
    const tries = t && t.rows === rows ? t.tries + 1 : 0;
    loadTries.set(table, { rows, tries });
    if (tries < 5) box.dispatchEvent(new Event('scroll')); // stop when no new rows arrive
  }

  function linkButton(text, onClick) {
    const b = el('button', 'background:none;border:0;padding:0;font:inherit;color:#0176d3;cursor:pointer', text);
    b.type = 'button';
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); onClick(); };
    return b;
  }

  // ---------- closed work items per date, in the last stage of the pipeline ----------
  const closed = new Map();       // stage id -> { at, days, items, older, olderDays, newest, busy, waitUntil, fails }
  const folded = new Set();       // dates that are collapsed
  const dayKey = (d) => { const x = new Date(d); return `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`; };

  function dayLabel(d) {
    const date = new Date(d).toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' });
    if (dayKey(d) === dayKey(Date.now())) return `Today, ${date}`;
    if (dayKey(d) === dayKey(firstDay(2))) return `Yesterday, ${date}`;
    return `${new Date(d).toLocaleDateString('en', { weekday: 'short' })}, ${date}`;
  }

  function copyButton(items, day) {
    const b = linkButton('Copy list', async () => {
      let done = 'Copied';
      try { await navigator.clipboard.writeText(items.map((i) => `${i.name} - ${i.subject}`).join('\n')); } catch (_) { done = 'Not copied'; }
      b.textContent = done;
      setTimeout(() => { b.textContent = 'Copy list'; }, 1500);
    });
    b.style.cssText += ';font-size:12px';
    b.title = 'Copy the numbers and titles';
    b.setAttribute('aria-label', `Copy list ${day}`);
    return b;
  }

  function closedBlock(c) {
    const box = el('div', 'color:#181818;background:#fff;border-radius:4px;box-shadow:0 0 2px rgba(0,0,0,.18),0 2px 4px rgba(0,0,0,.12);padding:4px 12px 12px;margin:0 0 12px;text-align:left');
    const groups = new Map();
    for (const i of c.items) { const k = dayKey(i.at); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
    if (!groups.size) box.append(el('div', 'padding:8px 0 0;font-size:13px;color:#5c5c5c', `Nothing promoted in the last ${c.days} days`));
    for (const [k, items] of groups) {
      const open = !folded.has(k);
      const head = linkButton('', () => { if (open) folded.add(k); else folded.delete(k); extrasTick(); });
      head.style.cssText += ';display:flex;gap:8px;align-items:center;flex:1;color:#181818;font-size:13px;font-weight:700;padding:8px 0';
      head.append(el('span', 'width:10px;font-size:10px;color:#5c5c5c', open ? '▼' : '▶'), el('span', '', dayLabel(items[0].at)));
      head.setAttribute('aria-expanded', String(open));
      const line = el('div', 'display:flex;gap:8px;align-items:center;border-bottom:1px solid #e5e5e5');
      line.append(head, ...(settings.showCopy ? [copyButton(items, dayLabel(items[0].at))] : []), el('span', 'background:#f3f3f3;border-radius:10px;padding:0 8px;font-size:12px;font-weight:700;color:#444', String(items.length)));
      box.append(line);
      if (!open) continue;
      for (const i of items) {
        const row = el('div', 'padding:7px 0 0');
        row.setAttribute('data-uxplus-row', '');
        const top = el('div', 'display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:12px;line-height:1.5');
        const a = el('a', 'color:#0176d3;text-decoration:none;font-weight:600', i.name);
        a.href = wiUrl(i.id); a.target = '_blank'; a.rel = 'noopener';
        a.setAttribute('data-id', i.id);
        top.append(a, el('span', 'color:#5c5c5c', new Date(i.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
        const subj = el('div', 'font-size:13px;line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', i.subject);
        subj.title = i.subject;
        subj.setAttribute('data-uxplus-subject', '');
        row.append(top, subj);
        box.append(row);
      }
      box.lastElementChild.style.paddingBottom = '8px';
    }
    if (c.older) {
      const more = linkButton('Show older', () => { c.days += 7; c.at = 0; c.waitUntil = 0; extrasTick(); });
      more.style.cssText += ';display:block;font-size:13px;padding-top:8px';
      box.append(more);
    }
    box.setAttribute('data-uxplus', 'closed');
    return box;
  }

  function showNativePromotions() {
    document.querySelectorAll('[data-uxplus="closed"]').forEach((n) => n.remove());
    document.querySelectorAll('[data-uxplus-native]').forEach((n) => { n.style.display = ''; n.removeAttribute('data-uxplus-native'); });
  }

  function renderClosed() {
    if (settings.promotions === 'latest') { showNativePromotions(); return; }
    const stages = new Map(); // stage element -> its own "Latest Promotions" cards
    document.querySelectorAll('c-pipeline-work-item-card .promoted-date-container').forEach((n) => {
      const card = n.closest('c-pipeline-work-item-card');
      const stage = card.closest('c-pipeline-stage[data-stage-id]');
      if (stage) stages.set(stage, [...(stages.get(stage) || []), card]);
    });
    for (const [stage, cards] of stages) {
      const id = stage.getAttribute('data-stage-id');
      let c = closed.get(id);
      if (!c) { c = { at: 0, days: LCP.DAYS, items: null, older: false, busy: false, waitUntil: 0 }; closed.set(id, c); }
      if (c.items) {
        // Salesforce already shows a promotion that is not in the list yet
        if (c.newest !== cards[0].textContent && Date.now() - c.at > 15000) c.at = 0;
        const s = JSON.stringify([c.items, c.older, c.days, [...folded], dayKey(Date.now()), settings.showCopy]);
        const cur = stage.querySelector('[data-uxplus="closed"]');
        if (!cur || (cur.getAttribute('data-sig') !== s && !isEditing(cur))) {
          const box = closedBlock(c);
          box.setAttribute('data-sig', s);
          if (cur) cur.replaceWith(box); else cards[0].insertAdjacentElement('beforebegin', box);
        }
        cards.forEach((n) => { n.style.display = 'none'; n.setAttribute('data-uxplus-native', '1'); });
      }
      // after a promotion (at = 0) and on a new day
      if (!c.busy && dayKey(c.at) !== dayKey(Date.now()) && Date.now() >= c.waitUntil) loadClosed(id, c, cards[0].textContent);
    }
  }

  async function loadClosed(id, c, newest) {
    c.busy = true;
    c.newest = newest;
    try {
      const res = await ask({ type: 'uxplus-closed', stageId: id, since: firstDay(c.days).toISOString(), older: c.older && c.olderDays === c.days });
      c.items = res.items; c.older = res.older; c.olderDays = c.days; c.at = Date.now();
      worked(c);
    } catch (e) { failed(c); } // Salesforce's own cards stay visible
    finally { c.busy = false; }
  }

  // ---------- work items in review, below Approved Work Items ----------
  const review = new Map();       // stage id -> { at, items, approved, busy, waitUntil, fails }

  const ready = new Map();        // work item id -> { busy, done, error }: Ready to Promote was clicked here
  let reloadAt = 0;               // Salesforce's own column does not follow the click, so the page is refreshed

  function readyControls(i) {
    const s = ready.get(i.id) || {};
    const box = el('span');
    box.setAttribute('data-uxplus', 'ready');
    if (s.busy) {
      const text = el('span', 'color:#5c5c5c', 'Saving…');
      text.setAttribute('role', 'status');
      box.append(text);
    } else if (s.done) {
      const ok = el('span', BADGE + 'background:#cdefc4;color:#194e31', 'Ready to Promote');
      box.setAttribute('data-done', '');
      ok.title = 'The page refreshes to show it in Approved Work Items';
      box.append(ok);
    } else {
      const b = el('button', '', 'Ready to Promote');
      b.type = 'button';
      b.title = 'Set the status to Ready to Promote';
      b.setAttribute('aria-label', `Ready to Promote ${i.name}`);
      // only a real click by the user, not one from a script on the page
      b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); if (e.isTrusted) setReady(i.id); };
      box.append(b);
    }
    return box;
  }

  async function setReady(id) {
    if ((ready.get(id) || {}).busy) return;
    ready.set(id, { busy: true });
    renderReview();
    try { await ask({ type: 'uxplus-ready', id }); ready.set(id, { done: true }); reloadAt = Date.now() + 1000; }
    catch (e) { ready.set(id, { error: e.message || String(e) }); }
    extrasTick();
  }

  // Not while a title is being edited or another click is being saved, and only when the pipeline is on the screen.
  function reloadWhenReady() {
    if (!reloadAt || Date.now() < reloadAt || document.querySelector('[data-uxplus="editor"]') || [...ready.values()].some((s) => s.busy)) return;
    if (![...document.querySelectorAll('[data-uxplus="review"]')].some(shown)) return;
    reloadAt = 0;
    location.reload();
  }

  // Same look as the Approved Work Items column, including the colors and corners of the org's theme.
  function reviewBlock(column, items) {
    const c = getComputedStyle(column);
    const box = el('div', `margin-top:16px;overflow:hidden;text-align:left;color:#2e2e2e;background:${c.backgroundColor};border:${c.border};border-radius:${c.borderRadius}`);
    const head = el('div', `display:flex;justify-content:space-between;align-items:center;padding:12px;border-bottom:${c.border}`);
    head.append(el('h3', 'font-size:13px;font-weight:600;line-height:1.25', 'In Review Work Items'),
      el('span', 'background:#fff;border-radius:10px;padding:0 8px;font-size:12px;color:#444', String(items.length)));
    const body = el('div', 'padding:12px 12px 0');
    if (!items.length) body.append(el('div', 'padding-bottom:12px;font-size:13px;color:#5c5c5c', 'No work items in review'));
    for (const i of items) {
      const card = el('div', 'background:#fff;border-radius:8px;box-shadow:0 2px 2px rgba(0,0,0,.1);padding:12px;margin-bottom:12px');
      const top = el('div', 'display:flex;align-items:center;gap:8px;min-height:22px;margin-bottom:4px');
      const a = el('a', 'color:#0176d3;text-decoration:none;font-size:12px;font-weight:600;margin-right:auto', i.name);
      a.href = wiUrl(i.id); a.target = '_blank'; a.rel = 'noopener'; a.title = i.subject;
      a.setAttribute('data-id', i.id);
      top.append(a);
      if (i.photo) {
        const img = el('img', 'width:20px;height:20px;border-radius:50%;object-fit:cover');
        img.onerror = () => img.remove();
        img.src = i.photo; img.alt = i.user; img.title = i.user;
        top.append(img);
      }
      if (settings.showReady) a.insertAdjacentElement('afterend', readyControls(i));
      const subj = el('div', 'font-size:14px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', i.subject);
      subj.title = i.subject;
      subj.setAttribute('data-uxplus-subject', '');
      card.setAttribute('data-uxplus-row', '');
      card.append(top, subj);
      const { error } = ready.get(i.id) || {};
      if (settings.showReady && error) {
        const e = el('div', '', error);
        e.title = error;
        e.setAttribute('data-uxplus', 'ready-error');
        card.append(e);
      }
      body.append(card);
    }
    box.append(head, body);
    box.setAttribute('data-uxplus', 'review');
    return box;
  }

  function renderReview() {
    const old = new Set(document.querySelectorAll('[data-uxplus="review"]'));
    if (settings.showInReview) {
      // Approved Work Items is the only column without a stage; the first stage next to it tells which pipeline this is
      for (const col of document.querySelectorAll('c-pipeline-stage:not([data-stage-id])')) {
        const column = col.querySelector('.pipeline-container');
        const all = col.closest('.pipeline-stages-container');
        const stage = all && all.querySelector('c-pipeline-stage[data-stage-id]');
        if (!column || !stage) continue;
        const id = stage.getAttribute('data-stage-id');
        let r = review.get(id);
        if (!r) { r = { at: 0, items: null, approved: '', busy: false, waitUntil: 0 }; review.set(id, r); }
        // an item that was approved or sent back changes the list in Salesforce's own column
        const approved = [...column.querySelectorAll(LINKS)].map((n) => n.textContent).join();
        if (approved !== r.approved) { r.approved = approved; r.at = 0; }
        if (r.items) {
          const s = JSON.stringify([r.items, settings.showReady && r.items.map((i) => ready.get(i.id))]);
          const cur = column.parentElement.querySelector('[data-uxplus="review"]');
          if (cur && (cur.getAttribute('data-sig') === s || isEditing(cur))) old.delete(cur);
          else {
            const box = reviewBlock(column, r.items);
            box.setAttribute('data-sig', s);
            column.insertAdjacentElement('afterend', box);
          }
        }
        if (!r.busy && due(r.at, FRESH) && Date.now() >= r.waitUntil) loadReview(id, r);
      }
    }
    old.forEach((n) => n.remove());
  }

  async function loadReview(id, r) {
    r.busy = true;
    r.at = Date.now();
    try { r.items = (await ask({ type: 'uxplus-review', stageId: id })).items; worked(r); } catch (e) { r.at = 0; failed(r); }
    finally { r.busy = false; }
  }

  // ---------- prepare work items for promotion to the last stage ----------
  const prep = new Map();         // stage id -> { at, beforeLast, items, ids, lockedAt, busy, waitUntil, fails }
  const started = new Map();      // work item id -> { at, request, busy }: started here, not visible in Salesforce yet
  const refused = new Map();      // work item id -> message: the preparation could not be started

  function prepareItemState(id, i) {
    const s = started.get(id);
    if (s) {
      // until Salesforce shows the new request; the previous (failed) one can still be there
      if (s.busy || (i.request === s.request && !['preparing', 'ready'].includes(i.state) && Date.now() - s.at < 60000)) return { ...i, state: 'preparing', error: '' };
      started.delete(id);
    }
    if (['preparing', 'ready'].includes(i.state)) refused.delete(id); // started elsewhere in the meantime
    return refused.has(id) ? { ...i, state: 'failed', error: refused.get(id) } : i;
  }

  function prepareControls(stageId, id, i, locked) {
    const box = el('span');
    const button = (text, label, onClick) => {
      const b = el('button', '', text);
      b.type = 'button';
      b.setAttribute('aria-label', `${label} ${i.name}`);
      // only a real click by the user, not one from a script on the page
      b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); if (e.isTrusted) onClick(); };
      return b;
    };
    if (i.state === 'preparing') {
      const spin = el('span');
      spin.className = 'slds-spinner slds-spinner_x-small slds-spinner_brand';
      for (const c of ['a', 'b']) { const d = el('span'); d.className = `slds-spinner__dot-${c}`; spin.append(d); }
      const text = el('span', 'color:#5c5c5c', 'Preparing…');
      text.setAttribute('role', 'status');
      box.append(spin, text);
    } else if (i.state === 'ready') {
      const ok = el('span', BADGE + 'background:#cdefc4;color:#194e31', 'Ready');
      ok.title = 'Prepared for promotion';
      box.append(ok);
    } else {
      if (i.state === 'failed') box.append(el('span', BADGE + 'background:#fddde3;color:#8e030f', 'Failed'));
      const b = button(i.state === 'failed' ? 'Retry' : 'Prepare', i.state === 'failed' ? 'Retry preparing' : 'Prepare', () => startPrepare(stageId, id));
      b.disabled = locked;
      b.title = locked ? 'Another work item is being prepared' : 'Creates the branch and pull request for promotion to the next stage';
      box.append(b);
    }
    box.setAttribute('data-uxplus', 'prepare');
    return box;
  }

  function renderPrepare() {
    const old = new Set(document.querySelectorAll('[data-uxplus^="prepare"]'));
    if (settings.showPrepare) {
      for (const stage of document.querySelectorAll('c-pipeline-stage[data-stage-id]')) {
        const id = stage.getAttribute('data-stage-id');
        let p = prep.get(id);
        if (!p) { p = { at: 0, beforeLast: null, items: {}, ids: '', busy: false, waitUntil: 0 }; prep.set(id, p); }
        if (p.beforeLast === false) continue;
        const links = [...stage.querySelectorAll('a.work-item-link[data-work-item-id]')];
        const ids = links.map((a) => a.getAttribute('data-work-item-id')).join();
        if (ids !== p.ids) { p.ids = ids; p.at = 0; }
        const states = new Map(Object.entries(p.items).map(([k, i]) => [k, prepareItemState(k, i)]));
        const locked = [...states.values()].some((i) => i.state === 'preparing');
        for (const a of links) {
          const wi = a.getAttribute('data-work-item-id');
          const i = states.get(wi);
          if (!i) continue;
          const line = a.parentElement;
          const sig = JSON.stringify([wi, i.state, i.error, locked]);
          const cur = line.querySelector('[data-uxplus="prepare"]');
          const err = line.parentElement.querySelector('[data-uxplus="prepare-error"]');
          if (cur && cur.getAttribute('data-sig') === sig) { old.delete(cur); if (err) old.delete(err); continue; }
          const box = prepareControls(id, wi, i, locked);
          box.setAttribute('data-sig', sig);
          line.append(box);
          if (i.error) {
            const e = el('div', '', i.error);
            e.title = i.error;
            e.setAttribute('data-uxplus', 'prepare-error');
            line.parentElement.append(e);
          }
        }
        // follow a running preparation closely; one started by a colleague is not visible on the page
        p.lockedAt = locked ? p.lockedAt || Date.now() : 0;
        const wait = Date.now() - p.lockedAt < 30000 ? 3000 : 10000; // most take less than 20 seconds
        if (!p.busy && (locked ? Date.now() - p.at > wait : due(p.at, FRESH)) && Date.now() >= p.waitUntil) loadPrepare(id, p);
      }
    }
    old.forEach((n) => n.remove());
  }

  async function loadPrepare(id, p) {
    p.busy = true;
    p.at = Date.now();
    try {
      const res = await ask({ type: 'uxplus-prepstate', stageId: id });
      p.beforeLast = res.beforeLast; p.items = res.items;
      Object.entries(res.items).forEach(([k, i]) => { if (i.git) pulls.set(k, i.git); });
      worked(p);
    } catch (e) { failed(p); }
    finally { p.busy = false; }
  }

  async function startPrepare(stageId, id) {
    const p = prep.get(stageId);
    const s = { at: Date.now(), request: (p.items[id] || {}).request || '', busy: true };
    started.set(id, s);
    refused.delete(id);
    renderPrepare();
    try { await ask({ type: 'uxplus-prepare', stageId, workItemId: id }); }
    catch (e) { started.delete(id); refused.set(id, e.message || String(e)); }
    s.busy = false;
    s.at = Date.now();
    p.at = 0; p.waitUntil = 0;
    renderPrepare();
  }

  async function ask(msg) {
    try {
      const res = await chrome.runtime.sendMessage(msg); // the service worker takes the org from this tab
      if (!res || res.error) throw new Error((res && res.error) || 'No response from extension');
      return res;
    } catch (e) {
      if (/context invalidated/i.test(String(e))) { stopped = true; removeUi(); }
      else console.debug('[Salesforce Lifecycle Center Plus]', e);
      throw e;
    }
  }

  function clearExtras() {
    showNativePromotions();
    document.querySelectorAll('[data-uxplus="stalled"],[data-uxplus="hidden-bar"],[data-uxplus="review"],[data-uxplus^="git"],[data-uxplus^="prepare"],[data-uxplus^="edit"]').forEach((n) => n.remove());
    document.querySelectorAll('[data-uxplus-hidden]').forEach((n) => n.removeAttribute('data-uxplus-hidden'));
    document.querySelectorAll('[data-uxplus-agentforce]').forEach((n) => n.removeAttribute('data-uxplus-agentforce'));
    document.querySelectorAll('[data-uxplus-editing]').forEach((n) => n.removeAttribute('data-uxplus-editing'));
    document.querySelectorAll('[data-uxplus-orig]').forEach((n) => clearAuthor(n.parentElement));
    if (authorHost) { authorHost.remove(); authorHost = null; }
  }

  function icon(path, size) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', size); svg.setAttribute('height', size); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', path);
    p.setAttribute('fill', 'currentColor');
    svg.append(p);
    return svg;
  }
  const PENCIL = 'M11.5 1.2a1.2 1.2 0 0 1 1.7 0l1.6 1.6a1.2 1.2 0 0 1 0 1.7l-1.3 1.3-3.3-3.3zM9.2 3.5l3.3 3.3-7.6 7.6-3.9.8.7-4z';
  const GITHUB = 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z';

  // ---------- link to the pull request ----------
  const pulls = new Map();        // work item id or number -> { url, number, commit } or null

  const pullTitle = (g) => (g.number ? `Changed files of pull request ${g.number}` : g.commit ? 'Changed files of the merged pull request' : 'Pull requests of this work item');

  // Work item page: a column like the ones of Salesforce, copied from Branch so it follows the theme.
  function gitColumn(branch, g) {
    const like = (n) => { const c = n.cloneNode(false); c.removeAttribute('title'); return c; };
    const [label, value] = branch.children;
    const li = like(branch);
    li.setAttribute('data-uxplus', 'git-column');
    const title = like(label);
    title.textContent = title.title = 'Pull Request';
    const text = like(value);
    const a = like(value.querySelector('a'));
    a.href = g.url; a.target = '_blank'; a.rel = 'noopener';
    a.title = pullTitle(g);
    a.append(icon(GITHUB, 14), g.number ? `#${g.number}` : g.commit ? `Merged · ${g.commit.slice(0, 7)}` : 'View on GitHub');
    text.append(a);
    li.append(title, text);
    return li;
  }

  function renderGit(id) {
    const old = new Set(document.querySelectorAll('[data-uxplus^="git"]'));
    const put = (id, link) => {
      const g = pulls.get(id);
      if (!g) return;
      const cur = link.parentElement.querySelector('[data-uxplus="git"]');
      if (cur && cur.href === g.url) { old.delete(cur); return; }
      const a = el('a');
      a.append(icon(GITHUB, 13));
      a.href = g.url; a.target = '_blank'; a.rel = 'noopener';
      a.title = pullTitle(g);
      a.setAttribute('aria-label', a.title);
      a.setAttribute('data-uxplus', 'git');
      a.onclick = (e) => e.stopPropagation(); // the card has its own click action
      link.insertAdjacentElement('afterend', a);
    };
    if (settings.showGit) {
      for (const a of document.querySelectorAll(`c-pipeline-stage ${LINKS}, [data-uxplus="review"] a[data-id]`)) {
        const card = a.closest('c-pipeline-work-item-card');
        if (card && card.querySelector('.promoted-date-container')) continue; // promoted to the last stage
        put(a.getAttribute('data-id') || a.getAttribute('data-work-item-id') || a.textContent.trim(), a);
      }
      const g = id && pulls.get(id);
      const link = g && [...document.querySelectorAll('.slds-page-header__detail-block a[href*="/tree/"]')].find(shown);
      const branch = link && link.closest('.slds-page-header__detail-block');
      if (branch && branch.children.length === 2) {
        const cur = branch.parentElement.querySelector('[data-uxplus="git-column"]');
        if (cur && cur.querySelector('a').href === g.url) old.delete(cur);
        else branch.insertAdjacentElement('afterend', gitColumn(branch, g));
      }
    }
    old.forEach((n) => n.remove());
  }

  // ---------- edit titles in the pipeline ----------
  const isEditing = (n) => !!n.querySelector('[data-uxplus="editor"]');

  // The title is the block below the line with the number.
  function subjectOf(a) {
    for (let n = a.parentElement, i = 0; n && i < 3; n = n.parentElement, i++) {
      const s = n.nextElementSibling;
      if (s && s.matches('.slds-text-body_small, [data-uxplus-subject]')) return s;
    }
    return null;
  }

  function renderEdit() {
    const old = new Set(document.querySelectorAll('[data-uxplus="edit"]'));
    if (settings.editTitles) {
      for (const a of document.querySelectorAll(`c-pipeline-stage ${LINKS}, [data-uxplus="review"] a[data-id], [data-uxplus="closed"] a[data-id]`)) {
        const cur = a.parentElement.querySelector('[data-uxplus="edit"]');
        if (cur) { old.delete(cur); continue; }
        if (!subjectOf(a)) continue;
        const b = el('button');
        b.type = 'button';
        b.title = 'Edit title';
        b.setAttribute('aria-label', `Edit title ${a.textContent.trim()}`);
        b.setAttribute('data-uxplus', 'edit');
        b.append(icon(PENCIL, 12));
        // only a real click by the user, not one from a script on the page
        b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); if (e.isTrusted) openEditor(a, b); };
        (a.parentElement.querySelector('[data-uxplus="git"]') || a).insertAdjacentElement('afterend', b);
      }
    }
    old.forEach((n) => n.remove());
  }

  async function openEditor(a, pencil) {
    const subject = subjectOf(a);
    if (!subject || isEditing(subject.parentElement)) return;
    const id = a.getAttribute('data-work-item-id') || a.getAttribute('data-id') || a.textContent.trim();
    const box = el('div');
    box.setAttribute('data-uxplus', 'editor');
    const input = el('input');
    input.type = 'text'; input.maxLength = 255; input.disabled = true;
    input.value = subject.textContent.trim();
    input.setAttribute('aria-label', `Title ${a.textContent.trim()}`);
    const error = el('div');
    error.setAttribute('role', 'alert');
    box.append(input, error);
    let from = null;
    let open = true;
    const close = () => { // removing a focused field fires blur, which gets here again
      if (!open) return;
      open = false;
      subject.removeAttribute('data-uxplus-editing');
      box.remove();
    };
    const save = async () => {
      const to = input.value.trim();
      if (to === from) { close(); pencil.focus(); return; }
      input.disabled = true;
      error.textContent = '';
      try {
        const res = await ask({ type: 'uxplus-savetitle', id, from, to });
        showTitle(a, subject, res.title);
        close();
        pencil.focus();
      } catch (e) {
        error.textContent = e.message || String(e);
        input.disabled = false;
        input.focus();
      }
    };
    // Salesforce has its own keyboard shortcuts: keep the keys inside the field
    for (const t of ['keydown', 'keypress', 'keyup', 'click']) box.addEventListener(t, (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || !e.isTrusted) return;
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      if (e.key === 'Escape') { e.preventDefault(); close(); pencil.focus(); }
    });
    input.addEventListener('blur', () => { if (!input.disabled && input.value.trim() === from) close(); }); // typed text is never lost
    subject.setAttribute('data-uxplus-editing', '');
    subject.insertAdjacentElement('afterend', box);
    try {
      from = (await ask({ type: 'uxplus-title', id })).title; // the card can be out of date
      input.value = from;
      input.disabled = false;
      input.focus();
      input.setSelectionRange(0, 0); input.scrollLeft = 0; // show the start of a long title
    } catch (e) {
      close();
      showEditError(subject, e.message || String(e));
    }
  }

  function showEditError(subject, text) {
    const n = el('div', 'font-size:12px;color:#ba0517;white-space:normal', text);
    n.setAttribute('data-uxplus', 'edit-error');
    subject.insertAdjacentElement('afterend', n);
    setTimeout(() => n.remove(), 6000);
  }

  // Salesforce's own cards keep the old title until they are refreshed. Change the text node itself, it belongs to Salesforce.
  function showTitle(a, subject, title) {
    const before = subject.textContent.trim();
    const walk = document.createTreeWalker(subject, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) if (walk.currentNode.data.trim() === before) { walk.currentNode.data = title; break; }
    if (subject.title) subject.title = title;
    if (a.title) a.title = title;
    const id = a.getAttribute('data-id');
    if (id) for (const m of [closed, review]) m.forEach((v) => (v.items || []).forEach((i) => { if (i.id === id) i.subject = title; }));
  }

  // ---------- hide Agentforce ----------
  function renderAgentforce() {
    const hide = new Set();
    if (settings.hideAgentforce) {
      document.querySelectorAll('.slds-page-header__detail-block').forEach((n) => {
        const label = n.querySelector('.slds-text-title');
        if (label && /^agentforce vibes org$/i.test(label.textContent.trim())) hide.add(n);
      });
      document.querySelectorAll('lightning-button').forEach((n) => { if (/^resolve using agentforce$/i.test(n.textContent.trim())) hide.add(n); });
    }
    document.querySelectorAll('[data-uxplus-agentforce]').forEach((n) => { if (!hide.has(n)) n.removeAttribute('data-uxplus-agentforce'); });
    hide.forEach((n) => { if (!n.hasAttribute('data-uxplus-agentforce')) n.setAttribute('data-uxplus-agentforce', ''); });
  }

  // ---------- test option in Promotion Options ----------
  const preselected = new WeakSet(); // once each time the window opens, so another choice stays

  function preselectTests() {
    for (const def of document.querySelectorAll('input[type="radio"][name="testOption"][value="Default"]')) {
      if (preselected.has(def) || !shown(def)) continue;
      preselected.add(def);
      // the window belongs to the stage the work items come from; they go to the column next to it
      const from = def.closest('c-pipeline-stage');
      const all = from && from.closest('.pipeline-stages-container');
      if (!all) continue;
      const stages = [...all.querySelectorAll('c-pipeline-stage')];
      const want = stages.indexOf(from) === stages.length - 2 ? settings.testsLast : settings.testsOther;
      const r = [...def.closest('fieldset').querySelectorAll('input[name="testOption"]')].find((n) => n.value === want);
      if (r && r !== def && def.checked && !r.disabled) r.click();
    }
  }

  // What the extras work on: Salesforce's own pipeline, cards, list rows and work item header, and what was added to them.
  const ANYTHING = `c-pipeline-stage, ${LINKS}, ${WI_ROWS}, ${HEADER}, [data-uxplus]`;

  async function extrasTick() {
    if (stopped || document.hidden) return;
    reloadWhenReady();
    renderAgentforce();
    preselectTests(); // the Promotion Options window can open on any Lifecycle Center page
    if (!document.querySelector(ANYTHING)) return; // most Salesforce pages: nothing of Lifecycle Center on them
    renderClosed();
    renderReview();
    renderEdit();
    const rows = [...document.querySelectorAll(WI_ROWS)];
    const targets = [];
    const afterLink = (a) => (b) => (a.parentElement.querySelector('[data-uxplus="edit"]') || a.parentElement.querySelector('[data-uxplus="git"]') || a).insertAdjacentElement('afterend', b);
    for (const a of document.querySelectorAll(LINKS)) {
      const id = a.getAttribute('data-work-item-id') || a.textContent.trim();
      const stage = a.closest('c-pipeline-stage');
      if (id) targets.push({ id, at: stage && `stage ${stage.getAttribute('data-stage-id')}`, holder: a.parentElement, right: true, place: afterLink(a) });
    }
    for (const a of document.querySelectorAll('[data-uxplus="review"] a[data-id]')) {
      targets.push({ id: a.getAttribute('data-id'), at: 'review', holder: a.parentElement, right: true, place: afterLink(a) });
    }
    for (const tr of rows) {
      // Status when that column is wide enough for both, otherwise Subject, the widest column
      const status = tr.querySelector('td[data-col-key-value^="Status"]');
      const cell = (status && status.clientWidth >= 210 && status) || tr.querySelector('td[data-col-key-value^="Subject"]') || status || tr.querySelector('th');
      const text = status && status.firstElementChild && status.firstElementChild.textContent.trim();
      if (cell) targets.push({ id: tr.getAttribute('data-row-key-value'), list: true, at: text && `status ${text}`, holder: cell, place: (b) => cell.append(b) });
    }
    const page = /\/(1fk[a-zA-Z0-9]{12,15})(\/|$)/.exec(location.pathname);
    const head = page && [...document.querySelectorAll(HEADER)].find(shown);
    if (head) targets.push({ id: page[1], page: true, holder: head, place: (b) => (head.querySelector('span') || head).insertAdjacentElement(head.querySelector('span') ? 'afterend' : 'beforeend', b) });
    renderGit(head && page[1]);
    renderStalled(settings.showStalled ? targets : []);
    renderPrepare();
    renderHidden(rows);

    // lists also need the status to hide closed items
    const needed = targets.filter((t) => settings.showStalled || (t.list ? settings.hideClosed : settings.showGit && (t.at || t.page)));
    // an item in another column, or with another status in the list, has changed: no need to look often for the others
    const todo = [...new Set(needed.filter((t) => {
      const i = itemInfo.get(t.id);
      return !i || due(i.at, t.at ? SLOW : FRESH) || (t.at && !i.places.has(t.at));
    }).map((t) => t.id))].slice(0, 150);
    if (!todo.length || itemsBusy || Date.now() < itemsWait.waitUntil) return;
    itemsBusy = true;
    try {
      const res = await ask({ type: 'uxplus-workitems', ids: todo });
      worked(itemsWait);
      const at = Date.now();
      for (const i of todo) {
        const places = new Set([...((itemInfo.get(i) || {}).places || []), ...needed.filter((t) => t.id === i && t.at).map((t) => t.at)]);
        pulls.set(i, (res.items[i] || {}).git || null);
        itemInfo.set(i, { status: '', since: '', ...res.items[i], at, places });
      }
    } catch (e) { failed(itemsWait); }
    finally { itemsBusy = false; }
  }

  LCP.load().then((s) => { settings = s; }).catch(() => {}).finally(() => setInterval(extrasTick, 1000));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !changes.settings) return; // the service worker keeps notes of its own in storage
    LCP.load().then((s) => { settings = s; extrasTick(); }).catch(() => {});
  });

  // ---------- loop ----------
  function tickClock() {
    const upd = (r) => r.querySelectorAll('[data-uxplus-since]').forEach((n) => { n.textContent = elapsed(n.getAttribute('data-uxplus-since')); });
    if (root) upd(root);
    inlineBlocks.forEach(upd);
  }

  // Salesforce pushes the progress of every promotion in the pipeline to the open page, also those of colleagues, and
  // shows it as a message with a spinner in the stage. Looking at that costs no API calls. It does not show what was
  // already running when the page was opened, so there is always one check at the start.
  function pageSignal() {
    const stages = [...document.querySelectorAll('c-pipeline-stage')].filter(shown);
    if (!stages.length) return null;
    const own = (n) => n.closest('[data-uxplus]');
    let running = false;
    const text = stages.map((s) => { // a stage without a message gives '', so stages that are still loading do not count as a change
      const spin = [...s.querySelectorAll('.slds-spinner')].some((n) => !own(n));
      if (spin) running = true;
      const notes = [...s.querySelectorAll('.slds-scoped-notification')].filter((n) => !own(n)).map((n) => n.textContent.trim());
      return spin || notes.length ? `${s.getAttribute('data-stage-id') || ''}:${spin}:${notes.join('/')}` : '';
    }).filter(Boolean).join('|');
    return { text, running };
  }

  let signal = null;
  let signalAt = 0;       // last change on the page
  let polledAt = 0;
  let pollNow = true;
  let pollFails = 0;      // checks in a row that failed
  let hiddenAt = 0;
  let dataFor = pipelineId(); // what data is about: a pipeline, or '' for the whole org

  function pollDelay() {
    if (lastError) return retryIn(Math.max(0, pollFails - 1));
    if (data.ops.length) return POLL_ACTIVE;
    // the page shows something, but there is no promotion (yet): it can still be starting, or it is a back sync
    if (signal && signal.running) return Date.now() - signalAt < 60000 ? POLL_ACTIVE : 30000;
    return signal ? POLL_PIPELINE : POLL_OTHER;
  }

  async function poll() {
    polledAt = Date.now();
    pollNow = false;
    const pipeline = pipelineId();
    const res = await chrome.runtime.sendMessage({ type: 'uxplus-poll', pipelineId: pipeline });
    dataFor = pipeline;
    if (!res || res.error) {
      lastError = (res && res.error) || 'No response from extension';
      pollFails++;
      data = { ops: [] };
    } else {
      lastError = '';
      pollFails = 0;
      // only a finished promotion to the last stage changes the overview per date; cards that moved are noticed by themselves
      for (const o of data.ops) if (closed.has(o.stageId) && !res.ops.some((n) => n.id === o.id)) closed.get(o.stageId).at = 0;
      data = res;
      if (res.warnings && res.warnings.length) console.debug('[Salesforce Lifecycle Center Plus]', res.warnings);
    }
    renderInline();
    renderPanel();
  }

  async function loop() {
    if (stopped) return;
    let next = 1000;
    try {
      if (!onDevOpsCenter()) { removeUi(); signal = null; pollNow = true; next = 3000; }
      else if (!document.hidden) {
        const pipeline = pipelineId();
        if (pipeline && dataFor !== pipeline) {
          // From the whole org the part of this pipeline is kept, which costs no call. Another pipeline says nothing about this one.
          if (dataFor) { data = { ops: [] }; pollNow = true; } else data = { ...data, ops: data.ops.filter((o) => o.pipelineId === pipeline) };
          dataFor = pipeline;
          renderInline();
          renderPanel();
        }
        const now = pageSignal();
        if ((now && now.text) !== (signal && signal.text)) {
          // the pipeline that just appeared needs no second check, unless it already shows something
          if (signal ? now : now.running || Date.now() - polledAt > 10000) pollNow = true;
          signal = now;
          signalAt = Date.now();
        }
        const waited = Date.now() - polledAt;
        if (waited > 3000 && (pollNow || waited > pollDelay())) await poll();
      }
    } catch (e) {
      if (/context invalidated/i.test(String(e))) { stopped = true; removeUi(); return; } // extension reloaded
      lastError = String((e && e.message) || e);
      pollFails++;
      try { renderPanel(); } catch (_) {}
    }
    setTimeout(loop, next);
  }

  setInterval(() => {
    if (stopped || document.hidden || !onDevOpsCenter()) return;
    try { tickClock(); renderInline(); renderPanel(); } catch (_) {}
  }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (stopped) return;
    tickClock();
    if (Date.now() - hiddenAt < 60000) return;
    pollNow = true; // back after a while: what the page does not show can have changed
    prep.forEach((v) => { v.at = 0; });
    review.forEach((v) => { v.at = 0; });
    // and what failed gets a new chance right away
    [closed, review, prep].forEach((m) => m.forEach(worked));
    worked(itemsWait);
    worked(authorsWait);
  });
  loop();
})();
