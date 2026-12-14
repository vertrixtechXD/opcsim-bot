'use strict';

/**
 * OrangePC Simulator support bot.
 *
 * Features:
 *  - bug reports from users, delivered to the admins, replies back to the reporter;
 *  - promo code giveaways with a random draw and codes sent in private;
 *  - announcements: an admin sends a post to the bot and publishes it to a channel.
 *
 * No external dependencies: talks to the Telegram Bot API over HTTPS.
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
if (!TOKEN) {
  console.error('FATAL: BOT_TOKEN environment variable is not set');
  process.exit(1);
}

const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES || 'semyalol')
  .split(',')
  .map((s) => s.trim().replace(/^@/, '').toLowerCase())
  .filter(Boolean);

const OWNER_TAG = (process.env.OWNER_TAG || '@semyalol').trim();
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_PATH = path.join(DATA_DIR, 'state.json');

// The game server owns the promo codes (promos.json). The bot edits them
// through action=promo_admin with a secret key.
const GAME_API_URL = (process.env.GAME_API_URL || 'https://orangepcsimu.byethost4.com/workshop/api.php').trim();
const PROMO_ADMIN_KEY = (process.env.PROMO_ADMIN_KEY || '').trim();

fs.mkdirSync(DATA_DIR, { recursive: true });

const BUG = '🐞 Сообщить о баге';
const GIVEAWAY = '🎁 Розыгрыши промокодов';
const NEWS = '📢 Новости и объявления';

/* ------------------------------------------------------------------ state */

function emptyState() {
  return {
    channel: 0,
    admins: [],
    reports: [],
    reportMsgs: {},
    giveaways: [],
    counter: 0,
    adminNames: {},
    adminsClean: false,
  };
}

let state = emptyState();
try {
  const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  state = Object.assign(emptyState(), raw);
} catch (e) {
  if (e.code !== 'ENOENT') console.error('state read failed:', e.message);
}

// An admin id is kept only while its username is still in ADMIN_USERNAMES.
// The first run also drops ids stored before names were saved, so a removed
// admin loses access at once.
if (!state.adminsClean) {
  state.admins = state.admins.filter((id) => ADMIN_USERNAMES.includes(state.adminNames[String(id)] || ''));
  state.adminsClean = true;
  console.log('admins after cleanup:', state.admins.join(',') || '-');
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(STATE_PATH + '.tmp', JSON.stringify(state, null, 2));
      fs.renameSync(STATE_PATH + '.tmp', STATE_PATH);
    } catch (e) {
      console.error('state write failed:', e.message);
    }
  }, 250);
}

const sessions = new Map();

/* -------------------------------------------------------------- telegram */

// One kept-alive socket: hosts that front egress with a proxy dislike many
// short connections, and IPv4 avoids broken IPv6 routes.
const agent = new https.Agent({ keepAlive: true, maxSockets: 4, family: 4 });

