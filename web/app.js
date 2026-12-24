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

// The server takes up to 4 KB per record and refuses the whole batch if one is bigger.
const clip = data => data.name ? { ...data, name: [...data.name].slice(0, 200).join('') } : data;
for (const r of Object.values(st.pending)) r.data = clip(r.data); // left by a version that did not clip

// put records a local change and schedules it for sync. The change is always newer than
// the version it replaces, even if that one came from a phone whose clock runs ahead.
function put(kind, id, data, deleted = false) {
  const updated_at = Math.max(Date.now(), (st.records[id]?.updated_at ?? 0) + 1);
  st.records[id] = st.pending[id] = { id, kind, data: clip(data), deleted, updated_at };
  save();
  render();
  sync();
}

const live = kind => Object.values(st.records)
  .filter(r => r.kind === kind && !r.deleted)
  .sort((a, b) => a.data.added - b.data.added);
const itemsOf = listId => live('item').filter(i => i.data.list_id === listId);

// --- sync -------------------------------------------------------------------

const BATCH = 500; // the server takes no more changes at once
let syncing = false, again = false;
async function sync() {
  if (!st.household) return;
  if (syncing) { again = true; return; }
  syncing = true;
  try {
    const sent = Object.values(st.pending).slice(0, BATCH);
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
      // The server's version counts, unless a newer change is still waiting to be sent.
      if (!st.pending[r.id] || r.updated_at >= st.records[r.id].updated_at) st.records[r.id] = r;
    }
    if (sent.length === BATCH) again = true; // there may be more
    st.rev = out.rev;
    online = true;
    save();
    classify();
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

// logout runs when the server no longer knows this phone. The lists stay here: they may hold
// unsent changes or, if the server lost its database, be the only copy. `enter` picks them up.
function logout() {
  events?.close();
  st.left = st.household ?? st.left;
  st.household = null;
  save();
  render();
  $('#welcome-error').textContent = 'Serwer wylogował ten telefon. Dołącz ponownie kodem, listy są nadal zapisane.';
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
    const household = await res.json();
    // Back after a logout: send everything again, the server keeps whatever is newer there.
    const keep = household.invite_code === st.left?.invite_code
      || (live('list').length && confirm(`Na tym telefonie są listy z domu „${st.left?.name}”. Dodać je do domu „${household.name}”?`));
    st = { ...fresh(), household, ...(keep && { records: st.records, pending: { ...st.records }, list: st.list }) };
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
    'Na tym serwerze nie można założyć kolejnego domu.') && !live('list').length) newList('Zakupy');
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

// Units: a pattern, then either [size, base unit] or the Polish forms for 1, 2 and 5.
const UNITS = [
  ['kg', 1000, 'g'], ['dag', 10, 'g'], ['g', 1, 'g'],
  ['l', 1000, 'ml'], ['cl', 10, 'ml'], ['ml', 1, 'ml'],
  ['szt\\p{L}*', 'szt.', 'szt.', 'szt.'],
  ['op(?:ak\\p{L}*)?', 'opakowanie', 'opakowania', 'opakowań'],
  ['pacz\\p{L}*', 'paczka', 'paczki', 'paczek'],
  ['łyżecz\\p{L}*', 'łyżeczka', 'łyżeczki', 'łyżeczek'],
  ['łyż(?!ecz)\\p{L}*', 'łyżka', 'łyżki', 'łyżek'],
  ['szklan\\p{L}*', 'szklanka', 'szklanki', 'szklanek'],
  ['pusz\\p{L}*', 'puszka', 'puszki', 'puszek'],
  ['słoi\\p{L}*', 'słoik', 'słoiki', 'słoików'],
  ['butel\\p{L}*', 'butelka', 'butelki', 'butelek'],
  ['kost\\p{L}*', 'kostka', 'kostki', 'kostek'],
  ['ząb\\p{L}*', 'ząbek', 'ząbki', 'ząbków'],
  ['pęcz\\p{L}*', 'pęczek', 'pęczki', 'pęczków'],
  ['głów\\p{L}*', 'główka', 'główki', 'główek'],
  ['liś\\p{L}*', 'liść', 'liście', 'liści'],
  ['gałąz\\p{L}*', 'gałązka', 'gałązki', 'gałązek'],
  ['plast\\p{L}*', 'plaster', 'plastry', 'plastrów'],
  ['garś\\p{L}*', 'garść', 'garście', 'garści'],
];

