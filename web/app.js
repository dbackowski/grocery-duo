// Grocery Duo client. All data lives in localStorage and is synced with the
// server: local changes go to `pending`, /api/sync sends them and brings back
// everything newer than `rev`. Conflicts: the record with the newer updated_at wins.
'use strict';

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const KEY = 'grocery-duo';
const fresh = () => ({ rev: 0, records: {}, pending: {}, list: null, household: null });
let st = JSON.parse(localStorage.getItem(KEY) || 'null') || fresh();
let online = true;
const save = () => localStorage.setItem(KEY, JSON.stringify(st));

// put records a local change and schedules it for sync.
function put(kind, id, data, deleted = false) {
  st.records[id] = st.pending[id] = { id, kind, data, deleted, updated_at: Date.now() };
  save();
  render();
  sync();
}

const live = kind => Object.values(st.records)
  .filter(r => r.kind === kind && !r.deleted)
  .sort((a, b) => a.data.added - b.data.added);
const itemsOf = listId => live('item').filter(i => i.data.list_id === listId);

// --- sync -------------------------------------------------------------------

let syncing = false, again = false;
async function sync() {
  if (!st.household) return;
  if (syncing) { again = true; return; }
  syncing = true;
  try {
    const sent = Object.values(st.pending);
    const res = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ since: st.rev, changes: sent }),
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401) return logout();
    if (!res.ok) throw new Error(res.status);
    const out = await res.json();
    for (const r of sent) if (st.pending[r.id] === r) delete st.pending[r.id]; // unless edited meanwhile
    for (const r of out.changes) {
      const mine = st.records[r.id];
      if (!mine || r.updated_at >= mine.updated_at) st.records[r.id] = r;
    }
    st.rev = out.rev;
    online = true;
    save();
  } catch {
    online = false;
  } finally {
    syncing = false;
    render();
    if (again) { again = false; sync(); }
  }
}

let events;
function connect() {
  events?.close();
  events = new EventSource('/api/events');
  events.onopen = sync;     // (re)connected: catch up on anything missed
  events.onmessage = sync;  // the other phone changed something
}

function logout() {
  events?.close();
  localStorage.removeItem(KEY);
  st = fresh();
  render();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !st.household) return;
  if (!events || events.readyState === EventSource.CLOSED) connect();
  sync();
});
addEventListener('online', sync);

// --- welcome ----------------------------------------------------------------

const errors = { 403: 'Zły kod zaproszenia.', 429: 'Za dużo prób, odczekaj minutę.' };

async function enter(path, body, err403) {
  $('#welcome-error').textContent = '';
  try {
    const res = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error((res.status === 403 && err403) || errors[res.status] || await res.text());
    st = fresh();
    st.household = await res.json();
    save();
    connect();
    await sync();
    return true;
  } catch (e) {
    $('#welcome-error').textContent = e.name === 'TypeError' ? 'Brak połączenia z serwerem.' : e.message;
    return false;
  }
}

$('#create').onsubmit = async e => {
  e.preventDefault();
  if (await enter('/api/households', { name: e.target.elements.title.value.trim() },
    'Na tym serwerze nie można założyć kolejnego domu.')) newList('Zakupy');
};

$('#join').onsubmit = e => {
  e.preventDefault();
  enter('/api/join', { code: e.target.elements.code.value.trim().toUpperCase() });
};

// --- home -------------------------------------------------------------------

function newList(name) {
  const id = crypto.randomUUID();
  st.list = id;
  put('list', id, { name, added: Date.now() });
}

$('#lists').onchange = e => { st.list = e.target.value; save(); render(); };

$('#new-list').onclick = () => {
  const name = prompt('Nazwa nowej listy')?.trim();
  if (name) newList(name);
};

function addNames(names) {
  for (const name of names) {
    const same = itemsOf(st.list).find(i => i.data.name.toLowerCase() === name.toLowerCase());
    if (!same) put('item', crypto.randomUUID(), { list_id: st.list, name, checked: false, added: Date.now() });
    else if (same.data.checked) put('item', same.id, { ...same.data, checked: false }); // bought before, needed again
  }
}

