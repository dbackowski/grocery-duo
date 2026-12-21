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

// Amounts inside a product name: "mąka 1 kg", "jajka 10", "mleko 1 l + 200 ml".
// Percentages stay ("śmietana 30%"): they tell products apart.
const NUM = '(?:\\d+(?:[.,/–-]\\d+)?|[½¼¾])';
const UNIT = '(?:kg|dag|g|ml|cl|l|szt|sztuk\\p{L}*|op|opak\\p{L}*|pacz\\p{L}*|łyż\\p{L}*|szklan\\p{L}*|pusz\\p{L}*|słoi\\p{L}*|butel\\p{L}*|kost\\p{L}*|ząb\\p{L}*|pęcz\\p{L}*)';
const AMOUNT = new RegExp(`(?:^|\\s)(?:\\+\\s*)?${NUM}(?:\\s+${NUM})?(?:\\s*${UNIT}\\.?(?=\\s|$)|$)`, 'giu');
const amountOf = name => (name.match(AMOUNT) || []).map(a => a.replace('+', '').trim()).join(' + ');
const productOf = name => (name.replace(AMOUNT, ' ').replace(/\s+/g, ' ').trim() || name.trim()).toLowerCase();

// onList finds the same product on the current list whatever its amount, preferring one still to buy.
function onList(name) {
  const same = itemsOf(st.list).filter(i => productOf(i.data.name) === productOf(name));
  return same.find(i => !i.data.checked) || same[0];
}

