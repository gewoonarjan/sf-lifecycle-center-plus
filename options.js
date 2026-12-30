// Popup and options page. Every change is saved right away; open Salesforce tabs follow immediately.
const $ = (id) => document.getElementById(id);
const form = $('form');
const limits = [...document.querySelectorAll('[data-limit]')];

let current = LCP.DEFAULTS;

// Without stalled notices their limits are of no use. Disabled fields do not block saving either.
function showLimits() {
  $('stalled').hidden = $('stalled').disabled = !$('showStalled').checked;
  $('showReady').disabled = !$('showInReview').checked; // the button is in that block
}

function show(s) {
  current = s;
  form.elements.promotions.value = s.promotions;
  $('showCopy').checked = s.showCopy;
  $('showInReview').checked = s.showInReview;
  $('showReady').checked = s.showReady;
  $('showPrepare').checked = s.showPrepare;
  $('showGit').checked = s.showGit;
  $('editTitles').checked = s.editTitles;
  $('hideClosed').checked = s.hideClosed;
  $('testsLast').value = s.testsLast;
  $('testsOther').value = s.testsOther;
  $('hideAgentforce').checked = s.hideAgentforce;
  $('skipWeekends').checked = s.skipWeekends;
  limits.forEach((i) => { i.value = s.limits[i.dataset.limit] || ''; });
  $('deployMinutes').value = s.deployMinutes || '';
  $('showStalled').checked = s.showStalled;
  showLimits();
}

let timer;
function status(text, error) {
  clearTimeout(timer);
  $('status').textContent = text;
  $('status').classList.toggle('error', !!error);
  if (!error) timer = setTimeout(() => { $('status').textContent = ''; }, 1500);
}

async function store(s) {
  try { await LCP.save(s); status('Saved'); } catch (e) { status('Not saved', true); console.error(e); }
}

form.addEventListener('submit', (e) => e.preventDefault());
form.addEventListener('input', () => {
  showLimits();
  if (!form.checkValidity()) { status('Use whole numbers from 1', true); return; }
  const number = (input, saved) => (input.validity.valid ? Number(input.value) : saved); // a hidden field can hold an invalid value
  current = {
    promotions: form.elements.promotions.value,
    showCopy: $('showCopy').checked,
    showInReview: $('showInReview').checked,
    showReady: $('showReady').checked,
    showPrepare: $('showPrepare').checked,
    showGit: $('showGit').checked,
    editTitles: $('editTitles').checked,
    hideClosed: $('hideClosed').checked,
    testsLast: $('testsLast').value,
    testsOther: $('testsOther').value,
    hideAgentforce: $('hideAgentforce').checked,
    limits: Object.fromEntries(limits.map((i) => [i.dataset.limit, number(i, current.limits[i.dataset.limit])])),
    skipWeekends: $('skipWeekends').checked,
    deployMinutes: number($('deployMinutes'), current.deployMinutes),
    showStalled: $('showStalled').checked,
  };
  store(current);
});
$('reset').addEventListener('click', () => { show(LCP.DEFAULTS); store(LCP.DEFAULTS); });
LCP.load().then(show);