$('#add').onsubmit = e => {
  e.preventDefault();
  const input = e.target.elements.product;
  addNames(input.value.split(',').map(s => s.trim()).filter(Boolean));
  input.value = '';
  input.focus();
};

// Dictation: speech → products (Claude on the server, or simple rules as a
// fallback) → a confirmation dialog where each product can be fixed or skipped.
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
const splitSpoken = text => text
  .split(/[,.;]|\s+(?:i|oraz|a także|a do tego|do tego|plus|potem|następnie)\s+/i)
  .map(s => s.trim().replace(/^(?:jeszcze|do tego|kup|kupić|dopisz)\s+/i, ''))
  .filter(Boolean)
  .map(s => s[0].toLowerCase() + s.slice(1)); // Chrome capitalizes sentence starts

async function parseSpoken(text) {
  try {
    const res = await fetch('/api/parse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return (await res.json()).items;
  } catch {}
  return splitSpoken(text);
}

// confirmItems shows products to check before adding; staples start unchecked.
function confirmItems(items, title = 'Dodać do listy?') {
  if (!items.length) return;
  $('#confirm h2').textContent = title;
  $('#confirm-items').innerHTML = items.map(i => typeof i === 'string' ? { name: i } : i).map(i => `
    <li><input type="checkbox" ${i.staple ? '' : 'checked'} aria-label="Dodaj"><input value="${esc(i.name)}" aria-label="Produkt"></li>`).join('');
  $('#confirm').returnValue = '';
  $('#confirm').showModal();
}

const recipeErrors = {
  502: 'Nie udało się pobrać strony (część serwisów blokuje automaty). Zaznacz składniki na stronie, skopiuj i udostępnij je jako tekst.',
  422: 'Nie znalazłem tu składników przepisu.',
  501: 'Serwer nie ma skonfigurowanego klucza AI.',
};

async function importRecipe(body) {
  $('#busy').hidden = false;
  try {
    const res = await fetch('/api/recipe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) return alert(recipeErrors[res.status] || `Błąd serwera (${res.status}).`);
    const out = await res.json();
    confirmItems(out.items, out.title || 'Z przepisu');
  } catch {
    alert('Brak połączenia z serwerem.');
  } finally {
    $('#busy').hidden = true;
  }
}

$('#from-recipe').onclick = () => {
  $('#settings').close();
  const url = prompt('Wklej link do przepisu')?.trim();
  if (url) importRecipe({ url });
};

$('#confirm').onclose = () => {
  if ($('#confirm').returnValue !== 'add') return;
  addNames([...$('#confirm-items').children]
    .filter(li => li.children[0].checked)
    .map(li => li.children[1].value.trim())
    .filter(Boolean));
};

let listening = null;
$('#mic').hidden = !Speech;
$('#mic').onclick = () => {
  if (listening) return listening.stop();
  const mic = $('#mic'), input = $('#add').elements.product;
  const before = input.value;
  let heard = '';
  listening = new Speech();
  listening.lang = 'pl-PL';
  listening.interimResults = true;
  listening.onresult = e => input.value = heard = [...e.results].map(r => r[0].transcript).join(' ');
  listening.onerror = e => {
    const msg = { 'not-allowed': 'Brak dostępu do mikrofonu — zezwól na niego w ustawieniach strony.',
      network: 'Dyktowanie wymaga internetu.' }[e.error];
    if (msg) alert(msg);
  };
  listening.onend = async () => {
    listening = null;
    mic.classList.remove('on');
    if (!heard.trim()) return void (input.value = before);
    mic.disabled = true;
    mic.textContent = '⏳';
    const names = await parseSpoken(heard);
    mic.disabled = false;
    mic.textContent = '🎤';
    input.value = before;
    confirmItems(names);
  };
  mic.classList.add('on');
  listening.start();
};

// Long press (Android fires "contextmenu" for it; right click on desktop) edits an item.
let editingId = null, lastLongPress = 0;
$('#items').oncontextmenu = e => {
  const item = st.records[e.target.closest('li')?.dataset.id];
  if (!item) return;
  e.preventDefault();
  lastLongPress = Date.now();
  editingId = item.id;
  $('#edit form').elements.product.value = item.data.name;
  $('#edit').returnValue = '';
  $('#edit').showModal();
};

$('#edit').onclose = () => {
  const item = st.records[editingId], action = $('#edit').returnValue;
  const name = $('#edit form').elements.product.value.trim();
  if (!item) return;
  if (action === 'delete') put('item', item.id, item.data, true);
  if (action === 'save' && name && name !== item.data.name) put('item', item.id, { ...item.data, name });
};

$('#items').onclick = e => {
  const li = e.target.closest('li');
  const item = li && st.records[li.dataset.id];
  if (!item || Date.now() - lastLongPress < 800) return; // the release of a long press is not a tap
  if (e.target.matches('.remove')) put('item', item.id, item.data, true);
  else put('item', item.id, { ...item.data, checked: !item.data.checked });
};

$('#clear').onclick = () => {
  for (const i of itemsOf(st.list).filter(i => i.data.checked)) put('item', i.id, i.data, true);
};

$('#menu').onclick = () => $('#settings').showModal();

$('#rename-list').onclick = () => {
  const list = st.records[st.list];
  const name = list && prompt('Nowa nazwa listy', list.data.name)?.trim();
  if (name) put('list', list.id, { ...list.data, name });
  $('#settings').close();
};

$('#delete-list').onclick = () => {
  const list = st.records[st.list];
  if (!list || !confirm(`Usunąć listę „${list.data.name}” razem z produktami?`)) return;
  for (const i of itemsOf(list.id)) put('item', i.id, i.data, true);
  put('list', list.id, list.data, true);
  $('#settings').close();
};

// --- render -----------------------------------------------------------------

function render() {
  $('#welcome').hidden = !!st.household;
  $('#home').hidden = !st.household;
  if (!st.household) return;

  const lists = live('list');
  if (!lists.some(l => l.id === st.list)) st.list = lists[0]?.id ?? null;
  $('#lists').innerHTML = lists.length
    ? lists.map(l => `<option value="${esc(l.id)}" ${l.id === st.list ? 'selected' : ''}>${esc(l.data.name)}</option>`).join('')
    : '<option>Brak list — dodaj ＋</option>';
  $('#add').elements.product.disabled = !st.list;

  const items = itemsOf(st.list);
  const todo = items.filter(i => !i.data.checked), done = items.filter(i => i.data.checked);
  $('#items').innerHTML = [...todo, ...done].map(i => `
    <li data-id="${esc(i.id)}" class="${i.data.checked ? 'done' : ''}">
      <span class="box" aria-hidden="true">${i.data.checked ? '✓' : ''}</span>
      <span class="name">${esc(i.data.name)}</span>
      <button class="remove" aria-label="Usuń">✕</button>
    </li>`).join('');
  $('#clear').hidden = !done.length;
  $('#clear').textContent = `Usuń kupione (${done.length})`;

  const waiting = Object.keys(st.pending).length;
  $('#status').textContent = online ? '' : `Offline${waiting ? ` — niewysłane zmiany: ${waiting}` : ''}`;
  $('#hh-name').textContent = st.household.name;
  $('#hh-code').textContent = st.household.invite_code;
}

// --- start ------------------------------------------------------------------

// Opened from Android's "Share" menu (share_target in manifest.json).
const shared = new URLSearchParams(location.search);
if (st.household && (shared.has('url') || shared.has('text'))) {
  const text = shared.get('text') || '';
  const url = shared.get('url') || text.match(/https?:\/\/\S+/)?.[0] || '';
  history.replaceState(null, '', '/');
  importRecipe({ url, text });
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
render();
if (st.household) {
  connect();
  fetch('/api/me')
    .then(res => res.status === 401 ? logout() : res.json().then(h => { st.household = h; save(); render(); }))
    .catch(() => {}); // offline: keep working from local data
}