// Amounts inside a product name: "mąka 1 kg", "jajka 10", "mleko 1 l + 200 ml".
// Percentages stay ("śmietana 30%"): they tell products apart.
const NUM = '(?:\\d+(?:[.,/–-]\\d+)?|[½¼¾])';
const NUMS = `${NUM}(?:\\s*[½¼¾]|\\s+${NUM})?`; // "1 1/2", "1½"
const AMOUNT = new RegExp(`(?:^|\\s)(?:\\+\\s*)?${NUMS}(?:\\s*(?:${UNITS.map(u => u[0]).join('|')})\\.?(?=\\s|$)|$)`, 'giu');
const amountOf = name => (name.match(AMOUNT) || []).map(a => a.replace('+', '').trim()).join(' + ');

// number reads "1,5", "1/2", "½", "1 1/2"; of a range ("2-3") it takes the larger end.
function number(text) {
  const whole = text.match(/^(\d+)\s*(\d+\/\d+|[½¼¾])$/);
  if (whole && (/\s/.test(text) || !text.includes('/'))) return +whole[1] + number(whole[2]);
  if (/\s/.test(text)) return NaN;
  const half = { '½': 0.5, '¼': 0.25, '¾': 0.75 }[text];
  if (half) return half;
  const [a, b] = text.split('/');
  return b ? a / b : +text.split(/[–-]/).at(-1).replace(',', '.');
}

// total adds up amounts and returns them as text ("1 l", "200 ml" → "1,2 l"),
// or null when the units differ or one is not understood. A bare number means pieces.
function total(...amounts) {
  let sum = 0, base = null;
  for (const part of amounts.join('+').split('+')) {
    const [, nums, word] = part.trim().match(new RegExp(`^(${NUMS})\\s*(\\p{L}*)\\.?$`, 'u')) || [];
    const unit = nums && UNITS.find(u => new RegExp(`^${u[0]}$`, 'iu').test(word || 'szt'));
    if (!unit) return null;
    const metric = typeof unit[1] === 'number', of = metric ? unit[2] : unit[1];
    if (base && base.of !== of) return null;
    base = { of, metric, unit };
    sum += number(nums) * (metric ? unit[1] : 1);
  }
  if (!(sum > 0)) return null; // also NaN
  const text = n => String(Math.round(n * 1000) / 1000).replace('.', ',');
  if (base.metric) return sum >= 1000 ? `${text(sum / 1000)} ${base.of === 'g' ? 'kg' : 'l'}` : `${text(sum)} ${base.of}`;
  const form = { one: 1, few: 2, many: 3, other: 2 }[new Intl.PluralRules('pl').select(sum)];
  return `${text(sum)} ${base.unit[form]}`;
}

const withoutAmount = name => name.replace(AMOUNT, ' ').replace(/\s+/g, ' ').trim() || name.trim();
const productOf = name => withoutAmount(name).toLowerCase();

// onList finds the same product on the current list whatever its amount, preferring one still to buy.
function onList(name) {
  const same = itemsOf(st.list).filter(i => productOf(i.data.name) === productOf(name));
  return same.find(i => !i.data.checked) || same[0];
}

// Departments in the order of a walk through the shop. The keys are also in main.go.
const DEPTS = {
  warzywa: '🥦 Warzywa i owoce',
  pieczywo: '🥖 Pieczywo',
  mieso: '🥩 Mięso, wędliny i ryby',
  nabial: '🥛 Nabiał i jajka',
  sypkie: '🍝 Sypkie i do pieczenia',
  przyprawy: '🥫 Konserwy, sosy, przyprawy',
  chemia: '🧴 Chemia i higiena',
  inne: '📦 Inne',
};

