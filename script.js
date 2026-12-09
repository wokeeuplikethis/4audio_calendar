/* ==========================================================
   Планировщик смен — Telegram Mini App
   Хранение: localStorage + Telegram CloudStorage
   Синхронизация: Google Calendar (Google Identity Services)
   Client Secret НЕ используется и не нужен: это публичный клиент.
   ========================================================== */
'use strict';

/* ---------- 1. Конфигурация ---------- */
const CONFIG = {
  // Client ID — публичный идентификатор, его можно хранить в коде.
  CLIENT_ID: '436536984656-88nm9q8m9hgg871pjsavk4mlvp3v1itu.apps.googleusercontent.com',
  SCOPE: 'https://www.googleapis.com/auth/calendar.events',
  CALENDAR_API: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
  EVENT_TITLE: 'Эд: занято',           // можно заменить на "Работа"
  STORAGE_PREFIX: 'schedule_',          // ключ: schedule_YYYY-MM-DD
  APP_TAG: 'endyaudio_schedule',        // метка наших событий в extendedProperties
};

/* ---------- 2. Состояние ---------- */
const state = {
  viewYear: new Date().getFullYear(),
  viewMonth: new Date().getMonth(),     // 0..11
  selectedDate: null,                   // 'YYYY-MM-DD'
  day: null,                            // редактируемые данные открытого дня
  googleDays: new Set(),                // дни месяца, где есть события в Google
  token: null,
  tokenExpiresAt: 0,
};
let tokenClient = null;

const tg = window.Telegram && window.Telegram.WebApp;
// Внутри Telegram initDataUnsafe не пустой; в обычном браузере — пустой объект
const inTelegram = !!(tg && tg.initDataUnsafe && Object.keys(tg.initDataUnsafe).length);

/* ---------- 3. Утилиты ---------- */
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const toKey = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;
const todayKey = () => { const t = new Date(); return toKey(t.getFullYear(), t.getMonth(), t.getDate()); };
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

let toastTimer;
function toast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

// Для важных конфликтов: нативный алерт Telegram, а в браузере — обычный alert
function showAlert(msg) {
  if (inTelegram && tg.showAlert) tg.showAlert(msg); else alert(msg);
}

