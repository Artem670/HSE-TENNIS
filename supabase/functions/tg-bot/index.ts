// Edge Function: Telegram-бот клуба. Запускается cron каждую минуту и ~50 секунд держит long polling,
// поэтому отвечает почти мгновенно. Три роли: организатор (TELEGRAM_CHAT_ID), просмотр (tg_users), участник (tg_participants).
// Секреты (в панели Supabase): TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. SUPABASE_URL и SERVICE_ROLE подставляет Supabase.
const url = Deno.env.get('SUPABASE_URL')!;
const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const token = Deno.env.get('TELEGRAM_BOT_TOKEN');
const owner = Deno.env.get('TELEGRAM_CHAT_ID')!;
const SITE = 'https://artem670.github.io/HSE-TENNIS/';
const MIN_PEOPLE = 7; // ниже этого порога тренировка в минус
const h = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
const api = (m: string, body: unknown) =>
  fetch(`https://api.telegram.org/bot${token}/${m}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const db = (path: string) => fetch(`${url}/rest/v1/${path}`, { headers: h }).then((r) => r.json());
const rpc = (fn: string, args: unknown) =>
  fetch(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers: h, body: JSON.stringify(args) }).then((r) => r.json());
const upsert = (table: string, row: unknown) =>
  fetch(`${url}/rest/v1/${table}`, { method: 'POST', headers: { ...h, Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify(row) });
const MENU = { keyboard: [[{ text: '📥 Заявки' }, { text: '🎾 Тренировки' }], [{ text: '📊 Статистика' }, { text: '🔔 Уведомления' }]], resize_keyboard: true, is_persistent: true };
const DMENU = { keyboard: [[{ text: '🎾 Тренировки' }, { text: '⭐ Отзывы' }]], resize_keyboard: true, is_persistent: true };
const DEPUTIES = ['shermses']; // ники замов, роль выдаётся автоматически
const COACHES = ['elliziess']; // ники тренеров (в нижнем регистре), роль выдаётся автоматически
const CMENU = { keyboard: [[{ text: '🎾 Тренировки' }]], resize_keyboard: true, is_persistent: true };
const PMENU = { keyboard: [[{ text: '🗓 Когда тренировка' }, { text: '📍 Где и что взять' }], [{ text: '💬 Написать организатору' }]], resize_keyboard: true, is_persistent: true };
let target = owner; // кому отвечаем сейчас (обработка идёт по очереди)
let canEdit = false; // организатор может отмечать и одобрять, остальные только смотрят
let actor = owner; // кто сейчас пишет боту
let power = false; // организатор или админ: полный доступ к действиям
let isDeputy = false; // зам: только отзывы и составы без денег
let hideMoney = false; // скрывать оплату и суммы (тренер, зам)
let isCoach = false; // тренер: видит составы и отмечает посещаемость, без денег, заявок и статистики
const sendTo = (chat: string | number, text: string, extra: Record<string, unknown> = {}) =>
  api('sendMessage', { chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true, ...extra });
const send = (text: string, extra: Record<string, unknown> = {}) => sendTo(target, text, extra);

// ---- память бота (tg_state) ----
const getState = async (k: string) => {
  const r = await db(`tg_state?key=eq.${encodeURIComponent(k)}&select=value`);
  return Array.isArray(r) && r[0] ? String(r[0].value) : null;
};
const setState = (k: string, v: string) => upsert('tg_state', { key: k, value: v });
const delState = (k: string) => fetch(`${url}/rest/v1/tg_state?key=eq.${encodeURIComponent(k)}`, { method: 'DELETE', headers: h });

const fmt = (iso?: string) => {
  if (!iso) return '';
  const d = new Date(new Date(iso).getTime() + 5 * 3600 * 1000); // Пермь, UTC+5
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
const pname = (p: any) => `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim() || 'Без имени';
const quote = (ids: string[]) => ids.map((i) => '"' + i + '"').join(',');

const HELP = 'Команды (или кнопки внизу):\n/zayavki заявки: одобрить или отклонить с причиной\n/treni тренировки, состав, посещаемость, CSV\n/find Иван найти участника («найти Иван» тоже работает)\n/send текст рассылка участникам бота\n/otzyvy оценки тренировок\n/stat сводка по клубу\n/uvedy последние уведомления\n/help это сообщение';
const WELCOME_GUEST = 'Привет! Это бот клуба Теннис Лаб 🎾 студенческий теннис НИУ ВШЭ Пермь.\n\nЗдесь можно узнать, где и когда тренировки, что взять с собой, сколько стоит и как отменить запись. Спрашивай обычным сообщением или жми кнопки внизу.\n\nЧтобы я присылал напоминания и просил отзыв после тренировки, укажи свой ник Telegram в профиле на сайте и нажми /start ещё раз: ' + SITE;
const MENU_TEXTS = ['Заявки', 'Тренировки', 'Статистика', 'Уведомления'];

async function uvedy() {
  const rows = await db('tg_outbox?select=text,created_at&order=id.desc&limit=8');
  if (!Array.isArray(rows)) return send('Не смог прочитать уведомления');
  if (!rows.length) return send('Уведомлений пока нет');
  return send('Последние уведомления:\n\n' + rows.map((r) => `${fmt(r.created_at)}\n${r.text}`).join('\n\n'));
}

async function zayavki() {
  const rows = await db('profiles?status=eq.pending&select=id,first_name,last_name,faculty,course,created_at&order=created_at.asc&limit=20');
  if (!Array.isArray(rows)) return send('Не смог прочитать заявки');
  if (!rows.length) return send('Новых заявок нет 👌');
  const list = rows.map((p, i) => `${i + 1}. ${pname(p)}${p.faculty ? ', ' + p.faculty : ''}${p.course ? ', ' + p.course + ' курс' : ''} (${fmt(p.created_at)})`).join('\n');
  const kb: any[] = canEdit
    ? rows.map((p) => [{ text: `✅ ${pname(p)}`.slice(0, 40), callback_data: `ap:${p.id}` }, { text: '❌ Отклонить', callback_data: `rj:${p.id}` }])
    : [];
  if (canEdit && rows.length > 1) kb.push([{ text: `✅ Одобрить всех (${rows.length})`, callback_data: 'ap:all' }]);
  kb.push([{ text: 'Открыть на сайте', url: `${SITE}#/admin/applications` }]);
  return send(`Заявок ждёт решения: ${rows.length}\n\n${list}`, { reply_markup: { inline_keyboard: kb } });
}

async function approve(id: string) {
  if (id === 'all') {
    const rows = await db('profiles?status=eq.pending&select=id&limit=50');
    if (!Array.isArray(rows) || !rows.length) return send('Одобрять некого');
    let ok = 0;
    for (const p of rows) { const r = await rpc('tg_approve', { p_user: p.id }); if (typeof r === 'string' && r.includes('✅')) ok++; }
    return send(`Одобрено: ${ok} из ${rows.length} ✅`);
  }
  const r = await rpc('tg_approve', { p_user: id });
  return send(typeof r === 'string' ? r : 'Не получилось одобрить, открой сайт');
}

async function stat() {
  const prof = await db('profiles?select=status,faculty,decided_at,created_at&status=in.(approved,pending)&limit=5000');
  if (!Array.isArray(prof)) return send('Не смог прочитать статистику');
  const ok = prof.filter((p) => p.status === 'approved');
  const wk = Date.now() - 7 * 864e5;
  const new7 = ok.filter((p) => new Date(p.decided_at ?? p.created_at).getTime() > wk).length;
  const fac: Record<string, number> = {};
  for (const p of ok) { const k = p.faculty || 'не указан'; fac[k] = (fac[k] ?? 0) + 1; }
  const top = Object.entries(fac).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `• ${k}: ${v}`).join('\n');
  const list = await events();
  const counts = await db('event_counts?select=event_id,going,waitlist');
  const c: Record<string, any> = {};
  if (Array.isArray(counts)) for (const x of counts) c[x.event_id] = x;
  const ev = list.map((e) => `• ${fmt(e.data.starts_at)} ${e.data.title}: ${c[e.id]?.going ?? 0}/${e.data.capacity}${c[e.id]?.waitlist ? `, ожидание ${c[e.id].waitlist}` : ''}`).join('\n');
  const linked = await db('tg_participants?select=profile_id');
  return send(`📊 Клуб\nУчастников: ${ok.length}\nНовых за 7 дней: ${new7}\nЗаявок ждёт: ${prof.length - ok.length}\nПодключили бота: ${Array.isArray(linked) ? linked.length : 0}\n\nПо факультетам:\n${top || 'нет данных'}\n\nБлижайшие события:\n${ev || 'нет'}`);
}