// Common products, so new ones are grouped at once and without a signal. Only whole
// names count ("masło orzechowe" is not "masło"); Claude handles the rest.
const COMMON = new Map(Object.entries({
  warzywa: `ziemniaki, ziemniak, pomidory, pomidor, pomidorki koktajlowe, ogórki, ogórek, ogórek zielony, papryka, papryka czerwona,
    cebula, cebula czerwona, czosnek, por, seler, pietruszka, marchew, marchewka, marchewki, buraki, kapusta, kapusta pekińska,
    kalafior, brokuł, brokuły, cukinia, bakłażan, dynia, sałata, sałata lodowa, rukola, szpinak, rzodkiewka, rzodkiewki,
    szczypiorek, koperek, natka pietruszki, bazylia, kolendra, mięta, imbir, pieczarki, fasolka szparagowa, awokado, jabłka, jabłko,
    banany, banan, gruszki, gruszka, cytryna, cytryny, limonka, limonki, pomarańcze, pomarańcza, mandarynki, winogrona, truskawki,
    maliny, borówki, śliwki, arbuz, kiwi, mango, ananas, włoszczyzna`,
  pieczywo: 'chleb, chleb żytni, chleb razowy, chleb tostowy, bułki, bułka, bułeczki, kajzerki, bagietka, rogale, chałka, tortilla, tortille, pączki, drożdżówka, drożdżówki',
  mieso: `mięso, mięso mielone, kurczak, pierś z kurczaka, filet z kurczaka, udka z kurczaka, indyk, schab, karkówka, wołowina, wieprzowina,
    boczek, szynka, kiełbasa, kabanosy, parówki, salami, pasztet, wędlina, ryba, łosoś, łosoś wędzony, dorsz, śledzie, makrela wędzona, krewetki`,
  nabial: `mleko, masło, jajka, jaja, jajko, ser, ser żółty, ser biały, twaróg, serek wiejski, mozzarella, feta, parmezan, mascarpone, ricotta,
    jogurt, jogurty, jogurt naturalny, jogurt grecki, kefir, maślanka, śmietana, śmietana 12%, śmietana 18%, śmietana 30%, śmietanka,
    śmietanka 30%, margaryna, drożdże, tofu, mleko owsiane`,
  sypkie: `mąka, mąka pszenna, mąka ziemniaczana, mąka żytnia, cukier, cukier puder, cukier wanilinowy, cukier waniliowy, ryż, kasza,
    kasza gryczana, kasza jaglana, kasza manna, makaron, spaghetti, płatki owsiane, płatki kukurydziane, płatki śniadaniowe, musli,
    bułka tarta, proszek do pieczenia, soda oczyszczona, kakao, żelatyna, budyń, kisiel, rodzynki, orzechy włoskie, migdały,
    słonecznik, kawa, herbata`,
  przyprawy: `sól, pieprz, papryka słodka, papryka ostra, oregano, cynamon, kurkuma, liść laurowy, ziele angielskie, olej, olej rzepakowy,
    oliwa, oliwa z oliwek, ocet, sos sojowy, ketchup, musztarda, majonez, koncentrat pomidorowy, passata, passata pomidorowa,
    pomidory w puszce, pomidory krojone, kukurydza, groszek, ciecierzyca, fasola czerwona, tuńczyk, oliwki, ogórki kiszone, ogórki konserwowe,
    dżem, miód, masło orzechowe`,
  chemia: `papier toaletowy, ręczniki papierowe, ręcznik papierowy, chusteczki, mydło, szampon, żel pod prysznic, pasta do zębów,
    płyn do naczyń, tabletki do zmywarki, proszek do prania, płyn do prania, płyn do płukania, płyn do szyb, worki na śmieci, gąbki, dezodorant, podpaski, pieluchy`,
  inne: `woda, woda gazowana, woda niegazowana, sok, sok pomarańczowy, sok jabłkowy, cola, piwo, wino, czekolada, ciastka, cukierki,
    baton, batony, chipsy, paluszki, lody, żelki, baterie, karma dla kota, karma dla psa, folia aluminiowa, papier do pieczenia`,
}).flatMap(([dept, names]) => names.split(',').map(n => [n.trim(), dept])));

// A product's department is a record of its own, keyed by the product name, so
// both phones remember it for next time, also offline.
const deptId = product => 'dept:' + [...product].slice(0, 45).join(''); // the server takes ids up to 200 bytes
const deptOf = product => {
  const dept = st.records[deptId(product)]?.data.dept ?? COMMON.get(product);
  return DEPTS[dept] ? dept : null;
};