// Стабильный цвет карточки по имени
function colorFor(name) {
  if (!name) return '#8b91a3';
  let h = 0;
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 65% 62%)`;
}

/* ---------- 4. Хранилище: localStorage + Telegram CloudStorage ---------- */
function lsGet(key) {
  try { return localStorage.getItem(key); }
  catch (e) { console.warn('localStorage недоступен (чтение):', e); return null; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, value); return true; }
  catch (e) { console.warn('localStorage недоступен (запись):', e); return false; }
}
function lsRemove(key) {
  try { localStorage.removeItem(key); } catch (e) { console.warn('localStorage:', e); }
}

// CloudStorage есть только в WebApp версии 6.9+
const cloud = (inTelegram && tg.CloudStorage && tg.isVersionAtLeast && tg.isVersionAtLeast('6.9'))
  ? tg.CloudStorage : null;

const cloudSet = (key, value) => new Promise((res) =>
  cloud ? cloud.setItem(key, value, (err) => { if (err) console.warn('CloudStorage set:', err); res(!err); }) : res(false));
const cloudRemove = (key) => new Promise((res) =>
  cloud ? cloud.removeItem(key, () => res()) : res());

// При старте подтягиваем из облака Telegram то, чего нет локально
function hydrateFromCloud() {
  return new Promise((resolve) => {
    if (!cloud) return resolve(false);
    cloud.getKeys((err, keys) => {
      if (err || !keys || !keys.length) return resolve(false);
      const mine = keys.filter((k) => k.startsWith(CONFIG.STORAGE_PREFIX));
      if (!mine.length) return resolve(false);
      cloud.getItems(mine, (err2, items) => {
        if (err2 || !items) return resolve(false);
        let changed = false;
        for (const k of mine) {
          if (items[k] && lsGet(k) === null) { lsSet(k, items[k]); changed = true; }
        }
        resolve(changed);
      });
    });
  });
}

const emptyDay = () => ({ work: { start: '', end: '' }, entries: [] });

function loadDay(dateKey) {
  const raw = lsGet(CONFIG.STORAGE_PREFIX + dateKey);
  if (!raw) return emptyDay();
  try {
    const d = JSON.parse(raw);
    return { work: d.work || { start: '', end: '' }, entries: Array.isArray(d.entries) ? d.entries : [] };
  } catch (e) { console.warn('Повреждённые данные дня', dateKey, e); return emptyDay(); }
}

async function saveDay(dateKey, day) {
  const key = CONFIG.STORAGE_PREFIX + dateKey;
  const isEmpty = !day.work.start && !day.work.end && !day.entries.length;
  if (isEmpty) { lsRemove(key); await cloudRemove(key); return; }
  const json = JSON.stringify(day);
  lsSet(key, json);
  // Лимит значения в CloudStorage — 4096 символов
  if (json.length <= 4096) await cloudSet(key, json);
  else console.warn('Данные дня слишком большие для CloudStorage');
}

/* ---------- 5. Календарь ---------- */
function renderCalendar() {
  const { viewYear: y, viewMonth: m } = state;
  const title = new Date(y, m, 1).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
  $('monthTitle').textContent = title;

  const grid = $('calendarGrid');
  grid.textContent = '';
  const offset = (new Date(y, m, 1).getDay() + 6) % 7;   // неделя с понедельника
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const today = todayKey();

  for (let i = 0; i < offset; i++) {
    const e = document.createElement('div'); e.className = 'day empty'; grid.appendChild(e);
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const key = toKey(y, m, d);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'day';
    const wd = (offset + d - 1) % 7;
    if (wd >= 5) btn.classList.add('weekend');
    if (key === today) btn.classList.add('today');

    const num = document.createElement('span'); num.className = 'num'; num.textContent = d;
    const dots = document.createElement('span'); dots.className = 'dots';
    if (lsGet(CONFIG.STORAGE_PREFIX + key)) dots.appendChild(Object.assign(document.createElement('i'), { className: 'dot dot-local' }));
    if (state.googleDays.has(key)) dots.appendChild(Object.assign(document.createElement('i'), { className: 'dot dot-google' }));

    btn.append(num, dots);
    btn.addEventListener('click', () => openSheet(key));
    grid.appendChild(btn);
  }
  loadGoogleMonth();
}

function changeMonth(delta) {
  const d = new Date(state.viewYear, state.viewMonth + delta, 1);
  state.viewYear = d.getFullYear(); state.viewMonth = d.getMonth();
  state.googleDays = new Set();
  renderCalendar();
}

/* ---------- 6. Bottom sheet: расписание дня ---------- */
function openSheet(dateKey) {
  state.selectedDate = dateKey;
  state.day = loadDay(dateKey);
  const [y, m, d] = dateKey.split('-').map(Number);
  $('sheetTitle').textContent = new Date(y, m - 1, d).toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  $('workStart').value = state.day.work.start;
  $('workEnd').value = state.day.work.end;
  renderEntries();

  $('backdrop').hidden = false;
  $('sheet').setAttribute('aria-hidden', 'false');
  // requestAnimationFrame — чтобы сработала CSS-анимация появления
  requestAnimationFrame(() => { $('backdrop').classList.add('show'); $('sheet').classList.add('open'); });
}

function hideSheet() {
  $('sheet').classList.remove('open');
  $('backdrop').classList.remove('show');
  $('sheet').setAttribute('aria-hidden', 'true');
  setTimeout(() => { $('backdrop').hidden = true; }, 300);
  state.selectedDate = null;
}

// Закрытие с сохранением: сначала валидация, при ошибке окно остаётся открытым
async function closeSheet() {
  if (!state.selectedDate) return;
  syncWorkFromInputs();
  const problem = validateDay(state.day);
  if (problem) { showAlert(problem); renderEntries(); return; }
  state.day.entries.sort((a, b) => toMin(a.start || '00:00') - toMin(b.start || '00:00'));
  await saveDay(state.selectedDate, state.day);
  hideSheet();
  renderCalendar();
}

function cancelSheet() { hideSheet(); }

function syncWorkFromInputs() {
  state.day.work.start = $('workStart').value;
  state.day.work.end = $('workEnd').value;
}

// Рисуем карточки подзаписей. Пользовательский текст пишем через .value / textContent (без innerHTML)
function renderEntries() {
  const box = $('entries');
  box.textContent = '';
  $('emptyHint').hidden = state.day.entries.length > 0;
  const bad = findConflicts(state.day);

  state.day.entries.forEach((en, i) => {
    const card = document.createElement('div');
    card.className = 'entry' + (bad.has(i) ? ' conflict' : '');
    card.style.setProperty('--c', colorFor(en.name));

    const timeRow = document.createElement('div'); timeRow.className = 'row';
    const s = Object.assign(document.createElement('input'), { type: 'time', value: en.start || '' });
    const e = Object.assign(document.createElement('input'), { type: 'time', value: en.end || '' });
    const del = Object.assign(document.createElement('button'), { type: 'button', className: 'del', textContent: '✕' });
    del.setAttribute('aria-label', 'Удалить запись');
    const dash = Object.assign(document.createElement('span'), { className: 'dash', textContent: '—' });
    timeRow.append(s, dash, e, del);

    const name = Object.assign(document.createElement('input'), { type: 'text', placeholder: 'Имя (например, Ваня)', value: en.name || '', maxLength: 60 });
    const note = Object.assign(document.createElement('input'), { type: 'text', placeholder: 'Комментарий', value: en.note || '', maxLength: 200 });

    // Обновляем модель без перерисовки, чтобы не терять фокус
    s.addEventListener('change', () => { en.start = s.value; renderEntriesSoft(); });
    e.addEventListener('change', () => { en.end = e.value; renderEntriesSoft(); });
    name.addEventListener('input', () => { en.name = name.value; card.style.setProperty('--c', colorFor(en.name)); });
    note.addEventListener('input', () => { en.note = note.value; });
    del.addEventListener('click', () => { state.day.entries.splice(i, 1); renderEntries(); });

    card.append(timeRow, name, note);
    box.appendChild(card);
  });
}

// После изменения времени сразу проверяем конфликт и подсвечиваем карточки
function renderEntriesSoft() {
  syncWorkFromInputs();
  const problem = validateDay(state.day);
  if (problem) showAlert(problem);
  const bad = findConflicts(state.day);
  [...$('entries').children].forEach((c, i) => c.classList.toggle('conflict', bad.has(i)));
}

function addEntry() {
  syncWorkFromInputs();
  const w = state.day.work;
  // Подставляем начало и конец рабочего блока как значения по умолчанию
  state.day.entries.push({ start: w.start || '', end: w.end || '', name: '', note: '' });
  renderEntries();
}

/* ---------- 7. Валидация ---------- */
// Индексы записей, пересекающихся с другими
function findConflicts(day) {
  const bad = new Set();
  const list = day.entries.map((e, i) => ({ i, s: e.start && toMin(e.start), e: e.end && toMin(e.end) }));
  for (let a = 0; a < list.length; a++) {
    for (let b = a + 1; b < list.length; b++) {
      const A = list[a], B = list[b];
      if ([A.s, A.e, B.s, B.e].some((v) => v === '' || v === undefined)) continue;
      if (A.s < B.e && B.s < A.e) { bad.add(A.i); bad.add(B.i); }
    }
  }
  return bad;
}

// Возвращает текст ошибки или null, если всё корректно
function validateDay(day) {
  const { start, end } = day.work;
  if ((start && !end) || (!start && end)) return 'Укажите и начало, и конец рабочего блока.';
  if (start && end && toMin(end) <= toMin(start)) return 'Конец рабочего блока должен быть позже начала.';

  for (const [i, en] of day.entries.entries()) {
    const label = `Запись ${i + 1}${en.name ? ` (${en.name})` : ''}`;
    if (!en.start || !en.end) { if (en.start || en.end) return `${label}: укажите время начала и окончания.`; continue; }
    if (toMin(en.end) <= toMin(en.start)) return `${label}: окончание должно быть позже начала.`;
    if (start && end && (toMin(en.start) < toMin(start) || toMin(en.end) > toMin(end)))
      return `${label}: выходит за рамки рабочего блока ${start}–${end}.`;
  }
  const bad = findConflicts(day);
  if (bad.size) {
    const [a, b] = [...bad];
    return `Конфликт: записи ${a + 1} и ${b + 1} пересекаются по времени.`;
  }
  return null;
}

/* ---------- 8. Google Calendar ---------- */
const isSignedIn = () => !!state.token && Date.now() < state.tokenExpiresAt;

function updateAuthUI() {
  const btn = $('authBtn');
  const ok = isSignedIn();
  btn.textContent = ok ? 'Google: подключено ✓' : 'Войти через Google';
  btn.classList.toggle('signed', ok);
}

function clearToken() {
  state.token = null; state.tokenExpiresAt = 0;
  state.googleDays = new Set();
  updateAuthUI();
  renderCalendarDotsOnly();
}

function initGoogle() {
  if (!window.google || !google.accounts || !google.accounts.oauth2) return false;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.CLIENT_ID,
    scope: CONFIG.SCOPE,
    callback: (resp) => {
      if (resp.error) { console.error('Ошибка авторизации Google:', resp); toast('Не удалось войти через Google.', true); return; }
      state.token = resp.access_token;
      // Токен живёт ~1 час; берём небольшой запас
      state.tokenExpiresAt = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
      updateAuthUI();
      toast('Вход выполнен');
      loadGoogleMonth();
    },
    error_callback: (err) => { console.error('GIS error:', err); toast('Окно входа закрыто или заблокировано.', true); },
  });
  return true;
}

function signIn() {
  if (CONFIG.CLIENT_ID.includes('ВСТАВЬТЕ')) { toast('Не задан Google Client ID в script.js', true); return; }
  if (!tokenClient && !initGoogle()) { toast('Google ещё не загрузился. Попробуйте через пару секунд.', true); return; }
  tokenClient.requestAccessToken({ prompt: state.token ? '' : 'consent' });
}

// Обёртка над fetch: подставляет токен и обрабатывает 401
async function gFetch(url, options = {}) {
  if (!isSignedIn()) {
    clearToken(); toast('Сессия истекла, войдите снова', true);
    throw new Error('NO_TOKEN');
  }
  let resp;
  try {
    resp = await fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' },
    });
  } catch (e) {
    console.error('Google API недоступен:', e);
    toast('Нет связи с Google Calendar. Проверьте интернет.', true);
    throw e;
  }
  if (resp.status === 401) {
    clearToken(); toast('Сессия истекла, войдите снова', true);
    throw new Error('UNAUTHORIZED');
  }
  if (!resp.ok) {
    const text = await resp.text();
    console.error('Google API ошибка', resp.status, text);
    toast(`Google Calendar вернул ошибку ${resp.status}`, true);
    throw new Error('HTTP_' + resp.status);
  }
  return resp.status === 204 ? null : resp.json();
}

// Загружаем события месяца и отмечаем дни точками
async function loadGoogleMonth() {
  if (!isSignedIn()) return;
  const { viewYear: y, viewMonth: m } = state;
  const params = new URLSearchParams({
    timeMin: new Date(y, m, 1).toISOString(),
    timeMax: new Date(y, m + 1, 1).toISOString(),
    singleEvents: 'true', maxResults: '250', orderBy: 'startTime',
    fields: 'nextPageToken,items(start,end)',
  });
  try {
    const days = new Set();
    let pageToken = null, pages = 0;
    do {
      if (pageToken) params.set('pageToken', pageToken);
      const data = await gFetch(`${CONFIG.CALENDAR_API}?${params}`);
      (data.items || []).forEach((ev) => {
        const s = ev.start && (ev.start.date || (ev.start.dateTime || '').slice(0, 10));
        if (s) days.add(s);
      });
      pageToken = data.nextPageToken; pages++;
    } while (pageToken && pages < 5);
    // Если пользователь уже переключил месяц — результат не нужен
    if (y !== state.viewYear || m !== state.viewMonth) return;
    state.googleDays = days;
    renderCalendarDotsOnly();
  } catch (e) { /* сообщение уже показано в gFetch */ }
}

// Обновляем только точки Google, не пересоздавая сетку и не запуская новый запрос
function renderCalendarDotsOnly() {
  const cells = [...$('calendarGrid').querySelectorAll('.day:not(.empty)')];
  cells.forEach((cell, idx) => {
    const key = toKey(state.viewYear, state.viewMonth, idx + 1);
    const dots = cell.querySelector('.dots');
    const old = dots.querySelector('.dot-google');
    if (old) old.remove();
    if (state.googleDays.has(key)) dots.appendChild(Object.assign(document.createElement('i'), { className: 'dot dot-google' }));
  });
}

// Отправка рабочего блока: ищем наше событие на эту дату -> PATCH, иначе POST
async function syncWorkBlock() {
  syncWorkFromInputs();
  const problem = validateDay(state.day);
  if (problem) { showAlert(problem); return; }
  const { start, end } = state.day.work;
  if (!start || !end) { toast('Сначала укажите рабочий блок', true); return; }
  if (!isSignedIn()) { toast('Сначала войдите через Google', true); return; }

  const date = state.selectedDate;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const description = state.day.entries
    .filter((e) => e.start && e.end)
    .map((e) => `${e.start}–${e.end} ${e.name || ''}${e.note ? ' — ' + e.note : ''}`.trim())
    .join('\n');

  const body = {
    summary: CONFIG.EVENT_TITLE,
    description,
    start: { dateTime: `${date}T${start}:00`, timeZone: tz },
    end: { dateTime: `${date}T${end}:00`, timeZone: tz },
    extendedProperties: { private: { app: CONFIG.APP_TAG, day: date } },
  };

  $('syncBtn').disabled = true;
  try {
    // Ищем событие, созданное приложением именно на эту дату
    const q = new URLSearchParams({ maxResults: '1', fields: 'items(id)' });
    q.append('privateExtendedProperty', `app=${CONFIG.APP_TAG}`);
    q.append('privateExtendedProperty', `day=${date}`);
    const found = await gFetch(`${CONFIG.CALENDAR_API}?${q}`);
    const existing = found.items && found.items[0];

    if (existing) {
      await gFetch(`${CONFIG.CALENDAR_API}/${encodeURIComponent(existing.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
      toast('Событие обновлено в Google Calendar');
    } else {
      await gFetch(CONFIG.CALENDAR_API, { method: 'POST', body: JSON.stringify(body) });
      toast('Событие создано в Google Calendar');
    }
    await saveDay(date, state.day);       // заодно сохраняем локально
    state.googleDays.add(date);
    renderCalendarDotsOnly();
  } catch (e) { /* ошибка уже показана */ }
  finally { $('syncBtn').disabled = false; }
}