// putShown saves an item and points it out: sorted by name, it can land anywhere on the list.
const FLASH = 2000; // ms, as long as the `flash` animation in style.css
const flashed = {}; // item id → when it was highlighted
function putShown(id, data) {
  flashed[id] = Date.now();
  put('item', id, data);
  $(`#items [data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
}

const addItem = name => putShown(crypto.randomUUID(), { list_id: st.list, name, checked: false, added: Date.now() });

// needItem puts an existing item (possibly bought before) back to buy under a new name.
const needItem = (id, name) => putShown(id, { ...st.records[id].data, name, checked: false });

// addNames adds products; for those already waiting on the list it asks what to do.
function addNames(names) {
  const ask = [];
  for (const name of names) {
    const same = onList(name);
    if (!same) addItem(name);
    else if (same.data.checked) needItem(same.id, name);
    else ask.push(name);
  }
  confirmItems(ask, 'Już na liście');
}

$('#add').onsubmit = e => {
  e.preventDefault();
  const input = e.target.elements.product;
  addNames(input.value.split(',').map(s => s.trim()).filter(Boolean));
  input.value = '';
  input.focus({ preventScroll: true }); // stay at the item just added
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
// A product already on the list (matched by Claude, or by name here) gets a
// choice instead: skip it, change the existing item, or add a separate one.
let confirming = [];
function confirmItems(items, title = 'Dodać do listy?') {
  if (!items.length) return;
  const taken = new Set(); // one item on the list can absorb only one product
  confirming = items.map(i => typeof i === 'string' ? { name: i } : i).map(i => {
    const matched = st.records[i.existing_id];
    const byAI = matched && !matched.deleted && matched.data.list_id === st.list;
    const same = byAI ? matched : onList(i.product || i.name);
    if (!same || taken.has(same.id)) return { name: i.name, staple: i.staple };
    taken.add(same.id);
    const { name: old, checked: bought } = same.data;
    const amount = i.amount ?? amountOf(i.name);
    const more = (byAI && i.merged_name) || (amount ? old + (amountOf(old) ? ' + ' : ' ') + amount : old);
    return { name: i.name, id: same.id, old, bought, update: bought ? i.name : more };
  });
  $('#confirm h2').textContent = title;
  $('#confirm-items').innerHTML = confirming.map(i => i.id ? `
    <li class="same">
      <small>${i.bought ? 'Kupione wcześniej' : 'Na liście'}: <b>${esc(i.old)}</b></small>
      <select aria-label="Co zrobić">
        <option value="skip">Pomiń</option>
        <option value="update">${i.bought ? 'Kup znowu' : 'Zwiększ ilość'}</option>
        <option value="add">Dodaj osobno</option>
      </select>
      <input value="${esc(i.name)}" aria-label="Produkt" disabled>
    </li>` : `
    <li><input type="checkbox" ${i.staple ? '' : 'checked'} aria-label="Dodaj"><input value="${esc(i.name)}" aria-label="Produkt"></li>`).join('');
  $('#confirm').returnValue = '';
  $('#confirm').showModal();
}

$('#confirm-items').onchange = e => {
  if (!e.target.matches('select')) return;
  const li = e.target.closest('li'), i = confirming[[...li.parentNode.children].indexOf(li)];
  const input = li.querySelector('input');
  input.disabled = e.target.value === 'skip';
  input.value = e.target.value === 'update' ? i.update : i.name;
};

const recipeErrors = {
  502: 'Nie udało się pobrać strony (część serwisów blokuje automaty). Zaznacz składniki na stronie, skopiuj i udostępnij je jako tekst.',
  422: 'Nie znalazłem tu składników przepisu.',
  501: 'Serwer nie ma skonfigurowanego klucza AI.',
};

async function importRecipe(body) {
  body.existing = itemsOf(st.list).map(i => ({ id: i.id, name: i.data.name }));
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
  const plain = [];
  [...$('#confirm-items').children].forEach((li, n) => {
    const { id } = confirming[n];
    const name = li.querySelector('input:not([type=checkbox])').value.trim();
    const action = id ? li.querySelector('select').value : li.querySelector('[type=checkbox]').checked ? 'plain' : 'skip';
    if (!name) return;
    if (action === 'plain') plain.push(name);
    if (action === 'update') needItem(id, name);
    if (action === 'add') addItem(name);
  });
  addNames(plain);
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

// The ✏️ button on an item opens the edit dialog (rename or delete).
let editingId = null;
function editItem(item) {
  editingId = item.id;
  $('#edit form').elements.product.value = item.data.name;
  $('#edit').returnValue = '';
  $('#edit').showModal();
}

$('#edit').onclose = () => {
  const item = st.records[editingId], action = $('#edit').returnValue;
  const name = $('#edit form').elements.product.value.trim();
  if (!item) return;
  if (action === 'delete') put('item', item.id, item.data, true);
  if (action === 'save' && name && name !== item.data.name) putShown(item.id, { ...item.data, name });
};

$('#items').onclick = e => {
  const li = e.target.closest('li');
  const item = li && st.records[li.dataset.id];
  if (!item) return;
  if (e.target.matches('.edit')) editItem(item);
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

const collator = new Intl.Collator('pl'); // ł after l, ś after s
const byName = (a, b) => collator.compare(a.data.name, b.data.name);

// A sync redraws the list in the middle of the animation: the negative delay resumes it.
function flash(id) {
  const age = Date.now() - flashed[id];
  return age < FLASH ? `style="animation: flash ${FLASH}ms -${age}ms"` : '';
}

function render() {
  $('#welcome').hidden = !!st.household;
  $('#home').hidden = !st.household;
  if (!st.household) return;

  const lists = live('list');
  if (!lists.some(l => l.id === st.list)) st.list = lists[0]?.id ?? null;
  $('#lists').innerHTML = lists.length
    ? lists.sort(byName).map(l => `<option value="${esc(l.id)}" ${l.id === st.list ? 'selected' : ''}>${esc(l.data.name)}</option>`).join('')
    : '<option>Brak list — dodaj ＋</option>';
  $('#add').elements.product.disabled = !st.list;

  const items = itemsOf(st.list).sort(byName);
  const todo = items.filter(i => !i.data.checked), done = items.filter(i => i.data.checked);
  $('#items').innerHTML = [...todo, ...done].map(i => `
    <li data-id="${esc(i.id)}" class="${i.data.checked ? 'done' : ''}" ${flash(i.id)}>
      <span class="box" aria-hidden="true">${i.data.checked ? '✓' : ''}</span>
      <span class="name">${esc(i.data.name)}</span>
      <button class="edit" aria-label="Edytuj">✏️</button>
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