async function events() {
  const rows = await db('docs?collection=eq.events&deleted=eq.false&select=id,data');
  if (!Array.isArray(rows)) return [];
  const from = Date.now() - 36 * 3600 * 1000;
  return rows
    .filter((e) => e.data?.starts_at && new Date(e.data.starts_at).getTime() >= from && (e.data.status ?? 'scheduled') !== 'cancelled')
    .sort((a, b) => +new Date(a.data.starts_at) - +new Date(b.data.starts_at))
    .slice(0, 8);
}

async function treni() {
  const list = await events();
  if (!list.length) return send('Ближайших тренировок и событий нет');
  const counts = await db('event_counts?select=event_id,going,waitlist');
  const c: Record<string, any> = {};
  if (Array.isArray(counts)) for (const x of counts) c[x.event_id] = x;
  return send('Выбери тренировку:', {
    reply_markup: {
      inline_keyboard: list.map((e) => [{
        text: `${fmt(e.data.starts_at)} ${e.data.title} (${c[e.id]?.going ?? 0}/${e.data.capacity})`.slice(0, 60),
        callback_data: `ev:${e.id}`.slice(0, 64),
      }]),
    },
  });
}

// Состав тренировки: ракетки и оплата берутся из записей сайта, для организатора добавляются кнопки посещаемости
async function rosterView(id: string, edit: boolean) {
  const evs = await db(`docs?collection=eq.events&id=eq.${encodeURIComponent(id)}&select=id,data`);
  const ev = Array.isArray(evs) ? evs[0] : null;
  if (!ev) return { text: 'Событие не найдено', kb: [] as any[] };
  const su = await db(`signups?event_id=eq.${encodeURIComponent(id)}&status=in.(going,waitlist)&select=id,user_id,status,attendance,needs_racket,amount,paid,queued_at&order=queued_at.asc`);
  if (!Array.isArray(su)) return { text: 'Не смог прочитать записи', kb: [] as any[] };
  const ids = su.map((s) => s.user_id);
  const profs = ids.length ? await db(`profiles?id=in.(${ids.join(',')})&select=id,first_name,last_name,telegram,level`) : [];
  const pm: Record<string, any> = {};
  if (Array.isArray(profs)) for (const p of profs) pm[p.id] = p;
  const mk = (s: any) => (s.attendance === 'attended' ? '✅' : s.attendance === 'no_show' ? '❌' : '▫️');
  const line = (s: any, i: number, withMark: boolean) => {
    const p = pm[s.user_id] ?? {};
    return `${i + 1}. ${withMark ? mk(s) + ' ' : ''}${pname(p)}${p.telegram ? ' @' + p.telegram : ''}${p.level ? ', ур. ' + p.level : ''}${s.needs_racket ? ' 🎾' : ''}${s.paid && !hideMoney ? ' 💰' : ''}`;
  };
  const going = su.filter((s) => s.status === 'going');
  const wait = su.filter((s) => s.status === 'waitlist');
  const needR = going.filter((s) => s.needs_racket).length;
  const paid = going.filter((s) => s.paid).length;
  const came = going.filter((s) => s.attendance === 'attended').length;
  const miss = going.filter((s) => s.attendance === 'no_show').length;
  let t = `${ev.data.title}, ${fmt(ev.data.starts_at)}\nЗаписано ${going.length} из ${ev.data.capacity}`;
  if (going.length) t += `\nНужна ракетка: ${needR}${hideMoney ? '' : `, оплатили: ${paid} из ${going.length}`}`;
  if (came || miss) t += `\nПришли: ${came}, не пришли: ${miss}`;
  t += (hideMoney ? '\n🎾 нужна ракетка\n\n' : '\n🎾 нужна ракетка, 💰 оплатил\n\n') + (going.length ? going.map((s, i) => line(s, i, edit)).join('\n') : 'Пока никого');
  if (wait.length) t += `\n\nЛист ожидания (${wait.length}):\n` + wait.map((s, i) => line(s, i, false)).join('\n');
  const kb: any[] = [];
  if (edit && going.length) {
    t += '\n\nОтметь пришедших кнопками (повторное нажатие снимает отметку):';
    for (const s of going) {
      const short = (pm[s.user_id]?.first_name || 'Участник').slice(0, 14);
      kb.push([{ text: `✅ ${short}`, callback_data: `at:${s.id}:a` }, { text: `❌ ${short}`, callback_data: `at:${s.id}:n` }]);
    }
    if (!hideMoney) kb.push([{ text: '📄 Скачать CSV для таблицы', callback_data: `csv:${id}`.slice(0, 64) }]);
  }
  return { text: t, kb };
}

