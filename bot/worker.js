/**
 * Cloudflare Worker — Telegram-бот обратной связи для игры «КРИЛЛИОН».
 *
 * Возможности:
 *   1. POST /feedback (или /) — принимает обращение с сайта https://krillion-ru.online,
 *      пересылает в Telegram админу (ADMIN_CHAT_ID) и сохраняет связку message_id <-> reportId в REPORTS_KV.
 *   2. POST /webhook — принимает обновления Telegram-бота. Когда админ делает Reply
 *      на сообщение с жалобой/предложением, ответ сохраняется в REPORTS_KV и при следующем
 *      визите показывается игроку прямо на сайте.
 *   3. POST /replies — возвращает игроку ответы разработчика по списку его локальных reportId.
 *   4. POST /api/rooms — создаёт приватную комнату/дуэль (код из 6 символов, TTL 7 дней в ROOMS_KV).
 *   5. GET  /api/rooms/:code — возвращает комнату и отсортированную таблицу лидеров.
 *   6. POST /api/rooms/:code/submit — сохраняет результат игрока в комнате (с валидацией и дедупликацией по playerId).
 *   7. GET  /health  — проверка статуса воркера и подключения KV.
 *
 * Секреты (Cloudflare Dashboard -> Settings -> Variables and Secrets, либо `wrangler secret put`):
 *   - BOT_TOKEN      : токен бота от @BotFather
 *   - ADMIN_CHAT_ID  : ваш Telegram Chat ID (число)
 *   - WEBHOOK_SECRET : (необязательно, но рекомендуется) случайная строка для защиты /webhook
 *
 * KV-хранилища (Cloudflare Dashboard -> Settings -> Bindings -> Add -> KV namespace):
 *   - REPORTS_KV     : KV namespace для хранения ответов игрокам (TTL 90 дней)
 *   - ROOMS_KV       : KV namespace для приватных комнат/дуэлей (TTL 7 дней)
 */

const ALLOWED_ORIGINS = new Set([
  'https://krillion-ru.online',
  'https://www.krillion-ru.online',
  'https://gogaportwine.online',
]);

// Rate-limit: /feedback не чаще 1 раза в 20 сек с IP, /replies не чаще 1 раза в 2 сек с IP
const FEEDBACK_RATE_LIMIT_SEC = 20;
const REPLIES_RATE_LIMIT_SEC = 2;
const MAX_PUBLIC_BODY_BYTES = 8 * 1024;
const MAX_ROOM_BODY_BYTES = 16 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const recentByKey = new Map();
const windowCountsByKey = new Map();
const liveProgressByRoom = new Map();
const LIVE_PROGRESS_TTL_SEC = 600;

// Время хранения обращений и ответов в KV — 90 дней
const REPORT_TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_REPORT_IDS_PER_QUERY = 20;
const MAX_REPLIES_PER_REPORT = 10;
const REPORT_ID_RE = /^[a-zA-Z0-9_-]{8,48}$/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

// Онлайн-комнаты / дуэли (TTL 7 дней)
const ROOM_TTL_SECONDS = 7 * 24 * 60 * 60;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const PROMPT_ID_RE = /^[a-z0-9-]{2,64}$/;
const THEME_ID_RE = /^[a-z0-9_-]{1,64}$/;
const BUDDY_ID_RE = /^[a-z0-9-]{1,32}$/;
const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_ROOM_PLAYERS = 50;
const ROOM_QUESTIONS_COUNT = 7;
const ALLOWED_ROOM_MODES = new Set(['random', 'theme', 'daily', 'expedition']);
const ALLOWED_TIERS = new Set(['plankton', 'tooclever', 'schooler', 'rare', 'deepcut', 'krillion', 'miss']);
const ALLOWED_PLAYER_STATUSES = new Set(['lobby', 'playing', 'finished']);
const ROOM_CREATE_WINDOW_SEC = 60;
const ROOM_CREATE_MAX_REQ = 20;
const ROOM_SUBMIT_WINDOW_SEC = 60;
const ROOM_SUBMIT_MAX_REQ = 40;
const ROOM_PRESENCE_WINDOW_SEC = 60;
const ROOM_PRESENCE_MAX_REQ = 120;
const ROOM_GET_WINDOW_SEC = 60;
const ROOM_GET_MAX_REQ = 180;

const CATEGORY_META = {
  'missing-answer': { emoji: '❓', label: 'Нет ответа в базе' },
  'wrong-tier':     { emoji: '⚖️', label: 'Спорная редкость' },
  'ui-bug':         { emoji: '🐛', label: 'Технический баг' },
  'suggestion':     { emoji: '💡', label: 'Идея / предложение' },
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isAllowedOrigin(origin) {
  return !origin || ALLOWED_ORIGINS.has(origin);
}

function corsHeaders(origin) {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://krillion-ru.online';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(origin),
    },
  });
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_RE, '').trim().slice(0, maxLen);
}

function normalizeReportId(rawId) {
  if (typeof rawId === 'string' && REPORT_ID_RE.test(rawId.trim())) {
    return rawId.trim();
  }
  return '';
}

function generateReportId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a || ''));
  const bb = enc.encode(String(b || ''));
  let diff = ab.length ^ bb.length;
  const maxLen = Math.max(ab.length, bb.length);
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

async function readJsonWithLimit(request, maxBytes) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > maxBytes) {
    return { error: 'Слишком большой запрос.', status: 413 };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > maxBytes) {
    return { error: 'Слишком большой запрос.', status: 413 };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: 'Некорректный формат запроса.', status: 400 };
    }
    return { data };
  } catch {
    return { error: 'Некорректный формат запроса.', status: 400 };
  }
}