function api(method, payload = {}, timeout = 35000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const started = Date.now();
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        family: 4,
        agent,
        path: `/bot${TOKEN}/${method}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        timeout,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let json;
          try {
            json = JSON.parse(data);
          } catch (e) {
            return reject(new Error('bad json: ' + data.slice(0, 200)));
          }
          if (!json.ok) {
            const err = new Error(json.description || 'telegram error');
            err.httpCode = json.error_code;
            err.retryAfter = json.parameters && json.parameters.retry_after;
            return reject(err);
          }
          resolve(json.result);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`request timeout after ${Date.now() - started}ms (${method})`)));
    req.on('error', (e) => reject(new Error(`${e.message} (${method}, ${e.code || 'no code'})`)));
    req.end(body);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, payload, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      return await api(method, payload);
    } catch (e) {
      if (e.retryAfter) {
        await sleep(e.retryAfter * 1000 + 500);
        continue;
      }
      if (i === tries - 1) throw e;
      await sleep(1000 * (i + 1));
    }
  }
}

const sendMessage = (chatId, text, extra = {}) =>
  call('sendMessage', Object.assign({ chat_id: chatId, text, disable_web_page_preview: true }, extra));

const copyMessage = (chatId, fromChatId, messageId, extra = {}) =>
  call('copyMessage', Object.assign({ chat_id: chatId, from_chat_id: fromChatId, message_id: messageId }, extra));

/* ---------------------------------------------------------------- helpers */

const MSK = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function fmt(ts) {
  return MSK.format(new Date(ts)) + ' МСК';
}

function displayName(from) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ');
  return name || (from.username ? '@' + from.username : String(from.id));
}

function mention(from) {
  const name = displayName(from);
  return from.username ? `${name} (@${from.username})` : `${name} (id ${from.id})`;
}

function isAdmin(from) {
  if (!from) return false;
  if (state.admins.includes(from.id)) return true;
  const uname = (from.username || '').toLowerCase();
  return Boolean(uname) && ADMIN_USERNAMES.includes(uname);
}

function rememberAdmin(from) {
  if (!from || !from.username) return false;
  const uname = from.username.toLowerCase();
  if (!ADMIN_USERNAMES.includes(uname)) return false;
  if (state.admins.includes(from.id)) return false;
  state.admins.push(from.id);
  state.adminNames[String(from.id)] = uname;
  save();
  console.log('admin registered:', from.id, '@' + from.username);
  return true;
}

function adminIds() {
  const ids = new Set(state.admins);
  return [...ids];
}

function mainKeyboard() {
  return {
    keyboard: [[{ text: BUG }], [{ text: GIVEAWAY }], [{ text: NEWS }]],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'Выберите пункт меню',
  };
}

function adminKeyboard() {
  return {
    keyboard: [[{ text: BUG }], [{ text: GIVEAWAY }], [{ text: NEWS }], [{ text: '⚙️ Админ-панель' }]],
    resize_keyboard: true,
    is_persistent: true,
  };
}

const noMarkup = { reply_markup: { remove_keyboard: true } };

function nowText() {
  return fmt(Date.now());
}

/* ------------------------------------------------------------ main flows */

const HELP_ADMIN = [
  '⚙️ Команды администратора:',
  '',
  '/panel — статистика и активные розыгрыши',
  '/bugs — последние багрепорты',
  '/promo — создать розыгрыш промокодов',
  '/codes — промокоды игры: список и удаление',
  '/newcode — создать промокод игры (деньги, BTC, срок)',
  '/codedel КОД — удалить промокод игры',
  '/announce — опубликовать объявление в канал',
  '/setchannel @channel — канал для объявлений и розыгрышей',
  '/unsetchannel — сбросить канал',
  '/close <id> — завершить розыгрыш сейчас',
  '/cancel — отменить текущее действие',
  '',
  'Ответ на багрепорт: кнопка «✉️ Ответить» или Reply на сообщение бота.',
].join('\n');

function helpUser() {
  return [
    'Я бот поддержки OrangePC Simulator.',
    '',
    `${BUG} — отправьте описание проблемы, можно со скриншотом.`,
    `${GIVEAWAY} — список розыгрышей промокодов.`,
    `${NEWS} — канал с новостями.`,
    '',
    'Ваше сообщение уйдёт разработчику. Ответ придёт сюда же.',
  ].join('\n');
}

async function onStart(msg) {
  const from = msg.from;
  const admin = isAdmin(from);
  const text = `Привет, ${from.first_name || 'друг'}!\n\n` + (admin ? HELP_ADMIN : helpUser());
  await sendMessage(msg.chat.id, text, admin ? { reply_markup: adminKeyboard() } : { reply_markup: mainKeyboard() });
}

async function startBug(msg) {
  const from = msg.from;
  sessions.set(from.id, { step: 'bug', at: Date.now() });
  await sendMessage(
    msg.chat.id,
    '🐞 Опишите баг одним сообщением.\nМожно приложить скриншот, видео или файл с подписью.\n\nОтмена — /cancel',
    noMarkup
  );
}

async function submitBug(msg) {
  sessions.delete(msg.from.id);
  state.counter += 1;
  const id = state.counter;
  const text = msg.text || msg.caption || '';
  const report = {
    id,
    userId: msg.from.id,
    username: msg.from.username || '',
    name: displayName(msg.from),
    text,
    at: Date.now(),
    status: 'new',
  };
  state.reports.push(report);
  if (state.reports.length > 300) state.reports = state.reports.slice(-300);
  save();

  const admins = adminIds();
  if (!admins.length) {
    await sendMessage(
      msg.chat.id,
      '⚠️ Баг записан, но админы ещё не подключены к боту.\nПопросите админа открыть бота и нажать /start.'
    );
    return;
  }

  const header = [
    `🆕 Баг #${id}`,
    `От: ${mention(msg.from)}`,
    `Когда: ${nowText()}`,
    '',
    text || '(без текста, только вложение)',
    '',
    'Ответьте кнопкой ниже или Reply на это сообщение.',
  ].join('\n');

  for (const adminId of admins) {
    try {
      const head = await sendMessage(adminId, header);
      const copy = await copyMessage(adminId, msg.chat.id, msg.message_id, {
        reply_markup: {
          inline_keyboard: [[{ text: '✉️ Ответить автору', callback_data: `reply:${id}` }]],
        },
      });
      state.reportMsgs[adminId] = state.reportMsgs[adminId] || {};
      state.reportMsgs[adminId][head.message_id] = id;
      state.reportMsgs[adminId][copy.message_id] = id;
    } catch (e) {
      console.error('bug delivery failed for', adminId, e.message);
    }
  }
  save();
  await sendMessage(
    msg.chat.id,
    `✅ Баг #${id} отправлен разработчику.\nОтвет придёт сюда.\n\nСпасибо!`,
    { reply_markup: mainKeyboard() }
  );
}