async function roster(id: string) {
  const v = await rosterView(id, canEdit || isCoach);
  return send(v.text, v.kb.length ? { reply_markup: { inline_keyboard: v.kb } } : {});
}

async function mark(signup: string, val: string, messageId?: number) {
  const ev = await rpc('tg_set_attendance', { p_signup: Number(signup), p_val: val === 'a' ? 'attended' : 'no_show' });
  if (typeof ev !== 'string') return send('Не удалось отметить, участник не в основном списке');
  const v = await rosterView(ev, true);
  if (messageId) return api('editMessageText', { chat_id: target, message_id: messageId, text: v.text.slice(0, 4000), disable_web_page_preview: true, reply_markup: { inline_keyboard: v.kb } });
  return send(v.text, { reply_markup: { inline_keyboard: v.kb } });
}

// CSV файл по тренировке: открывается в Excel и импортируется в Google-таблицу
async function csv(id: string) {
  const evs = await db(`docs?collection=eq.events&id=eq.${encodeURIComponent(id)}&select=id,data`);
  const ev = Array.isArray(evs) ? evs[0] : null;
  if (!ev) return send('Событие не найдено');
  const su = await db(`signups?event_id=eq.${encodeURIComponent(id)}&status=in.(going,waitlist)&select=user_id,status,attendance,needs_racket,amount,paid,queued_at&order=queued_at.asc`);
  if (!Array.isArray(su)) return send('Не смог прочитать записи');
  const ids = su.map((s) => s.user_id);
  const profs = ids.length ? await db(`profiles?id=in.(${ids.join(',')})&select=id,first_name,last_name,telegram,level,faculty,course`) : [];
  const pm: Record<string, any> = {};
  if (Array.isArray(profs)) for (const p of profs) pm[p.id] = p;
  const esc = (v: unknown) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const att: Record<string, string> = { attended: 'пришёл', no_show: 'не пришёл', unknown: '' };
  const rows = [['№', 'Имя', 'Фамилия', 'Telegram', 'Уровень', 'Факультет', 'Курс', 'Список', 'Ракетка', 'Сумма', 'Оплачено', 'Посещение']];
  su.forEach((s, i) => {
    const p = pm[s.user_id] ?? {};
    rows.push([String(i + 1), p.first_name, p.last_name, p.telegram ? '@' + p.telegram : '', p.level, p.faculty, p.course ?? '', s.status === 'going' ? 'основа' : 'резерв',
      s.needs_racket ? 'да' : '', s.amount ?? '', s.paid ? 'да' : '', att[s.attendance] ?? '']);
  });
  const body = '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
  const fd = new FormData();
  fd.append('chat_id', target);
  fd.append('caption', `${ev.data.title}, ${fmt(ev.data.starts_at)}`);
  fd.append('document', new Blob([body], { type: 'text/csv' }), `training_${String(ev.data.starts_at).slice(0, 10)}.csv`);
  await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: 'POST', body: fd });
}

async function find(q: string) {
  const clean = q.replace(/[^\p{L}\p{N}_ .@-]/gu, '').replace(/^@/, '').trim();
  if (clean.length < 2) return send('Напиши, кого искать: например /find Иван или «найти ivan_tennis»');
  const tokens = clean.toLowerCase().split(/\s+/);
  const t0 = encodeURIComponent(tokens[0]);
  const rows = await db(`profiles?or=(first_name.ilike.*${t0}*,last_name.ilike.*${t0}*,telegram.ilike.*${t0}*)&status=neq.deleted&select=id,first_name,last_name,telegram,faculty,course,level,status&limit=30`);
  if (!Array.isArray(rows)) return send('Не смог выполнить поиск');
  const hit = rows.filter((p) => tokens.every((t) => `${p.first_name} ${p.last_name} ${p.telegram}`.toLowerCase().includes(t))).slice(0, 5);
  if (!hit.length) return send(`Никого не нашёл по запросу «${clean}»`);
  const su = await db(`signups?user_id=in.(${hit.map((p) => p.id).join(',')})&select=user_id,status,attendance`);
  const st: Record<string, { g: number; a: number; n: number }> = {};
  if (Array.isArray(su)) for (const s of su) {
    const x = (st[s.user_id] ??= { g: 0, a: 0, n: 0 });
    if (s.status === 'going') x.g++;
    if (s.attendance === 'attended') x.a++;
    if (s.attendance === 'no_show') x.n++;
  }
  const label: Record<string, string> = { approved: 'в клубе', pending: 'ждёт одобрения', rejected: 'отклонён', blocked: 'заблокирован' };
  return send(hit.map((p) => {
    const x = st[p.id] ?? { g: 0, a: 0, n: 0 };
    return `${pname(p)}${p.telegram ? ' @' + p.telegram : ''}\n${[p.faculty, p.course ? p.course + ' курс' : '', p.level ? 'ур. ' + p.level : ''].filter(Boolean).join(', ')}\nСтатус: ${label[p.status] ?? p.status}\nЗаписей: ${x.g}, пришёл: ${x.a}, не пришёл: ${x.n}`;
  }).join('\n\n'));
}

// ---- оценки тренировок ----
async function otzyvy() {
  const r = await db('tg_ratings?select=event_id,score&limit=2000');
  if (!Array.isArray(r) || !r.length) return send('Оценок пока нет. Опрос уходит участникам через час после тренировки, если они запустили бота.');
  const by: Record<string, number[]> = {};
  for (const x of r) (by[x.event_id] ??= []).push(Number(x.score));
  const ids = Object.keys(by);
  const evs = await db(`docs?collection=eq.events&id=in.(${quote(ids)})&select=id,data`);
  const em: Record<string, any> = {};
  if (Array.isArray(evs)) for (const e of evs) em[e.id] = e;
  const lines = ids
    .sort((a, b) => +new Date(em[b]?.data?.starts_at ?? 0) - +new Date(em[a]?.data?.starts_at ?? 0))
    .slice(0, 6)
    .map((id) => {
      const a = by[id];
      const avg = a.reduce((s, v) => s + v, 0) / a.length;
      return `${em[id] ? fmt(em[id].data.starts_at) + ' ' + em[id].data.title : id}\n⭐ ${avg.toFixed(1)} из 5, оценок: ${a.length}`;
    });
  return send('Оценки тренировок:\n\n' + lines.join('\n\n'));
}