async function checkRateLimit(bucket, ip, windowSec) {
  const key = `${bucket}:${ip || 'unknown'}`;
  const now = Date.now();
  const windowMs = windowSec * 1000;

  const prev = recentByKey.get(key) || 0;
  if (now - prev < windowMs) {
    return false;
  }

  // Persist across Worker isolates in the same Cloudflare PoP using the free Cache API.
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheReq = cache ? new Request(`https://rate-limit.internal/${encodeURIComponent(key)}`) : null;
  if (cache && cacheReq) {
    try {
      const hit = await cache.match(cacheReq);
      if (hit) {
        recentByKey.set(key, now);
        return false;
      }
      await cache.put(
        cacheReq,
        new Response('1', { headers: { 'Cache-Control': `max-age=${windowSec}` } })
      );
    } catch {
      // Fall back to isolate-local Map if Cache API is unavailable (e.g. local tests).
    }
  }

  recentByKey.set(key, now);
  if (recentByKey.size > 500) {
    for (const [k, ts] of recentByKey) {
      if (now - ts > 120_000) recentByKey.delete(k);
    }
  }
  return true;
}

function isKvQuotaError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('limit') || msg.includes('quota') || msg.includes('exceeded') || msg.includes('429');
}

async function safeKvPut(kv, key, value, opts) {
  try {
    await kv.put(key, value, opts);
    return { ok: true, quotaExceeded: false };
  } catch (err) {
    return { ok: false, quotaExceeded: isKvQuotaError(err), error: err };
  }
}

function liveProgressCacheReq(roomCode, playerId) {
  return new Request(`https://live-progress.internal/${encodeURIComponent(roomCode)}/${encodeURIComponent(playerId)}`);
}

async function setLiveProgress(roomCode, playerId, progress) {
  const key = `${roomCode}:${playerId}`;
  const now = Date.now();
  const entry = {
    currentRound: Number(progress.currentRound) || 1,
    answeredCount: Number(progress.answeredCount) || 0,
    updatedAt: Number(progress.updatedAt) || now,
  };
  liveProgressByRoom.set(key, entry);
  if (liveProgressByRoom.size > 500) {
    const cutoff = now - LIVE_PROGRESS_TTL_SEC * 1000;
    for (const [k, v] of liveProgressByRoom) {
      if ((v?.updatedAt || 0) < cutoff) liveProgressByRoom.delete(k);
    }
  }
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (cache) {
    try {
      await cache.put(
        liveProgressCacheReq(roomCode, playerId),
        new Response(JSON.stringify(entry), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': `max-age=${LIVE_PROGRESS_TTL_SEC}`,
          },
        })
      );
    } catch {
      // Best-effort edge cache; isolate Map already holds the latest value.
    }
  }
}

async function getLiveProgress(roomCode, playerId) {
  const key = `${roomCode}:${playerId}`;
  const now = Date.now();
  const cutoff = now - LIVE_PROGRESS_TTL_SEC * 1000;
  let mem = liveProgressByRoom.get(key) || null;
  if (mem && (mem.updatedAt || 0) < cutoff) {
    liveProgressByRoom.delete(key);
    mem = null;
  }
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (cache) {
    try {
      const hit = await cache.match(liveProgressCacheReq(roomCode, playerId));
      if (hit) {
        const cached = await hit.json().catch(() => null);
        if (cached && (cached.updatedAt || 0) >= cutoff) {
          if (!mem || (cached.updatedAt || 0) > (mem.updatedAt || 0)) {
            liveProgressByRoom.set(key, cached);
            return cached;
          }
        }
      }
    } catch {
      // Ignore Cache API errors.
    }
  }
  return mem;
}

async function clearLiveProgress(roomCode, playerId) {
  liveProgressByRoom.delete(`${roomCode}:${playerId}`);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (cache) {
    try {
      await cache.delete(liveProgressCacheReq(roomCode, playerId));
    } catch {
      // Ignore Cache API errors.
    }
  }
}

async function overlayLiveProgress(room) {
  if (!room || !room.code || !Array.isArray(room.players) || room.players.length === 0) {
    return room;
  }
  const playingIndices = [];
  for (let i = 0; i < room.players.length; i++) {
    const p = room.players[i];
    if (p && normalizePlayerStatus(p) === 'playing' && p.playerId) {
      playingIndices.push(i);
    }
  }
  if (playingIndices.length === 0) return room;

  const updates = await Promise.all(
    playingIndices.map((idx) => getLiveProgress(room.code, String(room.players[idx].playerId)))
  );

  let changed = false;
  const players = room.players.slice();
  for (let j = 0; j < playingIndices.length; j++) {
    const prog = updates[j];
    if (!prog) continue;
    const idx = playingIndices[j];
    const p = players[idx];
    if ((prog.updatedAt || 0) >= (Number(p.updatedAt) || 0)) {
      players[idx] = {
        ...p,
        currentRound: prog.currentRound,
        answeredCount: prog.answeredCount,
        updatedAt: prog.updatedAt,
      };
      changed = true;
    }
  }
  return changed ? { ...room, players } : room;
}