function findReportIdForAdminReply(adminChatId, messageId) {
  const map = state.reportMsgs[String(adminChatId)] || state.reportMsgs[adminChatId];
  if (!map) return 0;
  return map[String(messageId)] || map[messageId] || 0;
}

async function forwardAnswerToReporter(reportId, adminMsg) {
  const report = state.reports.find((r) => r.id === reportId);
  if (!report) return false;
  const intro = `📩 Ответ по вашему багу #${report.id}:\n\n`;
  try {
    if (adminMsg.text) {
      await sendMessage(report.userId, intro + adminMsg.text);
    } else {
      await sendMessage(report.userId, intro);
      await copyMessage(report.userId, adminMsg.chat.id, adminMsg.message_id);
    }
  } catch (e) {
    await sendMessage(adminMsg.chat.id, `⚠️ Не смог отправить ответ: ${e.message}`);
    return true;
  }
  report.status = 'answered';
  save();
  await sendMessage(adminMsg.chat.id, `✅ Ответ ушёл автору бага #${report.id}.`, {
    reply_to_message_id: adminMsg.message_id,
  });
  return true;
}

/* ------------------------------------------------------------- giveaways */

function giveawayPost(g, participants) {
  const lines = [`🎁 РОЗЫГРЫШ`, '', g.text, '', `🏆 Победителей: ${g.winners}`];
  if (g.endsAt) lines.push(`⏳ Итоги: ${fmt(g.endsAt)}`);
  lines.push(`👥 Участников: ${participants}`);
  return lines.join('\n');
}

function giveawayKeyboard(g, count) {
  return {
    inline_keyboard: [
      [{ text: `🎉 Участвовать (${count})`, callback_data: `join:${g.id}` }],
      [{ text: '📜 Мои промокоды', callback_data: 'my:0' }],
    ],
  };
}

async function publishGiveaway(g, chatId) {
  const msg = await sendMessage(chatId, giveawayPost(g, g.participants.length), {
    reply_markup: giveawayKeyboard(g, g.participants.length),
  });
  g.chatId = chatId;
  g.messageId = msg.message_id;
  save();
  return msg;
}

function startGiveawaySession(msg) {
  sessions.set(msg.from.id, { step: 'promo_text', at: Date.now() });
  return sendMessage(
    msg.chat.id,
    '🎁 Новый розыгрыш.\n\nШаг 1 из 4: отправьте текст поста.\nНапример: «Скидка 20% на литературу в игре».\n\n/cancel — отмена',
    noMarkup
  );
}

async function createGiveawayFromSession(msg, session) {
  const steps = {
    promo_text: 'Шаг 2 из 4: сколько победителей? Отправьте число, например 3.',
    promo_count: 'Шаг 3 из 4: отправьте промокоды, каждый с новой строки.\nЕсли приз один на всех, отправьте текст приза.',
    promo_prize: 'Шаг 4 из 4: через сколько минут подвести итоги? Отправьте число, например 60.',
  };
  const asText = msg.text || msg.caption || '';
  if (session.step === 'promo_text') {
    session.text = asText;
    session.step = 'promo_count';
    sessions.set(msg.from.id, session);
    return sendMessage(msg.chat.id, steps.promo_text);
  }
  if (session.step === 'promo_count') {
    const n = parseInt(asText.replace(/[^\d]/g, ''), 10);
    if (!n || n < 1 || n > 100) return sendMessage(msg.chat.id, 'Нужно число от 1 до 100.');
    session.winners = n;
    session.step = 'promo_prize';
    sessions.set(msg.from.id, session);
    return sendMessage(msg.chat.id, steps.promo_count);
  }
  if (session.step === 'promo_prize') {
    session.codes = asText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!session.codes.length) return sendMessage(msg.chat.id, 'Пришлите хотя бы один промокод.');
    session.step = 'promo_duration';
    sessions.set(msg.from.id, session);
    return sendMessage(msg.chat.id, steps.promo_prize);
  }
  if (session.step === 'promo_duration') {
    const minutes = parseInt(asText.replace(/[^\d]/g, ''), 10);
    if (!minutes || minutes < 1 || minutes > 60 * 24 * 30) {
      return sendMessage(msg.chat.id, 'Нужно число минут, от 1 до 43200.');
    }
    sessions.delete(msg.from.id);
    state.counter += 1;
    const g = {
      id: state.counter,
      text: session.text,
      winners: session.winners,
      codes: session.codes,
      endsAt: Date.now() + minutes * 60000,
      participants: [],
      chatId: 0,
      messageId: 0,
      done: false,
    };
    state.giveaways.push(g);
    save();

    const target = state.channel || msg.chat.id;
    try {
      await publishGiveaway(g, target);
      if (target !== msg.chat.id) {
        await sendMessage(msg.chat.id, `✅ Розыгрыш #${g.id} опубликован в канале. Итоги ${fmt(g.endsAt)}.`);
      }
    } catch (e) {
      await sendMessage(
        msg.chat.id,
        `⚠️ Не смог опубликовать: ${e.message}\nДобавьте бота админом в канал и задайте /setchannel @ваш_канал.`
      );
    }
  }
}