// ---- участники бота ----
async function linkedChats(profileIds?: string[]): Promise<{ profile_id: string; chat_id: number }[]> {
  const q = profileIds ? `tg_participants?profile_id=in.(${profileIds.join(',')})&select=profile_id,chat_id` : 'tg_participants?select=profile_id,chat_id';
  const rows = await db(q);
  if (!Array.isArray(rows) || !rows.length) return [];
  const prof = await db(`profiles?id=in.(${rows.map((r) => r.profile_id).join(',')})&select=id,role`);
  const admins = new Set(Array.isArray(prof) ? prof.filter((p) => p.role === 'admin').map((p) => p.id) : []);
  return rows.filter((r) => !admins.has(r.profile_id)); // организаторам сообщения участников не шлём
}

async function linkParticipant(from: any, cid: string) {
  const uname = String(from?.username ?? '').toLowerCase();
  if (!uname) return null;
  const rows = await db(`profiles?telegram=ilike.${encodeURIComponent(uname)}&select=id,first_name,last_name,status,role`);
  const exact = Array.isArray(rows) ? rows.filter((x) => x.role !== 'admin' && (x.status === 'approved' || x.status === 'pending')) : [];
  const prof = exact[0] ?? null;
  if (!prof) return null;
  await upsert('tg_participants', { profile_id: prof.id, chat_id: Number(cid), username: uname });
  return prof;
}

function nextEvent(list: any[]) {
  const now = Date.now();
  return list.find((e) => new Date(e.data.starts_at).getTime() > now) ?? list[0] ?? null;
}

// Автоответы участникам: данные берутся из карточки ближайшего события
async function faq(txt: string): Promise<string | null> {
  const t = txt.toLowerCase();
  const list = await events();
  const e = nextEvent(list);
  if (!e) return /(запис|регистр|когда|расписани|тренировк)/.test(t) ? `Пока ближайших тренировок нет. Следи за анонсами, запись на сайте: ${SITE}` : null;
  const d = e.data;
  const head = `${d.title}, ${fmt(d.starts_at)}`;
  const place = `${d.venue_name ?? ''}${d.venue_address ? ', ' + d.venue_address : ''}${d.map_url ? '\n' + d.map_url : ''}`.trim();
  const bring = d.bring ? `Что взять: ${d.bring}` : '';
  if (/(что брать|что взять|взять|форм[ауы]|одежд|обув|с собой)/.test(t)) return `${head}\n${bring || 'Спортивную форму, сменную обувь и воду'}`;
  if (/ракетк/.test(t)) return `Ракетку можно взять в аренду за ${d.racket_price ?? 150} ₽, отметь это при записи на сайте. Своя есть: ничего доплачивать не нужно.`;
  if (/(цен|стоит|сколько|оплат|платить|руб|₽)/.test(t)) return `${head}\nТренировка: ${d.price_amount ?? ''} ₽${d.racket_price ? `, аренда ракетки +${d.racket_price} ₽` : ''}. Оплату принимает организатор, кнопка есть на странице события: ${SITE}`;
  if (/(отмен|не смогу|не приду|не получится|возврат)/.test(t)) {
    const hrs = Number(d.cancel_deadline_hours ?? 12);
    return `${head}\nБесплатная отмена до ${fmt(new Date(new Date(d.starts_at).getTime() - hrs * 3600e3).toISOString())} (за ${hrs} ч до начала). Отменить запись можно на странице события на сайте. Если уже позже, напиши мне вопрос, передам организатору.`;
  }
  if (/(тренер|кто ведёт|кто проводит|лиза)/.test(t)) return `${head}\nТренер: ${d.coach ?? 'Лиза'}`;
  if (/(запис|регистр|как попасть)/.test(t)) return `Записаться можно на сайте клуба: ${SITE}`;
  if (/(где|адрес|как добрат|куда|корт|место|локаци|карт)/.test(t)) return `${head}\n${place}`;
  if (/(когда|во сколько|врем|расписани|начал|ближайш)/.test(t)) {
    const up = list.filter((x) => new Date(x.data.starts_at).getTime() > Date.now()).slice(0, 3);
    return 'Ближайшие тренировки:\n' + (up.length ? up.map((x) => `• ${fmt(x.data.starts_at)} ${x.data.title}, ${x.data.venue_name ?? ''}`).join('\n') : 'пока нет') + `\nЗапись: ${SITE}`;
  }
  return null;
}

async function participantHandle(m: any, pid: string, cid: string) {
  const txt = String(m.text ?? '').trim();
  target = cid;
  if (!txt) return;
  if (txt.startsWith('/start') || txt.startsWith('/help')) {
    return send('Привет, ты подключён ✅ Это бот клуба Теннис Лаб 🎾\n\nЧто я умею:\n• напоминаю о тренировке накануне\n• после занятия спрошу, как всё прошло (оценка от 1 до 5)\n• отвечаю на вопросы: где, когда, что взять, сколько стоит, как отменить\n• передаю твой вопрос организатору, если сам не знаю ответа\n\nПросто напиши сообщение или жми кнопки внизу.', { reply_markup: PMENU });
  }
  if (txt.includes('Где и что взять')) return send((await faq('где')) + '\n\n' + ((await faq('что взять'))?.split('\n').slice(1).join('\n') ?? ''), { reply_markup: PMENU });
  if (txt.includes('Когда тренировка')) return send((await faq('когда')) ?? 'Пока ближайших тренировок нет', { reply_markup: PMENU });
  if (txt.includes('Написать организатору')) return send('Просто напиши вопрос обычным сообщением, я передам организатору, ответ придёт сюда.', { reply_markup: PMENU });
  const ans = await faq(txt);
  if (ans) return send(ans, { reply_markup: PMENU });
  const pr = await db(`profiles?id=eq.${pid}&select=first_name,last_name,telegram`);
  const p = Array.isArray(pr) ? pr[0] ?? {} : {};
  const r = await sendTo(owner, `💬 ${pname(p)}${p.telegram ? ' @' + p.telegram : ''}:\n${txt}\n\nОтветь на это сообщение, и я передам участнику.`);
  if (r?.ok) await setState(`fwd:${r.result.message_id}`, cid);
  return send('Передал организатору, ответ придёт сюда.', { reply_markup: PMENU });
}