// classify asks Claude about products to buy that have no department yet. It runs
// after every sync, so failures and products added offline are picked up later.
let classifying = false, noAI = false;
const asked = new Set();
async function classify() {
  if (classifying || noAI) return;
  const names = [...new Set(live('item').filter(i => !i.data.checked).map(i => productOf(i.data.name)))]
    .filter(n => !deptOf(n) && !asked.has(n)).slice(0, 100);
  if (!names.length) return;
  classifying = true;
  try {
    const res = await fetch('/api/departments', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names }), signal: AbortSignal.timeout(35000),
    });
    noAI = res.status === 501;
    if (!res.ok) return;
    const { departments } = await res.json();
    names.forEach(n => asked.add(n));
    classifying = false; // the changes below sync, which asks about anything added meanwhile
    const found = Object.entries(departments).filter(([n]) => !deptOf(n)); // unless set by hand meanwhile
    const moved = Object.keys(flashed).filter(id => Date.now() - flashed[id] < 5000
      && found.some(([n]) => n === productOf(st.records[id]?.data.name ?? '')));
    const save = () => found.forEach(([n, dept]) => put('dept', deptId(n), { dept }));
    if (moved.length) show(moved, save); // just added and now jumping to its department
    else save();
  } catch {} finally {
    classifying = false;
  }
}

// show makes a change and points out the items it touched: they can land anywhere on the list.
const FLASH = 2000; // ms, as long as the `flash` animation in style.css
const flashed = {}; // item id → when it was highlighted
function show(ids, change) {
  for (const id of ids) flashed[id] = Date.now();
  change();
  $(`#items [data-id="${CSS.escape(ids.at(-1))}"]`)?.scrollIntoView({ block: 'nearest' });
}
const putShown = (id, data) => show([id], () => put('item', id, data));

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
  const names = input.value.split(',').map(s => s.trim()).filter(Boolean);
  input.value = '';
  suggest();
  addNames(names);
  input.focus({ preventScroll: true }); // stay at the item just added
};

// Suggestions while typing: everything ever on the lists (deleted items stay in
// st.records), most often first, then common products. Accents are optional.
const plain = s => s.toLowerCase().replaceAll('ł', 'l').normalize('NFD').replace(/\p{M}/gu, '');

// partsOf tells how many known products a name is made of: 3 for "mleko masło chleb" typed without
// commas, 1 for "masło orzechowe" ("orzechowe" alone is not a product).
function partsOf(name, known) {
  const words = plain(name).split(/[\s,]+/).filter(w => w && w !== 'i' && w !== 'oraz');
  const most = [0]; // most[n]: the most products the first n words split into, if they do
  for (let to = 1; to <= words.length; to++)
    for (let from = 0; from < to; from++)
      if (most[from] >= 0 && known.has(words.slice(from, to).join(' '))) most[to] = Math.max(most[to] ?? 0, most[from] + 1);
  return most[words.length] ?? 1;
}