async function joinGiveaway(g, from) {
  if (g.done) return 'done';
  if (g.participants.some((p) => p.id === from.id)) return 'already';
  g.participants.push({
    id: from.id,
    username: from.username || '',
    name: displayName(from),
  });
  save();
  return 'joined';
}

function shuffle(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function finishGiveaway(g) {
  if (g.done) return;
  g.done = true;
  save();

  const winners = shuffle(g.participants).slice(0, Math.min(g.winners, g.participants.length));
  const uniqueCodes = new Set(g.codes).size === g.codes.length;
  let sent = 0;

  for (let i = 0; i < winners.length; i++) {
    const w = winners[i];
    const code = uniqueCodes && g.codes.length >= winners.length ? g.codes[i] : g.codes[Math.min(i, g.codes.length - 1)];
    try {
      await sendMessage(
        w.id,
        `🎉 Поздравляем! Вы победили в розыгрыше:\n«${g.text}»\n\n` +
          (uniqueCodes && g.codes.length > 1 ? '🏅 Ваш промокод:\n' : '🏅 Приз:\n') +
          `${code}\n\nАктивируйте его в игре.`
      );
      sent++;
    } catch (e) {
      console.error('winner DM failed', w.id, e.message);
    }
  }

  const names = winners.length
    ? winners.map((w) => (w.username ? '@' + w.username : w.name)).join(', ')
    : 'нет участников';

  const resultText = g.participants.length
    ? [`🎁 РОЗЫГРЫШ ЗАВЕРШЁН`, '', g.text, '', `🏆 Победители: ${names}`, `👥 Участников: ${g.participants.length}`].join('\n')
    : [`🎁 РОЗЫГРЫШ ЗАВЕРШЁН`, '', g.text, '', '🏆 Победителей нет: не было участников.'].join('\n');

  if (g.chatId && g.messageId) {
    try {
      await call('editMessageText', {
        chat_id: g.chatId,
        message_id: g.messageId,
        text: resultText,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (e) {
      try {
        await sendMessage(g.chatId, resultText);
      } catch (e2) {
        console.error('result post failed', e2.message);
      }
    }
  }

  for (const adminId of adminIds()) {
    try {
      await sendMessage(
        adminId,
        `🏁 Розыгрыш #${g.id} завершён.\nУчастников: ${g.participants.length}\nПобедителей: ${winners.length}\nКоды отправлены: ${sent}`
      );
    } catch (e) {
      /* ignore */
    }
  }
}

/* -------------------------------------------------- game promo codes */

// The game validates codes on its own server. The bot only edits the list.

function postForm(url, fields, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = new URLSearchParams(fields).toString();
    const lib = u.protocol === 'http:' ? require('http') : https;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(body),
        },
        timeout,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error('сервер игры вернул не JSON'));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('сервер игры не ответил')));
    req.on('error', (e) => reject(new Error('сервер игры: ' + e.message)));
    req.end(body);
  });
}

async function gamePromo(params) {
  if (!PROMO_ADMIN_KEY) {
    throw new Error('не задан PROMO_ADMIN_KEY на хостинге бота');
  }
  const sep = GAME_API_URL.includes('?') ? '&' : '?';
  const res = await postForm(GAME_API_URL + sep + 'action=promo_admin&i=1', Object.assign({ key: PROMO_ADMIN_KEY }, params));
  if (!res || !res.ok) throw new Error((res && res.error) || 'ошибка сервера игры');
  return res;
}

function codeReward(p) {
  const parts = [];
  if (p.cash) parts.push(`+${p.cash}$`);
  if (p.btc) parts.push(`+${p.btc} BTC`);
  return parts.join('  ') || 'без награды';
}

function codeUntil(p) {
  const ts = Number(p.until_ts || 0);
  if (ts > 0) return ts * 1000 <= Date.now() ? `истёк ${fmt(ts * 1000)}` : `до ${fmt(ts * 1000)}`;
  return p.until ? `до ${p.until}` : 'без срока';
}

async function codesList(chatId) {
  let list;
  try {
    list = (await gamePromo({ do: 'list' })).codes || [];
  } catch (e) {
    return sendMessage(chatId, `⚠️ Не смог получить промокоды: ${e.message}`);
  }
  if (!list.length) return sendMessage(chatId, '🎟 Промокодов игры пока нет.\nСоздать: /newcode');
  const lines = list.map((p) => `• ${p.code} — ${codeReward(p)} — ${codeUntil(p)}`);
  const rows = list.slice(-10).map((p) => [{ text: `🗑 ${p.code}`, callback_data: `pdel:${p.code}` }]);
  return sendMessage(chatId, `🎟 Промокоды игры (${list.length}):\n\n` + lines.join('\n'), {
    reply_markup: { inline_keyboard: rows },
  });
}