// ---- рассылка организатора ----
async function sendCmd(text: string) {
  const body = text.trim();
  if (body.length < 3) return send('Напиши текст после команды, например:\n/send Завтра тренировка в 17:00, жду всех!');
  await setState(`bc:${actor}`, body);
  const all = await linkedChats();
  const list = (await events()).filter((e) => new Date(e.data.starts_at).getTime() > Date.now()).slice(0, 4);
  const kb: any[] = [[{ text: `Всем, кто запустил бота (${all.length})`, callback_data: 'bc:a' }]];
  for (let i = 0; i < list.length; i++) {
    const su = await db(`signups?event_id=eq.${encodeURIComponent(list[i].id)}&status=eq.going&select=user_id`);
    const n = Array.isArray(su) ? (await linkedChats(su.map((s) => s.user_id).length ? su.map((s) => s.user_id) : ['00000000-0000-0000-0000-000000000000'])).length : 0;
    kb.push([{ text: `Записанным: ${fmt(list[i].data.starts_at)} (${n})`, callback_data: `bc:e:${i}` }]);
  }
  kb.push([{ text: 'Отмена', callback_data: 'bc:n' }]);
  return send(`Текст рассылки:\n\n${body}\n\nКому отправить? Получат только те, кто запустил бота.`, { reply_markup: { inline_keyboard: kb } });
}

async function broadcast(mode: string, idx: number) {
  const body = await getState(`bc:${actor}`);
  if (!body) return send('Текст рассылки потерялся, отправь /send ещё раз');
  await delState(`bc:${actor}`);
  let chats: { profile_id: string; chat_id: number }[] = [];
  if (mode === 'a') chats = await linkedChats();
  else {
    const list = (await events()).filter((e) => new Date(e.data.starts_at).getTime() > Date.now()).slice(0, 4);
    const e = list[idx];
    if (!e) return send('Событие не найдено');
    const su = await db(`signups?event_id=eq.${encodeURIComponent(e.id)}&status=eq.going&select=user_id`);
    if (Array.isArray(su) && su.length) chats = await linkedChats(su.map((s) => s.user_id));
  }
  let ok = 0;
  for (const c of chats) { const r = await sendTo(c.chat_id, body); if (r?.ok) ok++; }
  return send(`Отправлено: ${ok} из ${chats.length} ✅`);
}

// ---- копия уведомлений сайта участникам, запустившим бота ----
async function mirror() {
  const last = await getState('notif_last');
  if (last === null) {
    const r = await db('notifications?select=id&order=id.desc&limit=1');
    await setState('notif_last', String(Array.isArray(r) && r[0] ? r[0].id : 0));
    return;
  }
  const rows = await db(`notifications?id=gt.${Number(last)}&select=id,user_id,kind,title,body,link&order=id.asc&limit=50`);
  if (!Array.isArray(rows) || !rows.length) return;
  await setState('notif_last', String(rows[rows.length - 1].id)); // сначала фиксируем, чтобы не отправить дважды
  const uids = [...new Set(rows.map((r) => r.user_id))];
  const chats = await linkedChats(uids);
  const cm: Record<string, number> = {};
  for (const c of chats) cm[c.profile_id] = c.chat_id;
  for (const r of rows) {
    if (String(r.kind).startsWith('admin') || !cm[r.user_id]) continue;
    await sendTo(cm[r.user_id], `${r.title}${r.body ? '\n' + r.body : ''}${r.link ? '\n' + SITE + r.link : ''}`);
  }
}

// ---- опрос после тренировки ----
async function survey(e: any) {
  const su = await db(`signups?event_id=eq.${encodeURIComponent(e.id)}&status=eq.going&attendance=neq.no_show&select=user_id`);
  const chats = Array.isArray(su) && su.length ? await linkedChats(su.map((s) => s.user_id)) : [];
  for (const c of chats) {
    await sendTo(c.chat_id, `Как тебе тренировка «${e.data.title}»? Оцени от 1 до 5, это поможет нам стать лучше.`, {
      reply_markup: { inline_keyboard: [[1, 2, 3, 4, 5].map((n) => ({ text: '⭐'.repeat(n > 3 ? 1 : 1) + n, callback_data: `sv:${e.id}:${n}`.slice(0, 64) }))] },
    });
  }
  return chats.length;
}