async function sendTelegramMessage(env, chatId, htmlText, extra = {}) {
  const url = `https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    }),
  });
  return resp.json();
}

async function handleFeedback(request, env, origin) {
  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ ok: false, error: 'Запрещённый источник запроса.' }, 403, origin);
  }
  if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID) {
    return jsonResponse(
      { ok: false, error: 'Бот ещё не настроен на сервере (не заданы BOT_TOKEN / ADMIN_CHAT_ID).' },
      500,
      origin
    );
  }

  const parsed = await readJsonWithLimit(request, MAX_PUBLIC_BODY_BYTES);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);
  }
  const payload = parsed.data;

  // Honeypot: если скрытое поле заполнено — это спам-бот, тихо возвращаем успех
  if (typeof payload.website === 'string' && payload.website.trim().length > 0) {
    return jsonResponse({ ok: true }, 200, origin);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit('feedback', clientIp, FEEDBACK_RATE_LIMIT_SEC))) {
    return jsonResponse(
      { ok: false, error: 'Слишком частая отправка. Подождите 20 секунд и попробуйте снова.' },
      429,
      origin
    );
  }

  const category = cleanText(payload.category, 40);
  const meta = CATEGORY_META[category] || { emoji: '📩', label: 'Обратная связь' };

  const promptText = cleanText(payload.prompt, 200);
  const answerText = cleanText(payload.answer, 150);
  const descText   = cleanText(payload.description, 1000);
  const contact    = cleanText(payload.contact, 120);
  const modeInfo   = cleanText(payload.modeInfo, 120);
  const pageUrl    = cleanText(payload.pageUrl, 200);
  // Always generate reportId server-side so a client cannot overwrite an existing KV record.
  const reportId   = generateReportId();

  if (!descText && !promptText && !answerText) {
    return jsonResponse(
      { ok: false, error: 'Заполните хотя бы текст сообщения или вопрос.' },
      400,
      origin
    );
  }

  const lines = [
    `${meta.emoji} <b>КРИЛЛИОН — ${escapeHtml(meta.label)}</b>`,
    '',
  ];

  if (promptText) {
    lines.push(`<b>Вопрос / тема:</b> ${escapeHtml(promptText)}`);
  }
  if (answerText) {
    lines.push(`<b>Ответ игрока:</b> <code>${escapeHtml(answerText)}</code>`);
  }
  if (descText) {
    lines.push(`<b>Сообщение:</b>\n${escapeHtml(descText)}`);
  }
  if (contact) {
    lines.push('');
    lines.push(`<b>Контакт для ответа:</b> ${escapeHtml(contact)}`);
  }

  lines.push('');
  const techParts = [];
  if (modeInfo) techParts.push(escapeHtml(modeInfo));
  if (pageUrl) techParts.push(escapeHtml(pageUrl));
  if (techParts.length) {
    lines.push(`<i>Тех. инфо: ${techParts.join(' · ')}</i>`);
  }
  if (env.REPORTS_KV) {
    lines.push('<i>↩ Ответьте (Reply) на это сообщение — игрок увидит ответ прямо на сайте.</i>');
  }

  const tgResult = await sendTelegramMessage(env, env.ADMIN_CHAT_ID, lines.join('\n'));
  if (!tgResult || !tgResult.ok) {
    return jsonResponse(
      { ok: false, error: 'Не удалось доставить сообщение в Telegram. Попробуйте позже.' },
      502,
      origin
    );
  }

  const tgMsgId = tgResult.result?.message_id;
  let repliesSaved = false;
  if (env.REPORTS_KV && tgMsgId) {
    const record = {
      id: reportId,
      createdAt: Date.now(),
      category: category || 'other',
      prompt: promptText,
      answer: answerText,
      description: descText,
      replies: [],
    };
    const kvOpts = { expirationTtl: REPORT_TTL_SECONDS };
    const [repRes, msgRes] = await Promise.all([
      safeKvPut(env.REPORTS_KV, `rep:${reportId}`, JSON.stringify(record), kvOpts),
      safeKvPut(env.REPORTS_KV, `msg:${tgMsgId}`, JSON.stringify({ reportId }), kvOpts),
    ]);
    repliesSaved = repRes.ok && msgRes.ok;
  }

  return jsonResponse(
    {
      ok: true,
      reportId,
      repliesEnabled: Boolean(env.REPORTS_KV && repliesSaved),
    },
    200,
    origin
  );
}

async function handleRepliesQuery(request, env, origin) {
  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ ok: false, error: 'Запрещённый источник запроса.' }, 403, origin);
  }
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit('replies', clientIp, REPLIES_RATE_LIMIT_SEC))) {
    return jsonResponse({ ok: false, error: 'Слишком частые запросы.' }, 429, origin);
  }

  const parsed = await readJsonWithLimit(request, MAX_PUBLIC_BODY_BYTES);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);
  }
  const payload = parsed.data;

  const rawIds = Array.isArray(payload?.ids) ? payload.ids : [];
  const uniqueIds = [];
  const seen = new Set();
  for (const id of rawIds) {
    const norm = normalizeReportId(id);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      uniqueIds.push(norm);
      if (uniqueIds.length >= MAX_REPORT_IDS_PER_QUERY) break;
    }
  }

  if (!env.REPORTS_KV || uniqueIds.length === 0) {
    return jsonResponse({ ok: true, items: {} }, 200, origin);
  }

  const records = await Promise.all(
    uniqueIds.map((id) => env.REPORTS_KV.get(`rep:${id}`, { type: 'json' }).catch(() => null))
  );

  const items = {};
  uniqueIds.forEach((id, idx) => {
    const rec = records[idx];
    if (rec && Array.isArray(rec.replies) && rec.replies.length > 0) {
      items[id] = {
        replies: rec.replies.map((r) => ({
          id: String(r.id || ''),
          text: String(r.text || ''),
          at: Number(r.at || 0),
        })),
      };
    }
  });

  return jsonResponse({ ok: true, items }, 200, origin);
}

async function handleAdminReply(env, message, isEdited) {
  const replyToId = message?.reply_to_message?.message_id;
  if (!replyToId) return;

  const replyText = cleanText(message.text || message.caption || '', 1000);
  if (!replyText) {
    if (!isEdited) {
      await sendTelegramMessage(
        env,
        message.chat.id,
        '⚠️ Пожалуйста, отправьте текстовый ответ — на сайте отображается только текст.',
        { reply_to_message_id: message.message_id }
      );
    }
    return;
  }

  if (!env.REPORTS_KV) {
    if (!isEdited) {
      await sendTelegramMessage(
        env,
        message.chat.id,
        '⚠️ Хранилище <code>REPORTS_KV</code> ещё не подключено в Cloudflare — ответ не сохранился. См. <code>bot/README.md</code>.',
        { reply_to_message_id: message.message_id }
      );
    }
    return;
  }

  const link = await env.REPORTS_KV.get(`msg:${replyToId}`, { type: 'json' }).catch(() => null);
  if (!link || !link.reportId) {
    if (!isEdited) {
      await sendTelegramMessage(
        env,
        message.chat.id,
        '⚠️ Это обращение не найдено в базе (возможно, отправлено до подключения ответов или старше 90 дней).',
        { reply_to_message_id: message.message_id }
      );
    }
    return;
  }

  const record = await env.REPORTS_KV.get(`rep:${link.reportId}`, { type: 'json' }).catch(() => null);
  if (!record) {
    if (!isEdited) {
      await sendTelegramMessage(
        env,
        message.chat.id,
        '⚠️ Срок хранения этого обращения истёк.',
        { reply_to_message_id: message.message_id }
      );
    }
    return;
  }

  if (!Array.isArray(record.replies)) record.replies = [];
  const replyId = String(message.message_id);
  const existingIdx = record.replies.findIndex((r) => String(r.id) === replyId);

  if (existingIdx !== -1) {
    record.replies[existingIdx].text = replyText;
    record.replies[existingIdx].editedAt = Date.now();
  } else {
    record.replies.push({
      id: replyId,
      text: replyText,
      at: Date.now(),
    });
    if (record.replies.length > MAX_REPLIES_PER_REPORT) {
      record.replies = record.replies.slice(-MAX_REPLIES_PER_REPORT);
    }
  }

  const kvOpts = { expirationTtl: REPORT_TTL_SECONDS };
  const putRes = await safeKvPut(env.REPORTS_KV, `rep:${link.reportId}`, JSON.stringify(record), kvOpts);
  if (!putRes.ok) {
    const reason = putRes.quotaExceeded
      ? 'исчерпан дневной лимит записей Cloudflare KV (сбросится в 00:00 UTC)'
      : 'временная ошибка Cloudflare KV';
    await sendTelegramMessage(
      env,
      message.chat.id,
      `⚠️ Не удалось сохранить ответ для игрока: ${reason}.`,
      { reply_to_message_id: message.message_id }
    );
    return;
  }

  const targetHint = record.answer
    ? ` по ответу «${escapeHtml(record.answer)}»`
    : '';
  const confirmText = isEdited
    ? `✏️ Обновлённый ответ${targetHint} сохранён для игрока.`
    : `✅ Ответ${targetHint} сохранён! Игрок увидит его прямо на сайте при следующем заходе.`;

  await sendTelegramMessage(env, message.chat.id, confirmText, {
    reply_to_message_id: message.message_id,
  });
}

async function handleTelegramWebhook(request, env) {
  if (!env.WEBHOOK_SECRET) {
    return new Response('Webhook secret is not configured', { status: 503 });
  }
  const headerSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!timingSafeEqual(headerSecret, env.WEBHOOK_SECRET)) {
    return new Response('Forbidden', { status: 403 });
  }

  const parsed = await readJsonWithLimit(request, MAX_WEBHOOK_BODY_BYTES);
  if (parsed.error) {
    return new Response(parsed.error, { status: parsed.status });
  }
  const update = parsed.data;

  const isEdited = Boolean(update?.edited_message && !update?.message);
  const message = update?.message || update?.edited_message;
  if (!message?.chat?.id) {
    return new Response('OK', { status: 200 });
  }

  const chatIdStr = String(message.chat.id);
  const isAdmin = Boolean(env.ADMIN_CHAT_ID) && chatIdStr === String(env.ADMIN_CHAT_ID);
  const text = (message.text || '').trim();

  if (!isEdited && (text === '/start' || text.startsWith('/start '))) {
    const adminHint = isAdmin
      ? `\n\nСтатус KV: ${env.REPORTS_KV ? '✅ подключено' : '⚠️ не подключено'}\nЧтобы ответить игроку на сайте, просто сделайте <b>Reply (Ответить)</b> на сообщение с его обращением.`
      : '';
    await sendTelegramMessage(
      env,
      message.chat.id,
      `Привет! Я бот игры <b>КРИЛЛИОН</b>.\nВаш Chat ID: <code>${message.chat.id}</code>${adminHint}`
    );
    return new Response('OK', { status: 200 });
  }

  if (!isEdited && isAdmin && text === '/status') {
    await sendTelegramMessage(
      env,
      message.chat.id,
      `🤖 <b>КРИЛЛИОН Бот</b>\n• Webhook: ✅ работает\n• Хранилище REPORTS_KV: ${env.REPORTS_KV ? '✅ подключено' : '❌ не подключено'}\n• Хранилище ROOMS_KV: ${env.ROOMS_KV ? '✅ подключено' : '❌ не подключено'}\n• WEBHOOK_SECRET: ${env.WEBHOOK_SECRET ? '✅ задан' : '⚠️ не задан'}`
    );
    return new Response('OK', { status: 200 });
  }

  if (isAdmin && message.reply_to_message?.message_id) {
    await handleAdminReply(env, message, isEdited);
  }

  return new Response('OK', { status: 200 });
}

// ---------------- Online Private Duels / Rooms API ----------------

function checkWindowRateLimit(bucket, ip, windowSec, maxRequests) {
  const key = `${bucket}:${ip || 'unknown'}`;
  const now = Date.now();
  const windowMs = windowSec * 1000;
  let entry = windowCountsByKey.get(key);
  if (!entry || now - entry.start >= windowMs) {
    entry = { start: now, count: 0 };
  }
  if (entry.count >= maxRequests) {
    windowCountsByKey.set(key, entry);
    return false;
  }
  entry.count += 1;
  windowCountsByKey.set(key, entry);

  if (windowCountsByKey.size > 500) {
    for (const [k, v] of windowCountsByKey) {
      if (now - v.start >= windowMs * 2) windowCountsByKey.delete(k);
    }
  }
  return true;
}

function generateRoomCode() {
  const chars = ROOM_CODE_ALPHABET;
  let code = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < 6; i++) {
      code += chars[bytes[i] % chars.length];
    }
    return code;
  }
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function normalizePlayerStatus(player) {
  if (!player || typeof player !== 'object') return 'finished';
  const s = typeof player.status === 'string' ? player.status.trim().toLowerCase() : '';
  if (ALLOWED_PLAYER_STATUSES.has(s)) return s;
  // Backwards compatibility with rooms saved before presence tracking
  return Number(player.finishedAt) > 0 ? 'finished' : 'lobby';
}

function sortRoomPlayers(players) {
  if (!Array.isArray(players)) return [];
  const statusRank = { finished: 0, playing: 1, lobby: 2 };
  return players.slice().sort((a, b) => {
    const sa = normalizePlayerStatus(a);
    const sb = normalizePlayerStatus(b);
    if (statusRank[sa] !== statusRank[sb]) {
      return statusRank[sa] - statusRank[sb];
    }
    if (sa === 'finished') {
      const scoreDiff = (Number(b.score) || 0) - (Number(a.score) || 0);
      if (scoreDiff !== 0) return scoreDiff;
      const timeDiff = (Number(a.finishedAt) || 0) - (Number(b.finishedAt) || 0);
      if (timeDiff !== 0) return timeDiff;
      return (Number(b.depth) || 0) - (Number(a.depth) || 0);
    }
    if (sa === 'playing') {
      const ansDiff = (Number(b.answeredCount) || 0) - (Number(a.answeredCount) || 0);
      if (ansDiff !== 0) return ansDiff;
      const rndDiff = (Number(b.currentRound) || 0) - (Number(a.currentRound) || 0);
      if (rndDiff !== 0) return rndDiff;
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
    }
    return (Number(a.joinedAt) || Number(a.updatedAt) || 0) - (Number(b.joinedAt) || Number(b.updatedAt) || 0);
  });
}

function buildPublicRoomPayload(room, viewerId) {
  const totalRounds = Array.isArray(room.questionIds) ? room.questionIds.length : ROOM_QUESTIONS_COUNT;
  const sorted = sortRoomPlayers(room.players);
  const normViewer = typeof viewerId === 'string' && PLAYER_ID_RE.test(viewerId.trim()) ? viewerId.trim() : '';
  const viewerEntry = normViewer
    ? sorted.find((p) => p && String(p.playerId) === normViewer)
    : null;
  const viewerFinished = Boolean(viewerEntry && normalizePlayerStatus(viewerEntry) === 'finished');

  const publicPlayers = sorted.map((p) => {
    const status = normalizePlayerStatus(p);
    const isSelf = Boolean(normViewer && String(p.playerId) === normViewer);
    const answeredCount = status === 'finished'
      ? totalRounds
      : Math.max(0, Math.min(totalRounds, Number(p.answeredCount) || 0));
    const currentRound = status === 'finished'
      ? totalRounds
      : status === 'playing'
        ? Math.max(1, Math.min(totalRounds, Number(p.currentRound) || (answeredCount + 1)))
        : 0;
    const base = {
      playerId: String(p.playerId || ''),
      name: String(p.name || 'Игрок'),
      buddyId: sanitizeBuddyId(p.buddyId),
      status,
      currentRound,
      answeredCount,
      totalRounds,
      score: status === 'finished' ? (Number(p.score) || 0) : 0,
      depth: status === 'finished' ? (Number(p.depth) || 0) : 0,
      joinedAt: Number(p.joinedAt) || Number(p.finishedAt) || 0,
      updatedAt: Number(p.updatedAt) || Number(p.finishedAt) || 0,
      finishedAt: status === 'finished' ? (Number(p.finishedAt) || 0) : 0,
    };
    // Anti-spoiler: only expose round-by-round answers of finished players once the viewer has also finished.
    if (status === 'finished' && Array.isArray(p.rounds) && (viewerFinished || isSelf)) {
      base.rounds = p.rounds;
    }
    return base;
  });

  return {
    ...room,
    viewerFinished,
    players: publicPlayers,
  };
}

function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return '';
  }
  const norm = decoded.trim().toUpperCase();
  return ROOM_CODE_RE.test(norm) ? norm : '';
}

function sanitizeBuddyId(raw) {
  const cleaned = cleanText(raw, 32).toLowerCase();
  return BUDDY_ID_RE.test(cleaned) ? cleaned : 'krillion';
}

function sanitizeRounds(rawRounds, allowedPromptIds) {
  if (!Array.isArray(rawRounds)) return [];
  const allowedSet = new Set(allowedPromptIds);
  const out = [];
  const limit = Math.min(rawRounds.length, allowedPromptIds.length);
  for (let i = 0; i < limit; i++) {
    const item = rawRounds[i];
    if (!item || typeof item !== 'object') continue;
    const promptId = cleanText(item.promptId, 64);
    if (!promptId || !allowedSet.has(promptId)) continue;
    const rawTier = cleanText(item.tier, 20).toLowerCase();
    const tier = ALLOWED_TIERS.has(rawTier) ? rawTier : 'miss';
    const pts = Number.isFinite(Number(item.pts)) ? Math.max(0, Math.min(100, Math.round(Number(item.pts)))) : 0;
    const depth = Number.isFinite(Number(item.depth)) ? Math.max(0, Math.min(1000, Math.round(Number(item.depth)))) : 0;
    const answer = item.answer == null ? null : cleanText(String(item.answer), 100) || null;
    out.push({ promptId, answer, tier, pts, depth });
  }
  return out;
}

async function handleCreateRoom(request, env, origin) {
  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ ok: false, error: 'Запрещённый источник запроса.' }, 403, origin);
  }
  if (!env.ROOMS_KV) {
    return jsonResponse({ ok: false, error: 'rooms_kv_not_configured' }, 503, origin);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!checkWindowRateLimit('rooms_create', clientIp, ROOM_CREATE_WINDOW_SEC, ROOM_CREATE_MAX_REQ)) {
    return jsonResponse({ ok: false, error: 'Слишком много запросов. Попробуйте через минуту.' }, 429, origin);
  }

  const parsed = await readJsonWithLimit(request, MAX_ROOM_BODY_BYTES);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);
  }
  const payload = parsed.data;

  const mode = cleanText(payload.mode || 'random', 20).toLowerCase();
  if (!ALLOWED_ROOM_MODES.has(mode)) {
    return jsonResponse({ ok: false, error: 'Некорректный режим комнаты.' }, 400, origin);
  }

  let themeId = null;
  if (payload.themeId !== undefined && payload.themeId !== null && payload.themeId !== '') {
    const t = cleanText(String(payload.themeId), 64);
    if (!THEME_ID_RE.test(t)) {
      return jsonResponse({ ok: false, error: 'Некорректный идентификатор темы.' }, 400, origin);
    }
    themeId = t;
  }
  const themeTitle = payload.themeTitle ? cleanText(String(payload.themeTitle), 80) : null;

  if (!Array.isArray(payload.questionIds) || payload.questionIds.length !== ROOM_QUESTIONS_COUNT) {
    return jsonResponse(
      { ok: false, error: `Комната должна содержать ровно ${ROOM_QUESTIONS_COUNT} вопросов.` },
      400,
      origin
    );
  }

  const questionIds = [];
  const seenQ = new Set();
  for (const rawQ of payload.questionIds) {
    const qid = typeof rawQ === 'string' ? rawQ.trim() : '';
    if (!PROMPT_ID_RE.test(qid) || seenQ.has(qid)) {
      return jsonResponse({ ok: false, error: 'Некорректный или дублирующийся список вопросов.' }, 400, origin);
    }
    seenQ.add(qid);
    questionIds.push(qid);
  }

  const creatorName = cleanText(payload.creatorName, 24) || 'Капитан';
  const creatorBuddy = sanitizeBuddyId(payload.creatorBuddy);
  const rawCreatorId = typeof payload.creatorPlayerId === 'string' ? payload.creatorPlayerId.trim() : '';
  const creatorPlayerId = PLAYER_ID_RE.test(rawCreatorId) ? rawCreatorId : '';

  let code = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = generateRoomCode();
    const existing = await env.ROOMS_KV.get(`room:${candidate}`).catch(() => null);
    if (!existing) {
      code = candidate;
      break;
    }
  }
  if (!code) {
    return jsonResponse({ ok: false, error: 'Не удалось сгенерировать код комнаты. Попробуйте снова.' }, 503, origin);
  }

  const now = Date.now();
  const initialPlayers = creatorPlayerId
    ? [
        {
          playerId: creatorPlayerId,
          name: creatorName,
          buddyId: creatorBuddy,
          status: 'lobby',
          currentRound: 0,
          answeredCount: 0,
          score: 0,
          depth: 0,
          rounds: [],
          joinedAt: now,
          updatedAt: now,
          finishedAt: 0,
        },
      ]
    : [];

  const room = {
    code,
    mode,
    themeId,
    themeTitle,
    questionIds,
    creatorName,
    creatorBuddy,
    createdAt: now,
    expiresAt: now + ROOM_TTL_SECONDS * 1000,
    players: initialPlayers,
  };

  const putRes = await safeKvPut(env.ROOMS_KV, `room:${code}`, JSON.stringify(room), {
    expirationTtl: ROOM_TTL_SECONDS,
  });
  if (!putRes.ok) {
    return jsonResponse(
      { ok: false, error: putRes.quotaExceeded ? 'kv_quota_exceeded' : 'kv_write_failed' },
      503,
      origin
    );
  }

  const publicRoom = buildPublicRoomPayload(room, creatorPlayerId);
  return jsonResponse({ ok: true, code, room: publicRoom }, 201, origin);
}

async function handleGetRoom(request, env, origin, rawCode, viewerId = '') {
  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ ok: false, error: 'Запрещённый источник запроса.' }, 403, origin);
  }
  if (!env.ROOMS_KV) {
    return jsonResponse({ ok: false, error: 'rooms_kv_not_configured' }, 503, origin);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!checkWindowRateLimit('rooms_get', clientIp, ROOM_GET_WINDOW_SEC, ROOM_GET_MAX_REQ)) {
    return jsonResponse({ ok: false, error: 'Слишком частые запросы.' }, 429, origin);
  }

  const code = normalizeRoomCode(rawCode);
  if (!code) {
    return jsonResponse({ ok: false, error: 'room_not_found' }, 404, origin);
  }

  const room = await env.ROOMS_KV.get(`room:${code}`, { type: 'json' }).catch(() => null);
  if (!room || !Array.isArray(room.questionIds)) {
    return jsonResponse({ ok: false, error: 'room_not_found' }, 404, origin);
  }

  const enrichedRoom = await overlayLiveProgress(room);
  const publicRoom = buildPublicRoomPayload(enrichedRoom, viewerId);
  return jsonResponse(
    {
      ok: true,
      code,
      room: publicRoom,
    },
    200,
    origin
  );
}

async function handlePresenceRoom(request, env, origin, rawCode) {
  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ ok: false, error: 'Запрещённый источник запроса.' }, 403, origin);
  }
  if (!env.ROOMS_KV) {
    return jsonResponse({ ok: false, error: 'rooms_kv_not_configured' }, 503, origin);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!checkWindowRateLimit('rooms_presence', clientIp, ROOM_PRESENCE_WINDOW_SEC, ROOM_PRESENCE_MAX_REQ)) {
    return jsonResponse({ ok: false, error: 'Слишком частые обновления статуса.' }, 429, origin);
  }

  const code = normalizeRoomCode(rawCode);
  if (!code) {
    return jsonResponse({ ok: false, error: 'room_not_found' }, 404, origin);
  }

  const room = await env.ROOMS_KV.get(`room:${code}`, { type: 'json' }).catch(() => null);
  if (!room || !Array.isArray(room.questionIds)) {
    return jsonResponse({ ok: false, error: 'room_not_found' }, 404, origin);
  }

  const parsed = await readJsonWithLimit(request, MAX_ROOM_BODY_BYTES);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);
  }
  const payload = parsed.data;

  const playerId = typeof payload.playerId === 'string' ? payload.playerId.trim() : '';
  if (!PLAYER_ID_RE.test(playerId)) {
    return jsonResponse({ ok: false, error: 'Некорректный идентификатор игрока.' }, 400, origin);
  }

  const name = cleanText(payload.name, 24) || 'Гость';
  const buddyId = sanitizeBuddyId(payload.buddyId);
  const reqStatus = cleanText(payload.status || 'lobby', 16).toLowerCase();
  if (reqStatus !== 'lobby' && reqStatus !== 'playing') {
    return jsonResponse({ ok: false, error: 'Некорректный статус игрока.' }, 400, origin);
  }

  const totalRounds = room.questionIds.length;
  const rawRound = Number(payload.currentRound);
  const rawAnswered = Number(payload.answeredCount);
  const answeredCount = Number.isFinite(rawAnswered)
    ? Math.max(0, Math.min(totalRounds, Math.round(rawAnswered)))
    : 0;
  const currentRound = reqStatus === 'playing'
    ? (Number.isFinite(rawRound) ? Math.max(1, Math.min(totalRounds, Math.round(rawRound))) : Math.min(totalRounds, answeredCount + 1))
    : 0;

  const players = Array.isArray(room.players) ? room.players.slice() : [];
  const existingIdx = players.findIndex((p) => p && String(p.playerId) === playerId);
  const now = Date.now();
  let needsKvWrite = false;

  if (existingIdx !== -1) {
    const prev = players[existingIdx];
    const prevStatus = normalizePlayerStatus(prev);
    const resolvedName = payload.name ? name : (prev.name || name);
    const prevBuddy = sanitizeBuddyId(prev.buddyId);
    const profileChanged = resolvedName !== String(prev.name || '') || buddyId !== prevBuddy;

    // Never overwrite a finished or playing player's state when they reopen the lobby.
    if ((prevStatus === 'finished' || prevStatus === 'playing') && reqStatus === 'lobby') {
      if (profileChanged) {
        players[existingIdx] = {
          ...prev,
          name: resolvedName,
          buddyId,
          updatedAt: now,
        };
        needsKvWrite = true;
      }
    } else if (prevStatus === 'lobby' && reqStatus === 'lobby') {
      if (profileChanged) {
        players[existingIdx] = {
          ...prev,
          name: resolvedName,
          buddyId,
          updatedAt: now,
        };
        needsKvWrite = true;
      }
    } else if (prevStatus === 'playing' && reqStatus === 'playing') {
      // Mid-game round progress: keep in free Edge Cache + isolate Map to preserve the 1,000/day KV write quota.
      await setLiveProgress(code, playerId, { currentRound, answeredCount, updatedAt: now });
      players[existingIdx] = {
        ...prev,
        name: resolvedName,
        buddyId,
        currentRound,
        answeredCount,
        updatedAt: now,
      };
      needsKvWrite = profileChanged;
    } else {
      // Durable status transition (lobby -> playing, or finished -> playing on replay).
      await setLiveProgress(code, playerId, { currentRound, answeredCount, updatedAt: now });
      players[existingIdx] = {
        ...prev,
        playerId,
        name: resolvedName,
        buddyId,
        status: reqStatus,
        currentRound,
        answeredCount,
        score: prevStatus === 'finished' && reqStatus === 'playing' ? 0 : (Number(prev.score) || 0),
        depth: prevStatus === 'finished' && reqStatus === 'playing' ? 0 : (Number(prev.depth) || 0),
        rounds: prevStatus === 'finished' && reqStatus === 'playing' ? [] : (Array.isArray(prev.rounds) ? prev.rounds : []),
        joinedAt: Number(prev.joinedAt) || now,
        updatedAt: now,
        finishedAt: reqStatus === 'playing' ? 0 : (Number(prev.finishedAt) || 0),
      };
      needsKvWrite = true;
    }
  } else {
    if (players.length >= MAX_ROOM_PLAYERS) {
      return jsonResponse({ ok: false, error: 'room_full' }, 409, origin);
    }
    if (reqStatus === 'playing') {
      await setLiveProgress(code, playerId, { currentRound, answeredCount, updatedAt: now });
    }
    players.push({
      playerId,
      name,
      buddyId,
      status: reqStatus,
      currentRound,
      answeredCount,
      score: 0,
      depth: 0,
      rounds: [],
      joinedAt: now,
      updatedAt: now,
      finishedAt: 0,
    });
    needsKvWrite = true;
  }

  const sortedPlayers = sortRoomPlayers(players);
  const updatedRoom = {
    ...room,
    players: sortedPlayers,
  };

  if (needsKvWrite) {
    const remainingTtl = room.expiresAt
      ? Math.max(60, Math.min(ROOM_TTL_SECONDS, Math.ceil((room.expiresAt - now) / 1000)))
      : ROOM_TTL_SECONDS;

    const putRes = await safeKvPut(env.ROOMS_KV, `room:${code}`, JSON.stringify(updatedRoom), {
      expirationTtl: remainingTtl,
    });
    if (!putRes.ok) {
      return jsonResponse(
        { ok: false, error: putRes.quotaExceeded ? 'kv_quota_exceeded' : 'kv_write_failed' },
        503,
        origin
      );
    }
  }

  const enrichedRoom = await overlayLiveProgress(updatedRoom);
  const publicRoom = buildPublicRoomPayload(enrichedRoom, playerId);
  return jsonResponse({ ok: true, code, room: publicRoom, players: publicRoom.players }, 200, origin);
}

async function handleSubmitRoom(request, env, origin, rawCode) {
  if (!isAllowedOrigin(origin)) {
    return jsonResponse({ ok: false, error: 'Запрещённый источник запроса.' }, 403, origin);
  }
  if (!env.ROOMS_KV) {
    return jsonResponse({ ok: false, error: 'rooms_kv_not_configured' }, 503, origin);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!checkWindowRateLimit('rooms_submit', clientIp, ROOM_SUBMIT_WINDOW_SEC, ROOM_SUBMIT_MAX_REQ)) {
    return jsonResponse({ ok: false, error: 'Слишком частая отправка результатов.' }, 429, origin);
  }

  const code = normalizeRoomCode(rawCode);
  if (!code) {
    return jsonResponse({ ok: false, error: 'room_not_found' }, 404, origin);
  }

  const room = await env.ROOMS_KV.get(`room:${code}`, { type: 'json' }).catch(() => null);
  if (!room || !Array.isArray(room.questionIds)) {
    return jsonResponse({ ok: false, error: 'room_not_found' }, 404, origin);
  }

  const parsed = await readJsonWithLimit(request, MAX_ROOM_BODY_BYTES);
  if (parsed.error) {
    return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);
  }
  const payload = parsed.data;

  const playerId = typeof payload.playerId === 'string' ? payload.playerId.trim() : '';
  if (!PLAYER_ID_RE.test(playerId)) {
    return jsonResponse({ ok: false, error: 'Некорректный идентификатор игрока.' }, 400, origin);
  }

  const name = cleanText(payload.name, 24);
  if (!name) {
    return jsonResponse({ ok: false, error: 'Укажите имя игрока.' }, 400, origin);
  }

  const buddyId = sanitizeBuddyId(payload.buddyId);
  const totalRounds = room.questionIds.length;
  const maxScore = totalRounds * 100;
  const maxDepth = totalRounds * 1000;

  const score = Number(payload.score);
  const depth = Number(payload.depth);
  if (
    !Number.isFinite(score) || !Number.isInteger(score) || score < 0 || score > maxScore ||
    !Number.isFinite(depth) || !Number.isInteger(depth) || depth < 0 || depth > maxDepth
  ) {
    return jsonResponse({ ok: false, error: 'Некорректные значения очков или глубины.' }, 400, origin);
  }

  const rounds = sanitizeRounds(payload.rounds, room.questionIds);
  const players = Array.isArray(room.players) ? room.players.slice() : [];
  const existingIdx = players.findIndex((p) => p && String(p.playerId) === playerId);
  const finishedAt = Date.now();
  const prevJoinedAt = existingIdx !== -1 ? (Number(players[existingIdx].joinedAt) || finishedAt) : finishedAt;

  const entry = {
    playerId,
    name,
    buddyId,
    status: 'finished',
    currentRound: totalRounds,
    answeredCount: totalRounds,
    score,
    depth,
    rounds,
    joinedAt: prevJoinedAt,
    updatedAt: finishedAt,
    finishedAt,
  };

  if (existingIdx !== -1) {
    players[existingIdx] = entry;
  } else {
    if (players.length >= MAX_ROOM_PLAYERS) {
      return jsonResponse({ ok: false, error: 'room_full' }, 409, origin);
    }
    players.push(entry);
  }

  const sortedPlayers = sortRoomPlayers(players);
  const updatedRoom = {
    ...room,
    players: sortedPlayers,
  };

  const remainingTtl = room.expiresAt
    ? Math.max(60, Math.min(ROOM_TTL_SECONDS, Math.ceil((room.expiresAt - Date.now()) / 1000)))
    : ROOM_TTL_SECONDS;

  const putRes = await safeKvPut(env.ROOMS_KV, `room:${code}`, JSON.stringify(updatedRoom), {
    expirationTtl: remainingTtl,
  });
  if (!putRes.ok) {
    return jsonResponse(
      { ok: false, error: putRes.quotaExceeded ? 'kv_quota_exceeded' : 'kv_write_failed' },
      503,
      origin
    );
  }

  await clearLiveProgress(code, playerId);
  const enrichedRoom = await overlayLiveProgress(updatedRoom);
  const publicRoom = buildPublicRoomPayload(enrichedRoom, playerId);
  return jsonResponse({ ok: true, code, room: publicRoom, players: publicRoom.players }, 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method === 'POST' && (url.pathname === '/' || url.pathname === '/feedback')) {
      return handleFeedback(request, env, origin);
    }

    if (request.method === 'POST' && url.pathname === '/replies') {
      return handleRepliesQuery(request, env, origin);
    }

    if (request.method === 'POST' && url.pathname === '/api/rooms') {
      return handleCreateRoom(request, env, origin);
    }

    const presenceMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/presence$/);
    if (request.method === 'POST' && presenceMatch) {
      return handlePresenceRoom(request, env, origin, presenceMatch[1]);
    }

    const submitMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/submit$/);
    if (request.method === 'POST' && submitMatch) {
      return handleSubmitRoom(request, env, origin, submitMatch[1]);
    }

    const roomMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (request.method === 'GET' && roomMatch) {
      const viewerId = url.searchParams.get('viewerId') || '';
      return handleGetRoom(request, env, origin, roomMatch[1], viewerId);
    }

    if (request.method === 'POST' && url.pathname === '/webhook') {
      return handleTelegramWebhook(request, env);
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse(
        {
          ok: true,
          service: 'krillion-feedback-bot',
          kv: Boolean(env.REPORTS_KV),
          roomsKv: Boolean(env.ROOMS_KV),
        },
        200,
        origin
      );
    }

    return jsonResponse({ ok: false, error: 'Not Found' }, 404, origin);
  },
};