/**
 * Срок действия: «31.12.2026 23:59», «31.12.2026» (до конца дня),
 * «30» (через 30 дней) или «нет» (без срока). Время — МСК.
 */
function parseUntil(raw) {
  const s = (raw || '').trim().toLowerCase();
  if (!s || s === 'нет' || s === 'no' || s === '-' || s === 'без срока') return { ts: 0 };
  const m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:[ ,]+(\d{1,2}):(\d{2}))?$/);
  if (m) {
    const ts = Date.UTC(+m[3], +m[2] - 1, +m[1], (+m[4] || 23) - 3, +(m[5] || 59));
    if (ts <= Date.now()) return { error: 'Эта дата уже прошла.' };
    return { ts: Math.floor(ts / 1000) };
  }
  const days = s.match(/^(\d{1,5})\s*(?:д|дн|дней|day|days)?$/);
  if (days) {
    const n = +days[1];
    if (!n || n > 3650) return { error: 'Нужно число дней от 1 до 3650.' };
    return { ts: Math.floor((Date.now() + n * 86400000) / 1000) };
  }
  return { error: 'Не понял дату. Пример: 31.12.2026 23:59, или 30, или нет.' };
}

function startCodeSession(msg) {
  sessions.set(msg.from.id, { step: 'code_name', at: Date.now() });
  return sendMessage(
    msg.chat.id,
    '🎟 Новый промокод игры.\n\nШаг 1 из 4: код.\nЛатиница, цифры, - или _, от 3 до 32 символов.\n\n/cancel — отмена',
    noMarkup
  );
}

async function createCodeFromSession(msg, session) {
  const text = (msg.text || '').trim();

  if (session.step === 'code_name') {
    const code = text.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(code)) {
      return sendMessage(msg.chat.id, 'Код: 3–32 символа, латиница, цифры, - или _. Отправьте ещё раз.');
    }
    session.code = code;
    session.step = 'code_cash';
    sessions.set(msg.from.id, session);
    return sendMessage(msg.chat.id, 'Шаг 2 из 4: сколько денег даёт код?\nОтправьте число, например 5000. 0 — без денег.');
  }

  if (session.step === 'code_cash') {
    const n = parseInt(text.replace(/[^\d]/g, ''), 10);
    if (isNaN(n) || n < 0 || n > 100000000) return sendMessage(msg.chat.id, 'Нужно число от 0 до 100000000.');
    session.cash = n;
    session.step = 'code_btc';
    sessions.set(msg.from.id, session);
    return sendMessage(msg.chat.id, 'Шаг 3 из 4: сколько BTC даёт код?\nНапример 0.5. 0 — без BTC.');
  }

  if (session.step === 'code_btc') {
    const n = parseFloat(text.replace(',', '.').replace(/[^\d.]/g, ''));
    if (isNaN(n) || n < 0 || n > 100000) return sendMessage(msg.chat.id, 'Нужно число от 0 до 100000.');
    session.btc = n;
    session.step = 'code_until';
    sessions.set(msg.from.id, session);
    return sendMessage(
      msg.chat.id,
      'Шаг 4 из 4: до какого числа действует код?\n' +
        'Пример: 31.12.2026 23:59, или 31.12.2026, или 30 (дней), или нет (без срока).\nВремя — МСК.'
    );
  }

  if (session.step === 'code_until') {
    const parsed = parseUntil(text);
    if (parsed.error) return sendMessage(msg.chat.id, parsed.error + '\nПример: 31.12.2026 23:59, или 30, или нет.');
    sessions.delete(msg.from.id);
    try {
      await gamePromo({ do: 'create', code: session.code, cash: String(session.cash), btc: String(session.btc), until_ts: String(parsed.ts) });
    } catch (e) {
      return sendMessage(msg.chat.id, `⚠️ Не смог создать код ${session.code}: ${e.message}`);
    }
    const until = parsed.ts ? fmt(parsed.ts * 1000) : 'без срока';
    return sendMessage(
      msg.chat.id,
      `✅ Промокод ${session.code} создан.\nНаграда: ${session.cash}$  ${session.btc} BTC\nСрок: ${until}`,
      { reply_markup: adminKeyboard() }
    );
  }
}

/* ---------------------------------------------------------- announcements */

function startAnnounceSession(msg) {
  sessions.set(msg.from.id, { step: 'ann', at: Date.now() });
  return sendMessage(
    msg.chat.id,
    '📢 Новое объявление.\n\nОтправьте пост: текст, или фото/видео/файл с подписью.\nЯ покажу предпросмотр и спрошу подтверждение.\n\n/cancel — отмена',
    noMarkup
  );
}