async function rate(cq: any, pid: string) {
  const [, eid, n] = String(cq.data).split(':');
  const score = Number(n);
  if (!eid || !(score >= 1 && score <= 5)) return;
  await upsert('tg_ratings', { event_id: eid, user_id: pid, score });
  await api('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: `Спасибо за оценку: ${score} из 5 🙌` });
  if (score <= 2) {
    const [pr, ev] = [await db(`profiles?id=eq.${pid}&select=first_name,last_name,telegram`), await db(`docs?collection=eq.events&id=eq.${encodeURIComponent(eid)}&select=data`)];
    const p = Array.isArray(pr) ? pr[0] ?? {} : {};
    await sendTo(owner, `⚠️ Низкая оценка ${score}/5: ${Array.isArray(ev) && ev[0] ? ev[0].data.title : eid}\nОт ${pname(p)}${p.telegram ? ' @' + p.telegram : ''}. Можно написать участнику и узнать, что не так.`);
  }
}

// ---- недельный отчёт по воскресеньям ----
async function weekly(nowMs: number) {
  const loc = new Date(nowMs + 5 * 36e5);
  if (loc.getUTCDay() !== 0 || loc.getUTCHours() < 18) return;
  const key = `wk:${loc.toISOString().slice(0, 10)}`;
  if (await getState(key)) return;
  await setState(key, '1');
  const since = nowMs - 7 * 864e5;
  const all = await db('docs?collection=eq.events&deleted=eq.false&select=id,data');
  const evs = (Array.isArray(all) ? all : []).filter((e) => {
    const t = new Date(e.data?.starts_at ?? 0).getTime();
    return t >= since && t <= nowMs && (e.data.status ?? 'scheduled') !== 'cancelled';
  });
  let going = 0, att = 0, miss = 0, late = 0, money = 0, fill = 0, rsum = 0, rn = 0;
  if (evs.length) {
    const ids = evs.map((e) => e.id);
    const su = await db(`signups?event_id=in.(${quote(ids)})&select=event_id,status,attendance,late_cancel,amount,paid`);
    const rt = await db(`tg_ratings?event_id=in.(${quote(ids)})&select=score`);
    if (Array.isArray(rt)) for (const r of rt) { rsum += Number(r.score); rn++; }
    for (const e of evs) {
      const s = Array.isArray(su) ? su.filter((x) => x.event_id === e.id) : [];
      const g = s.filter((x) => x.status === 'going');
      going += g.length;
      fill += Math.min(1, g.length / Math.max(1, Number(e.data.capacity ?? 1)));
      att += g.filter((x) => x.attendance === 'attended').length;
      miss += g.filter((x) => x.attendance === 'no_show').length;
      money += g.filter((x) => x.paid).reduce((a, x) => a + Number(x.amount ?? 0), 0);
      late += s.filter((x) => x.late_cancel).length;
    }
  }
  const prof = await db('profiles?select=status,decided_at,created_at&status=in.(approved,pending)&limit=5000');
  const ok = Array.isArray(prof) ? prof.filter((p) => p.status === 'approved') : [];
  const new7 = ok.filter((p) => new Date(p.decided_at ?? p.created_at).getTime() > since).length;
  const pend = Array.isArray(prof) ? prof.length - ok.length : 0;
  target = owner;
  canEdit = false;
  await send(`📅 Итоги недели\n\nУчастников в клубе: ${ok.length} (новых: ${new7}), заявок ждёт: ${pend}\nТренировок: ${evs.length}, записей: ${going}${evs.length ? `, заполнение ${Math.round((fill / evs.length) * 100)}%` : ''}\nПришли: ${att}, не пришли: ${miss}, поздних отмен: ${late}\nОплачено: ${money} ₽\n${rn ? `Оценка тренировок: ${(rsum / rn).toFixed(1)} из 5 (${rn} шт.)` : 'Оценок пока нет'}`);
}

// ---- автоматика раз в минуту: недобор, напоминания, опрос, отчёт, копия уведомлений ----
async function tick() {
  try { await mirror(); } catch (e) { console.error('mirror', String(e)); }
  const now = Date.now();
  try { await weekly(now); } catch (e) { console.error('weekly', String(e)); }
  const list = await events();
  const soon = list.filter((e) => { const hrs = (new Date(e.data.starts_at).getTime() - now) / 36e5; return hrs > 0 && hrs <= 24; });
  const ended = list.filter((e) => {
    const end = new Date(e.data.ends_at ?? new Date(e.data.starts_at).getTime() + 3600e3).getTime();
    return now > end + 30 * 60e3 && now < end + 24 * 36e5;
  });
  if (!soon.length && !ended.length) return;
  const keys = [...soon.flatMap((e) => [`low:${e.id}`, `rem:${e.id}`, `prm:${e.id}`]), ...ended.map((e) => `svy:${e.id}`)];
  const done = await db(`tg_state?key=in.(${quote(keys)})&select=key`);
  const seen = new Set(Array.isArray(done) ? done.map((d) => d.key) : []);
  const counts = await db('event_counts?select=event_id,going');
  const c: Record<string, number> = {};
  if (Array.isArray(counts)) for (const x of counts) c[x.event_id] = Number(x.going);
  target = owner;
  canEdit = false;
  for (const e of soon) {
    const hrs = (new Date(e.data.starts_at).getTime() - now) / 36e5;
    const going = c[e.id] ?? 0;
    if (going < MIN_PEOPLE && !seen.has(`low:${e.id}`)) {
      await setState(`low:${e.id}`, '1');
      await send(`⚠️ Недобор: ${e.data.title}, ${fmt(e.data.starts_at)}\nЗаписано ${going} из ${e.data.capacity}. Ниже ${MIN_PEOPLE} человек тренировка уходит в минус, пора позвать людей.`);
    }
    if (hrs <= 2 && !seen.has(`rem:${e.id}`)) {
      await setState(`rem:${e.id}`, '1');
      const v = await rosterView(e.id, false);
      await send(`⏰ Скоро тренировка\n\n${v.text}`);
      hideMoney = true;
      const vc = await rosterView(e.id, true);
      hideMoney = false;
      for (const cc of await coachChats()) await sendTo(cc, `⏰ Скоро тренировка\n\n${vc.text}`, vc.kb.length ? { reply_markup: { inline_keyboard: vc.kb } } : {});
    }
    if (hrs > 3 && !seen.has(`prm:${e.id}`)) { // напоминание записанным участникам
      await setState(`prm:${e.id}`, '1');
      const su = await db(`signups?event_id=eq.${encodeURIComponent(e.id)}&status=eq.going&select=user_id`);
      const chats = Array.isArray(su) && su.length ? await linkedChats(su.map((s) => s.user_id)) : [];
      const d = e.data;
      const hrsC = Number(d.cancel_deadline_hours ?? 12);
      const until = fmt(new Date(new Date(d.starts_at).getTime() - hrsC * 3600e3).toISOString());
      const txt = `Напоминаем: ${d.title}, ${fmt(d.starts_at)}\n${d.venue_name ?? ''}${d.venue_address ? ', ' + d.venue_address : ''}${d.map_url ? '\n' + d.map_url : ''}\n${d.bring ? 'Что взять: ' + d.bring + '\n' : ''}Бесплатная отмена до ${until}.`;
      for (const ch of chats) await sendTo(ch.chat_id, txt);
    }
  }
  for (const e of ended) {
    if (seen.has(`svy:${e.id}`)) continue;
    await setState(`svy:${e.id}`, '1');
    const n = await survey(e);
    await send(`Опрос после «${e.data.title}» отправлен участникам: ${n}. Результаты: /otzyvy`);
  }
}

async function staff(): Promise<Record<string, string>> {
  const r = await db('tg_users?select=chat_id,role');
  const m: Record<string, string> = {};
  if (Array.isArray(r)) for (const x of r) m[String(x.chat_id)] = ['coach', 'admin', 'deputy'].includes(x.role) ? x.role : 'viewer';
  return m;
}
async function coachChats(): Promise<string[]> {
  const m = await staff();
  return Object.keys(m).filter((k) => m[k] === 'coach');
}

async function participantOf(cid: string): Promise<string | null> {
  const r = await db(`tg_participants?chat_id=eq.${cid}&select=profile_id`);
  return Array.isArray(r) && r[0] ? String(r[0].profile_id) : null;
}

async function handle(u: any) {
  if (u.callback_query) {
    const cq = u.callback_query;
    const from = String(cq.from?.id);
    const isOwner = from === owner;
    target = from;
    actor = from;
    const roles = await staff();
    power = isOwner || roles[from] === 'admin';
    canEdit = power;
    isCoach = !isOwner && roles[from] === 'coach';
    isDeputy = !isOwner && roles[from] === 'deputy';
    hideMoney = isCoach || isDeputy;
    const d = String(cq.data);
    if (!isOwner && d.startsWith('sv:')) {
      const pid = await participantOf(from);
      if (!pid) return;
      await api('answerCallbackQuery', { callback_query_id: cq.id });
      return rate(cq, pid);
    }
    if (!isOwner && !roles[from]) return;
    await api('answerCallbackQuery', { callback_query_id: cq.id });
    const onlyOwner = () => api('sendMessage', { chat_id: from, text: 'Это действие доступно только организатору' });
    if (d.startsWith('ev:')) await roster(d.slice(3));
    else if (d.startsWith('ap:')) { if (power) await approve(d.slice(3)); else await onlyOwner(); }
    else if (d.startsWith('at:')) { if (power || isCoach) { const [, sid, val] = d.split(':'); await mark(sid, val, cq.message?.message_id); } else await onlyOwner(); }
    else if (d.startsWith('csv:')) { if (power) await csv(d.slice(4)); else await onlyOwner(); }
    else if (d.startsWith('bc:')) {
      if (!power) return onlyOwner();
      const [, mode, idx] = d.split(':');
      if (mode === 'n') { await delState(`bc:${actor}`); await send('Рассылка отменена'); } else await broadcast(mode, Number(idx ?? 0));
    } else if (d.startsWith('rj:')) {
      if (!power) return onlyOwner();
      await setState(`rej:${actor}`, d.slice(3));
      await send('Напиши причину отказа одним сообщением. Участник увидит её на сайте. Чтобы передумать, отправь /cancel');
    } else if (/^g[rcad]:/.test(d) && isOwner) {
      const [, id, nm] = d.split(':');
      const role = ({ r: 'viewer', c: 'coach', a: 'admin', d: 'deputy' } as Record<string, string>)[d[1]];
      await upsert('tg_users', { chat_id: Number(id), name: nm ?? '', role });
      const label: Record<string, string> = { viewer: 'просмотр', coach: 'тренер', admin: 'полный доступ', deputy: 'зам (отзывы и составы)' };
      await send(`Роль выдана: ${nm || id}, ${label[role]} ✅`);
      const hello: Record<string, string> = {
        viewer: 'Доступ открыт, можно пользоваться кнопками внизу 👇',
        coach: 'Привет! Ты в боте как тренер. Кнопка «🎾 Тренировки»: состав, у кого нужна ракетка, отметка пришедших. За 2 часа до тренировки пришлю состав сам.',
        admin: 'Привет! У тебя полный доступ к боту: заявки, тренировки, статистика, поиск, рассылка. Кнопки внизу 👇',
        deputy: 'Привет! Ты в боте как зам. «🎾 Тренировки»: кто идёт и кому нужна ракетка (без оплат). «⭐ Отзывы»: оценки после тренировок.',
      };
      await api('sendMessage', { chat_id: id, text: hello[role], reply_markup: role === 'coach' ? CMENU : role === 'deputy' ? DMENU : MENU });
    }
    return;
  }
  const m = u.message;
  if (!m) return;
  const cid = String(m.chat?.id);
  const isOwner = cid === owner;
  target = cid;
  actor = cid;
  const roles = await staff();
  power = isOwner || roles[cid] === 'admin';
  canEdit = power;
  isCoach = !isOwner && roles[cid] === 'coach';
  isDeputy = !isOwner && roles[cid] === 'deputy';
  hideMoney = isCoach || isDeputy;
  if (!isOwner && !roles[cid]) {
    if (m.chat?.type !== 'private') return;
    const pid = await participantOf(cid);
    if (pid) return participantHandle(m, pid, cid);
    const un = String(m.from?.username ?? '').toLowerCase();
    if (COACHES.includes(un)) { // тренер из списка организатора получает роль сразу
      const who = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || un;
      await upsert('tg_users', { chat_id: Number(cid), name: who, role: 'coach' });
      await sendTo(owner, `🎓 Тренер @${un} подключился к боту.`);
      await send('Привет! Ты в боте как тренер 🎾 Кнопка «Тренировки»: состав, у кого нужна ракетка, отметка пришедших. За 2 часа до тренировки пришлю состав сам.', { reply_markup: CMENU });
      return;
    }
    if (DEPUTIES.includes(un)) { // зам из списка организатора: отзывы и составы без денег
      const who = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || un;
      await upsert('tg_users', { chat_id: Number(cid), name: who, role: 'deputy' });
      await sendTo(owner, `🧑‍💼 Зам @${un} подключилась к боту.`);
      await send('Привет! Ты в боте как зам. «🎾 Тренировки»: кто идёт и кому нужна ракетка (без оплат). «⭐ Отзывы»: оценки после тренировок.', { reply_markup: DMENU });
      return;
    }
    const prof = await linkParticipant(m.from, cid); // участник нажал Start: связываем по нику Telegram
    if (prof) return participantHandle({ ...m, text: '/start' }, prof.id, cid);
    const t0 = String(m.text ?? '').trim();
    if (t0.toLowerCase().startsWith('/access')) { // тренер или помощник просит доступ
      const who = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || 'Без имени';
      await api('sendMessage', { chat_id: cid, text: 'Запрос отправлен организатору, подожди подтверждения 🙌' });
      target = owner;
      await send(`${who}${m.from?.username ? ' @' + m.from.username : ''} просит доступ к боту. Кто это?`, {
        reply_markup: { inline_keyboard: [[{ text: '🎓 Тренер', callback_data: `gc:${cid}:${who}`.slice(0, 64) }, { text: '🧑‍💼 Зам', callback_data: `gd:${cid}:${who}`.slice(0, 64) }], [{ text: '👀 Просмотр', callback_data: `gr:${cid}:${who}`.slice(0, 64) }, { text: '🔑 Полный доступ', callback_data: `ga:${cid}:${who}`.slice(0, 64) }]] } });
      return;
    }
    // гость, которого нет в клубе по нику: приветствие и общие ответы без доступа к данным
    if (t0.startsWith('/start') || !t0 || t0.startsWith('/help')) {
      return send(WELCOME_GUEST, { reply_markup: PMENU });
    }
    if (t0.includes('Где и что взять')) return send((await faq('где')) + '\n\n' + ((await faq('что взять'))?.split('\n').slice(1).join('\n') ?? ''), { reply_markup: PMENU });
    if (t0.includes('Когда тренировка')) return send((await faq('когда')) ?? 'Пока ближайших тренировок нет', { reply_markup: PMENU });
    const gans = await faq(t0);
    if (gans) return send(gans, { reply_markup: PMENU });
    return send('Не нашёл твой ник Telegram в профиле на сайте, поэтому не могу передать вопрос организатору. Добавь ник в профиль (' + SITE + ') и нажми /start ещё раз. Если ты тренер или помогаешь организатору, отправь /access.', { reply_markup: PMENU });
  }
  const txt = String(m.text ?? '');
  const cmd = txt.split(/[\s@]/)[0].toLowerCase();
  // организатор отвечает на вопрос участника: пересылаем ответ
  if (isOwner && m.reply_to_message?.message_id) {
    const to = await getState(`fwd:${m.reply_to_message.message_id}`);
    if (to) { await sendTo(to, `Ответ организатора:\n${txt}`); return send('Передал ✅'); }
  }
  // организатор в процессе отказа: следующее сообщение это причина
  if (power) {
    const pending = await getState(`rej:${actor}`);
    if (pending) {
      const isCmd = txt.startsWith('/') || MENU_TEXTS.some((t) => txt.includes(t));
      if (cmd === '/cancel') { await delState(`rej:${actor}`); return send('Ок, отказ отменён'); }
      if (!isCmd && txt.trim()) {
        await delState(`rej:${actor}`);
        const r = await rpc('tg_reject', { p_user: pending, p_comment: txt });
        return send(typeof r === 'string' ? r : 'Не получилось отклонить, открой сайт');
      }
      await delState(`rej:${actor}`); // нажал другую команду: забываем отказ
    }
  }
  if (isDeputy) {
    if (cmd === '/treni' || txt.includes('Тренировки')) return treni();
    if (cmd === '/otzyvy' || txt.includes('Отзывы')) return otzyvy();
    return send('Доступно: «🎾 Тренировки» и «⭐ Отзывы».', { reply_markup: DMENU });
  }
  if (isCoach) {
    if (cmd === '/treni' || txt.includes('Тренировки')) return treni();
    return send('Я покажу составы тренировок: нажми «🎾 Тренировки». Ответ организатору: просто напиши ему в личку.', { reply_markup: CMENU });
  }
  if (cmd === '/uvedy' || txt.includes('Уведомления')) return uvedy();
  if (cmd === '/zayavki' || txt.includes('Заявки')) return zayavki();
  if (cmd === '/treni' || txt.includes('Тренировки')) return treni();
  if (cmd === '/stat' || txt.includes('Статистика')) return stat();
  if (cmd === '/otzyvy' || txt.includes('Отзывы')) return otzyvy();
  if (cmd === '/send') { if (!power) return send('Рассылку может делать только организатор'); return sendCmd(txt.replace(/^\/send(@\S+)?\s*/i, '')); }
  if (cmd === '/find') return find(txt.replace(/^\/find(@\S+)?\s*/i, ''));
  if (/^(найти|find)\s/i.test(txt)) return find(txt.replace(/^(найти|find)\s+/i, ''));
  return send(HELP, { reply_markup: MENU });
}

const AVATAR = 'https://raw.githubusercontent.com/Artem670/hse-tennis/tg-bot-functions/supabase/functions/tg-bot/avatar.png';
async function setupProfile() {
  if (await getState('prof_v2')) return;
  await setState('prof_v2', '1');
  const r: Record<string, unknown> = {};
  r.name = (await api('setMyName', { name: 'Теннис Лаб' })).ok;
  r.about = (await api('setMyShortDescription', { short_description: 'Тренировки, напоминания и отзывы теннисного клуба ВШЭ Пермь 🎾' })).ok;
  r.desc = (await api('setMyDescription', { description: 'Теннис Лаб: студенческий теннисный клуб НИУ ВШЭ Пермь 🎾\n\nНапоминаю о тренировках, отвечаю на вопросы (где, когда, что взять, сколько стоит) и собираю отзывы после занятий.\n\nНажми Start. Чтобы я тебя узнал, в профиле на сайте должен быть указан твой ник Telegram.\n\nЗапись на тренировки: ' + SITE })).ok;
  try {
    const img = await (await fetch(AVATAR)).blob();
    const fd = new FormData();
    fd.append('photo', JSON.stringify({ type: 'static', photo: 'attach://pic' }));
    fd.append('pic', img, 'avatar.png');
    const pr = await (await fetch(`https://api.telegram.org/bot${token}/setMyProfilePhoto`, { method: 'POST', body: fd })).json();
    r.photo = pr.ok ? true : String(pr.description);
  } catch (e) { r.photo = String(e); }
  await sendTo(owner, 'Профиль бота обновлён: ' + JSON.stringify(r));
}

const AVATAR_NY = 'https://raw.githubusercontent.com/Artem670/hse-tennis/tg-bot-functions/supabase/functions/tg-bot/avatar-ny.png';
async function setupAvatarNy() {
  if (await getState('ava_ny1')) return;
  await setState('ava_ny1', '1');
  let res: unknown = false;
  try {
    const img = await (await fetch(AVATAR_NY)).blob();
    const fd = new FormData();
    fd.append('photo', JSON.stringify({ type: 'static', photo: 'attach://pic' }));
    fd.append('pic', img, 'avatar-ny.png');
    const pr = await (await fetch(`https://api.telegram.org/bot${token}/setMyProfilePhoto`, { method: 'POST', body: fd })).json();
    res = pr.ok ? true : String(pr.description);
  } catch (e) { res = String(e); }
  await sendTo(owner, 'Новогодняя аватарка бота: ' + JSON.stringify(res));
}

Deno.serve(async () => {
  if (!token || !owner) return new Response('no telegram secrets', { status: 500 });
  try { await setupProfile(); } catch (e) { console.error('profile', String(e)); }
  try { await setupAvatarNy(); } catch (e) { console.error('avatar', String(e)); }
  await api('setMyCommands', { commands: [
    { command: 'zayavki', description: 'Заявки в клуб' }, { command: 'treni', description: 'Тренировки, состав, посещаемость' },
    { command: 'find', description: 'Найти участника' }, { command: 'send', description: 'Рассылка участникам бота' },
    { command: 'otzyvy', description: 'Оценки тренировок' }, { command: 'stat', description: 'Сводка по клубу' },
    { command: 'uvedy', description: 'Последние уведомления' } ] });
  try { await tick(); } catch (e) { console.error('tick', String(e)); }
  const end = Date.now() + 50_000;
  let offset = 0;
  let n = 0;
  while (Date.now() < end) {
    const wait = Math.max(1, Math.min(20, Math.floor((end - Date.now()) / 1000)));
    const r = await api('getUpdates', { offset: offset || undefined, timeout: wait, allowed_updates: ['message', 'callback_query'] });
    if (!r.ok) { console.error('getUpdates', JSON.stringify(r)); break; }
    for (const u of r.result) {
      offset = u.update_id + 1;
      n++;
      try { await handle(u); } catch (e) { console.error('handle', String(e)); }
    }
  }
  if (offset) await api('getUpdates', { offset, timeout: 0 }); // подтвердить обработанные
  return new Response(`handled ${n}`);
});