function suggest() {
  const typed = $('#add').elements.product.value.split(',').at(-1).trim();
  const q = plain(typed), found = new Map(); // product → { name, count }
  if (q.length >= 2) {
    const add = (name, count) => {
      const product = productOf(name), p = plain(product);
      if (product === typed.toLowerCase() || !(p.startsWith(q) || p.includes(' ' + q))) return;
      const seen = found.get(product);
      if (seen) seen.count += count;
      else found.set(product, { name: withoutAmount(name), count, start: p.startsWith(q) });
    };
    const history = Object.values(st.records).filter(r => r.kind === 'item').map(r => r.data.name);
    for (const name of history) add(name, 1);
    // Several products in one name are no suggestion. Two can be a real name ("ser feta"): fine once it repeats.
    const known = new Set([...COMMON.keys(), ...history.map(productOf)].map(plain));
    for (const [product, s] of found) {
      const parts = partsOf(product, known);
      if (parts > 2 || (parts === 2 && s.count < 2)) found.delete(product);
    }
    for (const name of COMMON.keys()) add(name, 0);
  }
  const best = [...found.values()]
    .sort((a, b) => b.count - a.count || b.start - a.start || collator.compare(a.name, b.name)).slice(0, 6);
  $('#suggest').hidden = !best.length;
  $('#suggest').innerHTML = best.map(s => `<button type="button" class="secondary">${esc(s.name)}</button>`).join('');
  $('#suggest').scrollLeft = 0;
}
$('#add').elements.product.oninput = suggest;
$('#suggest').onpointerdown = e => e.preventDefault(); // keep the keyboard open
$('#suggest').onclick = e => {
  if (!e.target.matches('button')) return;
  const input = $('#add').elements.product;
  const before = input.value.split(',').slice(0, -1).map(s => s.trim());
  input.value = [...before, e.target.textContent].join(', ') + ' '; // ready for an amount or a comma
  input.focus({ preventScroll: true });
  suggest();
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

// matchItem finds what to do with a product that is already on the list as `same`.
// The amount is only increased when the units add up; otherwise it is a separate item.
function matchItem(i, same) {
  const { name: old, checked: bought } = same.data;
  const amount = i.amount ?? amountOf(i.name), measured = /[\d½¼¾]/.test(amount);
  const row = { name: i.name, id: same.id, old, bought, update: null, action: 'add' };
  if (bought) Object.assign(row, { update: i.name, label: 'Kup znowu' });
  else if (!measured) row.action = 'skip'; // nothing to add to what is there
  else if (!amountOf(old)) Object.assign(row, { update: `${old} ${amount}`, label: 'Dopisz ilość' });
  else {
    const sum = total(amountOf(old), amount);
    if (sum) Object.assign(row, { update: `${withoutAmount(old)} ${sum}`, label: 'Zwiększ ilość' });
  }
  if (row.update) row.action = 'update';
  if (i.staple) row.action = 'skip';
  return row;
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
    let same = byAI ? matched : onList(i.product || i.name);
    if (same) { // "mąka 1 kg" and "mąka 2 szklanki" can both be there: take the one that adds up
      const amount = i.amount ?? amountOf(i.name), product = productOf(same.data.name);
      same = itemsOf(st.list).find(o => !o.data.checked && !taken.has(o.id) && productOf(o.data.name) === product
        && total(amountOf(o.data.name), amount)) || same;
    }
    if (!same || taken.has(same.id)) return { name: i.name, staple: i.staple };
    taken.add(same.id);
    return matchItem(i, same);
  });
  $('#confirm h2').textContent = title;
  $('#confirm-items').innerHTML = confirming.map(i => i.id ? `
    <li class="same">
      <small>${i.bought ? 'Kupione wcześniej' : 'Na liście'}: <b>${esc(i.old)}</b></small>
      <select aria-label="Co zrobić">${[['update', i.update && i.label], ['add', 'Dodaj osobno'], ['skip', 'Pomiń']]
        .filter(([, label]) => label)
        .map(([v, label]) => `<option value="${v}" ${v === i.action ? 'selected' : ''}>${label}</option>`).join('')}
      </select>
      <input value="${esc(i.action === 'update' ? i.update : i.name)}" aria-label="Produkt" ${i.action === 'skip' ? 'disabled' : ''}>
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

// toast shows a short message at the bottom, optionally with a button (undo by
// default). A message for which ms is 0 stays until the button is used.
let toastAction = null, toastTimer;
function toast(text, action = null, label = 'Cofnij', ms = action ? 8000 : 3000) {
  toastAction = action;
  $('#toast span').textContent = text;
  $('#toast button').textContent = label;
  $('#toast button').hidden = !action;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => $('#toast').hidden = true, ms);
}
$('#toast button').onclick = () => {
  $('#toast').hidden = true;
  toastAction?.();
  toastAction = null;
};

// remove deletes records and offers to bring them back.
function remove(records, text) {
  for (const r of records) put(r.kind, r.id, r.data, true);
  toast(text, () => {
    for (const r of records) {
      if (r.kind === 'list') st.list = r.id;
      put(r.kind, r.id, r.data);
    }
  });
}

// The ✏️ button on an item opens the edit dialog (rename, change department or delete).
$('#edit form').elements.dept.innerHTML = Object.entries(DEPTS).map(([k, name]) => `<option value="${k}">${name}</option>`).join('');
let editingId = null, editingDept = null;
function editItem(item) {
  editingId = item.id;
  $('#edit form').elements.dept.value = editingDept = deptOf(productOf(item.data.name)) || 'inne';
  $('#edit form').elements.product.value = item.data.name;
  $('#edit').returnValue = '';
  $('#edit').showModal();
}

$('#edit').onclose = () => {
  const item = st.records[editingId], action = $('#edit').returnValue;
  const name = $('#edit form').elements.product.value.trim();
  if (!item) return;
  if (action === 'delete') remove([item], `Usunięto: ${item.data.name}`);
  if (action !== 'save' || !name) return;
  if (name !== item.data.name) putShown(item.id, { ...item.data, name });
  // Only a choice made by hand: a mere rename gets its department from the new name.
  const dept = $('#edit form').elements.dept.value;
  if (dept !== editingDept) show([item.id], () => put('dept', deptId(productOf(name)), { dept }));
};

const itemAt = e => st.records[e.target.closest('li').dataset.id];
$('#items').onclick = e => { if (e.target.matches('.edit')) editItem(itemAt(e)); };
$('#items').onchange = e => {
  const item = itemAt(e);
  put('item', item.id, { ...item.data, checked: e.target.checked });
};

$('#clear').onclick = () => {
  const done = itemsOf(st.list).filter(i => i.data.checked);
  remove(done, `Usunięto kupione (${done.length})`);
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
  remove([list, ...itemsOf(list.id)], `Usunięto listę „${list.data.name}”`);
  $('#settings').close();
};

// Shop mode (🛒) keeps the screen on. The browser drops the lock whenever the app
// is hidden, so it is taken again on return. Half an hour without a touch ends it,
// in case it was left on by mistake.
let shopping = false, lock = null, idle;
$('#shop').hidden = !navigator.wakeLock;
function setShopping(on) {
  shopping = on;
  $('#shop').classList.toggle('on', on);
  $('#shop').setAttribute('aria-pressed', on);
  clearTimeout(idle);
  if (on) idle = setTimeout(setShopping, 30 * 60 * 1000, false);
  else { lock?.release(); lock = null; }
}
async function keepAwake() {
  try {
    const got = await navigator.wakeLock.request('screen');
    lock?.release();
    lock = got;
    if (!shopping) setShopping(false); // switched off while waiting
    return true;
  } catch {
    if (document.visibilityState === 'visible') setShopping(false); // e.g. battery saver
    return false;
  }
}
$('#shop').onclick = async () => {
  setShopping(!shopping);
  if (!shopping) return toast('Ekran będzie się wygaszał jak zwykle');
  toast(await keepAwake() ? 'Ekran nie będzie się wygaszał' : 'Telefon nie pozwolił zablokować wygaszania (oszczędzanie baterii?)');
};
document.addEventListener('pointerdown', () => { if (shopping) setShopping(true); });
document.addEventListener('visibilitychange', () => { if (shopping && document.visibilityState === 'visible') keepAwake(); });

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
  $('#join').elements.code.defaultValue = st.left?.invite_code ?? '';
  if (!st.household) return;

  const lists = live('list');
  if (!lists.some(l => l.id === st.list)) st.list = lists[0]?.id ?? null;
  $('#lists').innerHTML = lists.length
    ? lists.sort(byName).map(l => `<option value="${esc(l.id)}" ${l.id === st.list ? 'selected' : ''}>${esc(l.data.name)}</option>`).join('')
    : '<option>Brak list — dodaj ＋</option>';
  $('#add').elements.product.disabled = !st.list;

  const items = itemsOf(st.list).sort(byName);
  const todo = items.filter(i => !i.data.checked), done = items.filter(i => i.data.checked);
  const row = i => `
    <li data-id="${esc(i.id)}" class="${i.data.checked ? 'done' : ''}" ${flash(i.id)}>
      <label><input type="checkbox" ${i.data.checked ? 'checked' : ''}><span class="name">${esc(i.data.name)}</span></label>
      <button class="edit" aria-label="Edytuj: ${esc(i.data.name)}">✏️</button>
    </li>`;
  const depts = new Map(todo.map(i => [i, deptOf(productOf(i.data.name)) || 'inne']));
  const groups = Object.keys(DEPTS).map(d => [DEPTS[d], todo.filter(i => depts.get(i) === d)]);
  if ([...depts.values()].some(d => d !== 'inne')) groups.push(['Kupione', done]);
  else groups.splice(0, Infinity, ['', [...todo, ...done]]); // nothing sorted into departments: a plain list
  const focused = document.activeElement.closest('#items li') && document.activeElement;
  $('#items').innerHTML = groups.filter(([, list]) => list.length)
    .map(([name, list]) => (name && `<li class="dept">${name}</li>`) + list.map(row).join('')).join('');
  // Redrawing drops the focus: give it back, so the keyboard and screen readers stay at the same item.
  if (focused) $(`#items [data-id="${CSS.escape(focused.closest('li').dataset.id)}"] ${focused.localName}`)?.focus({ preventScroll: true });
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

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js');
  // sw.js found a newer version on the server and already cached it.
  navigator.serviceWorker.onmessage = e => {
    if (e.data === 'update') toast('Jest nowa wersja aplikacji', () => location.reload(), 'Odśwież', 0);
  };
}
render();
if (st.household) {
  connect();
  fetch('/api/me')
    .then(res => res.status === 401 ? logout() : res.json().then(h => { st.household = h; save(); render(); }))
    .catch(() => {}); // offline: keep working from local data
}