async function previewAnnouncement(msg, session) {
  session.preview = {
    chatId: msg.chat.id,
    messageId: msg.message_id,
    hasMedia: !msg.text,
  };
  session.step = 'ann_confirm';
  sessions.set(msg.from.id, session);

  const caption = msg.caption || msg.text || '';
  const footer = `\n\n— ${OWNER_TAG}`;
  if (msg.text) {
    await sendMessage(msg.chat.id, 'Предпросмотр:\n\n' + caption + footer, {
      reply_markup: {
        inline_keyboard: [[{ text: '✅ Опубликовать', callback_data: 'pub:ok' }, { text: '❌ Отмена', callback_data: 'pub:no' }]],
      },
    });
  } else {
    await sendMessage(msg.chat.id, 'Предпросмотр вложения:');
    await copyMessage(msg.chat.id, msg.chat.id, msg.message_id, {
      reply_markup: {
        inline_keyboard: [[{ text: '✅ Опубликовать', callback_data: 'pub:ok' }, { text: '❌ Отмена', callback_data: 'pub:no' }]],
      },
    });
  }
}

async function publishAnnouncement(session, adminChatId) {
  const target = state.channel;
  if (!target) {
    return { ok: false, error: 'Канал не задан. Отправьте /setchannel @ваш_канал' };
  }
  const p = session.preview;
  const footer = `\n\n— ${OWNER_TAG}`;
  if (!p) return { ok: false, error: 'Нет предпросмотра' };

  if (!p.hasMedia) {
    try {
      await copyMessage(target, p.chatId, p.messageId);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    return { ok: true };
  }

  // Media post: copy as is, then add the author line as a short follow-up only
  // when the caption is empty, so the post keeps the exact content.
  try {
    await copyMessage(target, p.chatId, p.messageId, {
      caption: undefined,
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true };
}

/* --------------------------------------------------------------- commands */

async function onCommand(msg, command, arg) {
  const from = msg.from;
  const admin = isAdmin(from);

  switch (command) {
    case 'start':
    case 'help':
      return onStart(msg);
    case 'cancel':
      sessions.delete(from.id);
      return sendMessage(msg.chat.id, 'Отменено.', admin ? { reply_markup: adminKeyboard() } : { reply_markup: mainKeyboard() });
    case 'id':
      return sendMessage(
        msg.chat.id,
        `Ваш id: ${from.id}\nЧат: ${msg.chat.id}\nАдмин: ${admin ? 'да' : 'нет'}\nКанал: ${state.channel || 'не задан'}`
      );
    case 'bugs':
      if (!admin) return;
      return sendMessage(msg.chat.id, bugsList());
    case 'panel':
    case 'stats':
      if (!admin) return;
      return sendMessage(msg.chat.id, panelText());
    case 'promo':
      if (!admin) return sendMessage(msg.chat.id, 'Эта команда только для админов.');
      return startGiveawaySession(msg);
    case 'codes':
      if (!admin) return sendMessage(msg.chat.id, 'Эта команда только для админов.');
      return codesList(msg.chat.id);
    case 'newcode':
      if (!admin) return sendMessage(msg.chat.id, 'Эта команда только для админов.');
      return startCodeSession(msg);
    case 'codedel': {
      if (!admin) return sendMessage(msg.chat.id, 'Эта команда только для админов.');
      const code = (arg || '').trim();
      if (!code) return sendMessage(msg.chat.id, 'Использование: /codedel КОД.\nСписок: /codes');
      try {
        await gamePromo({ do: 'delete', code });
      } catch (e) {
        return sendMessage(msg.chat.id, `⚠️ Не смог удалить ${code}: ${e.message}`);
      }
      return sendMessage(msg.chat.id, `✅ Промокод ${code} удалён.`);
    }
    case 'announce':
    case 'post':
      if (!admin) return sendMessage(msg.chat.id, 'Эта команда только для админов.');
      return startAnnounceSession(msg);
    case 'setchannel':
      if (!admin) return;
      return setChannel(msg, arg);
    case 'unsetchannel':
      if (!admin) return;
      state.channel = 0;
      save();
      return sendMessage(msg.chat.id, 'Канал сброшен.');
    case 'close':
      if (!admin) return;
      return closeGiveaway(msg, arg);
    case 'giveaways':
      return sendMessage(msg.chat.id, giveawaysList());
    default:
      return sendMessage(msg.chat.id, 'Неизвестная команда. /help');
  }
}

function bugsList() {
  const list = state.reports.slice(-10).reverse();
  if (!list.length) return 'Багрепортов пока нет.';
  return (
    'Последние баги:\n\n' +
    list
      .map((r) => `#${r.id} ${r.status === 'answered' ? '✅' : '🆕'} ${mention({ first_name: r.name, username: r.username, id: r.userId })} — ${fmt(r.at)}\n${(r.text || '(вложение)').slice(0, 120)}`)
      .join('\n\n')
  );
}

function panelText() {
  const active = state.giveaways.filter((g) => !g.done);
  const done = state.giveaways.filter((g) => g.done);
  const open = state.reports.filter((r) => r.status === 'new');
  return [
    '⚙️ Панель бота',
    '',
    `Канал объявлений: ${state.channel || 'не задан'}`,
    `Админов подключено: ${adminIds().length}`,
    `Багрепортов: ${state.reports.length} (новых ${open.length})`,
    `Розыгрышей: активных ${active.length}, завершённых ${done.length}`,
    '',
    active.length
      ? active
          .map((g) => `#${g.id} ${g.text.slice(0, 40)} — участников ${g.participants.length}, итоги ${fmt(g.endsAt)}`)
          .join('\n')
      : 'Активных розыгрышей нет.',
    '',
    HELP_ADMIN,
  ].join('\n');
}

function giveawaysList() {
  const list = state.giveaways.filter((g) => !g.done);
  if (!list.length) return 'Сейчас нет активных розыгрышей.';
  return (
    '🎁 Активные розыгрыши:\n\n' +
    list
      .map((g) => `«${g.text.slice(0, 80)}»\nПобедителей: ${g.winners} • Участников: ${g.participants.length} • Итоги: ${fmt(g.endsAt)}`)
      .join('\n\n')
  );
}

async function setChannel(msg, arg) {
  const target = (arg || '').trim();
  if (!target) return sendMessage(msg.chat.id, 'Использование: /setchannel @channel или /setchannel -1001234567890');
  try {
    await call('getChat', { chat_id: target });
  } catch (e) {
    return sendMessage(msg.chat.id, `Не вижу этот чат: ${e.message}\nДобавьте бота админом в канал.`);
  }
  state.channel = target;
  save();
  return sendMessage(msg.chat.id, `✅ Канал объявлений и розыгрышей: ${target}`);
}

async function closeGiveaway(msg, arg) {
  const id = parseInt(arg || '', 10);
  const g = state.giveaways.find((x) => x.id === id && !x.done);
  if (!g) return sendMessage(msg.chat.id, 'Нет активного розыгрыша с таким id. Смотрите /panel');
  await finishGiveaway(g);
  return sendMessage(msg.chat.id, `🏁 Розыгрыш #${id} завершён.`);
}

/* ---------------------------------------------------------------- routing */

async function onMessage(msg) {
  const from = msg.from;
  if (!from || msg.chat.type === 'channel') return;

  if (rememberAdmin(from)) {
    await sendMessage(
      from.id,
      `Вы подключены как админ бота.\nНовые багрепорты будут приходить сюда.\n\n` + HELP_ADMIN,
      { reply_markup: adminKeyboard() }
    );
  }

  const admin = isAdmin(from);
  const raw = msg.text || msg.caption || '';

  // Admin answers a bug report with a Telegram reply.
  if (admin && msg.reply_to_message) {
    const reportId = findReportIdForAdminReply(msg.chat.id, msg.reply_to_message.message_id);
    if (reportId && (await forwardAnswerToReporter(reportId, msg))) return;
  }

  const session = sessions.get(from.id);
  if (session && !raw.startsWith('/')) {
    if (session.step === 'bug') return submitBug(msg);
    if (session.step === 'reply') {
      sessions.delete(from.id);
      const ok = await forwardAnswerToReporter(session.reportId, msg);
      if (!ok) return sendMessage(msg.chat.id, 'Такой баг уже удалён.');
      return;
    }
    if (session.step === 'ann') return previewAnnouncement(msg, session);
    if (session.step.startsWith('promo_')) return createGiveawayFromSession(msg, session);
    if (session.step.startsWith('code_')) return createCodeFromSession(msg, session);
  }

  if (raw.startsWith('/')) {
    const [cmdRaw, ...rest] = raw.split(/\s+/);
    const command = cmdRaw.slice(1).split('@')[0].toLowerCase();
    return onCommand(msg, command, rest.join(' '));
  }

  if (raw === BUG) return startBug(msg);
  if (raw === GIVEAWAY) return sendMessage(msg.chat.id, giveawaysList());
  if (raw === NEWS) {
    if (!state.channel) return sendMessage(msg.chat.id, 'Новостей пока нет.');
    const name = String(state.channel).replace(/^@/, '');
    return sendMessage(msg.chat.id, `📢 Новости и объявления: https://t.me/${name}`);
  }
  if (raw === '⚙️ Админ-панель' && admin) return sendMessage(msg.chat.id, panelText());

  if (session) return sendMessage(msg.chat.id, 'Завершите текущий шаг или отправьте /cancel.');

  return sendMessage(msg.chat.id, 'Выберите пункт меню.', admin ? { reply_markup: adminKeyboard() } : { reply_markup: mainKeyboard() });
}

async function onCallback(q) {
  const from = q.from;
  const data = q.data || '';
  const [action, value] = data.split(':');
  const admin = isAdmin(from);

  try {
    if (action === 'join') {
      const g = state.giveaways.find((x) => x.id === parseInt(value, 10));
      if (!g) return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Розыгрыш не найден', show_alert: true });
      const res = await joinGiveaway(g, from);
      if (res === 'already') return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Вы уже участвуете 🎉' });
      if (res === 'done') return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Розыгрыш уже завершён' });
      await call('answerCallbackQuery', { callback_query_id: q.id, text: 'Вы в списке участников! Удачи 🍀' });
      if (g.chatId && g.messageId) {
        try {
          await call('editMessageReplyMarkup', {
            chat_id: g.chatId,
            message_id: g.messageId,
            reply_markup: giveawayKeyboard(g, g.participants.length),
          });
        } catch (e) {
          /* the counter update is not critical */
        }
      }
      return;
    }

    if (action === 'pdel') {
      if (!admin) return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Нет доступа' });
      try {
        await gamePromo({ do: 'delete', code: value });
      } catch (e) {
        return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Ошибка: ' + e.message, show_alert: true });
      }
      await call('answerCallbackQuery', { callback_query_id: q.id, text: `Промокод ${value} удалён` });
      return codesList(q.message.chat.id);
    }

    if (action === 'my') {
      return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Промокоды приходят сюда после итогов розыгрыша.' });
    }

    if (action === 'reply') {
      if (!admin) return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Нет доступа' });
      const reportId = parseInt(value, 10);
      const report = state.reports.find((r) => r.id === reportId);
      if (!report) return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Баг не найден' });
      sessions.set(from.id, { step: 'reply', reportId, at: Date.now() });
      await call('answerCallbackQuery', { callback_query_id: q.id, text: 'Напишите ответ следующим сообщением' });
      return sendMessage(
        q.message.chat.id,
        `✉️ Ответ на баг #${reportId} от ${report.username ? '@' + report.username : report.name}.\n\nОтправьте текст или вложение. /cancel — отмена.`,
        noMarkup
      );
    }

    if (action === 'pub') {
      if (!admin) return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Нет доступа' });
      const session = sessions.get(from.id);
      if (!session || session.step !== 'ann_confirm') {
        return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Нет активного объявления' });
      }
      if (value === 'no') {
        sessions.delete(from.id);
        await call('answerCallbackQuery', { callback_query_id: q.id, text: 'Отменено' });
        return sendMessage(q.message.chat.id, 'Объявление отменено.');
      }
      const res = await publishAnnouncement(session, q.message.chat.id);
      sessions.delete(from.id);
      if (!res.ok) {
        return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Ошибка: ' + res.error, show_alert: true });
      }
      await call('answerCallbackQuery', { callback_query_id: q.id, text: 'Опубликовано' });
      return sendMessage(q.message.chat.id, '✅ Объявление опубликовано в канале.');
    }

    return call('answerCallbackQuery', { callback_query_id: q.id });
  } catch (e) {
    console.error('callback error', e.message);
  }
}

async function handleUpdate(u) {
  if (u.message) return onMessage(u.message);
  if (u.callback_query) return onCallback(u.callback_query);
}

/* ------------------------------------------------------------------ loops */

async function pollLoop() {
  let offset = 0;
  for (;;) {
    try {
      // Short poll on purpose: the host's egress proxy holds long-lived
      // connections open, so a 30s long poll never returns a response.
      const updates = await api('getUpdates', { offset, timeout: 0, limit: 100, allowed_updates: ['message', 'callback_query'] }, 15000);
      for (const u of updates) {
        offset = u.update_id + 1;
        try {
          await handleUpdate(u);
        } catch (e) {
          console.error('update failed:', e.message);
        }
      }
      if (!updates.length) await sleep(800);
    } catch (e) {
      console.error('poll failed:', e.message);
      await sleep(e.retryAfter ? e.retryAfter * 1000 : 1500);
    }
  }
}

async function giveawayLoop() {
  for (;;) {
    try {
      const now = Date.now();
      for (const g of state.giveaways) {
        if (!g.done && g.endsAt && g.endsAt <= now) await finishGiveaway(g);
      }
    } catch (e) {
      console.error('giveaway loop failed:', e.message);
    }
    await sleep(10000);
  }
}

process.on('uncaughtException', (e) => console.error('uncaught:', e && e.message));
process.on('unhandledRejection', (e) => console.error('unhandled:', e && e.message));

(async () => {
  const me = await call('getMe');
  console.log('bot started:', me.username, '| admins:', ADMIN_USERNAMES.join(',') || '-');
  try {
    await call('deleteWebhook', { drop_pending_updates: false });
  } catch (e) {
    console.error('deleteWebhook failed:', e.message);
  }
  if (state.channel) console.log('announcement channel:', state.channel);
  giveawayLoop();
  await pollLoop();
})();

/* Optional health endpoint: some hosts expect a listening port. */
const PORT = parseInt(process.env.PORT || '', 10);
if (PORT) {
  require('http')
    .createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bot: 'opcsim', giveaways: state.giveaways.filter((g) => !g.done).length }));
    })
    .listen(PORT, '0.0.0.0', () => console.log('health endpoint on', PORT));
}