/* ---------- 9. Инициализация ---------- */
function goToday() {
  const t = new Date();
  state.viewYear = t.getFullYear(); state.viewMonth = t.getMonth();
  state.googleDays = new Set();
  renderCalendar();
}

function init() {
  if (inTelegram) {
    tg.ready();
    tg.expand();
    try { tg.setHeaderColor('#12141a'); tg.setBackgroundColor('#12141a'); } catch (e) { /* старые версии */ }
  }

  $('authBtn').addEventListener('click', signIn);
  $('todayBtn').addEventListener('click', goToday);
  $('prevMonth').addEventListener('click', () => changeMonth(-1));
  $('nextMonth').addEventListener('click', () => changeMonth(1));
  $('addEntryBtn').addEventListener('click', addEntry);
  $('syncBtn').addEventListener('click', syncWorkBlock);
  $('doneBtn').addEventListener('click', closeSheet);
  $('cancelBtn').addEventListener('click', cancelSheet);
  $('backdrop').addEventListener('click', closeSheet);   // тап по фону = закрыть с сохранением
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.selectedDate) closeSheet(); });
  $('workStart').addEventListener('change', renderEntriesSoft);
  $('workEnd').addEventListener('change', renderEntriesSoft);

  updateAuthUI();
  renderCalendar();
  // Подтягиваем данные из облака Telegram и перерисовываем, если что-то добавилось
  hydrateFromCloud().then((changed) => { if (changed) renderCalendar(); });

  // GIS грузится асинхронно — инициализируем, как только загрузится
  window.addEventListener('load', () => { if (!initGoogle()) setTimeout(initGoogle, 1500); });
}

document.addEventListener('DOMContentLoaded', init);
