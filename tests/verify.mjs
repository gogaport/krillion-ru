import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

import worker from '../bot/worker.js';

function loadDataModule() {
  const code = fs.readFileSync(path.join(ROOT, 'data.js'), 'utf8');
  const win = {};
  const fn = new Function('window', code);
  fn(win);
  return win.KRILLION_DATA;
}

class MockKV {
  constructor() {
    this.store = new Map();
    this.ttls = new Map();
  }
  async get(key, opts) {
    if (!this.store.has(key)) return null;
    const val = this.store.get(key);
    if (opts && opts.type === 'json') {
      return JSON.parse(val);
    }
    return val;
  }
  async put(key, value, opts = {}) {
    this.store.set(key, String(value));
    if (opts && typeof opts.expirationTtl === 'number') {
      this.ttls.set(key, opts.expirationTtl);
    }
  }
  async delete(key) {
    this.store.delete(key);
    this.ttls.delete(key);
  }
}

const VALID_ORIGIN = 'https://krillion-ru.online';
let ipCounter = 1;
function nextIp() {
  ipCounter += 1;
  return `198.51.100.${ipCounter % 250}`;
}

function makeReq(method, pathname, { body, origin = VALID_ORIGIN, headers = {}, ip = nextIp() } = {}) {
  const hdrs = new Headers(headers);
  if (origin !== null) hdrs.set('Origin', origin);
  if (ip) hdrs.set('CF-Connecting-IP', ip);
  if (body !== undefined && !hdrs.has('Content-Type')) {
    hdrs.set('Content-Type', 'application/json');
  }
  return new Request(`https://worker.example${pathname}`, {
    method,
    headers: hdrs,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

test('data.js: every curated theme has >= 7 unique valid question IDs with db files and covers all 385 prompts', () => {
  const DATA = loadDataModule();
  assert.ok(Array.isArray(DATA.PROMPTS) && DATA.PROMPTS.length === 385, 'Expected 385 PROMPTS to be loaded');
  assert.ok(Array.isArray(DATA.THEMES) && DATA.THEMES.length >= 7, 'Expected curated THEMES');

  const promptIds = new Set(DATA.PROMPTS.map((p) => p.id));
  const seenAcrossThemes = new Set();

  for (const theme of DATA.THEMES) {
    assert.ok(theme.id && theme.title && theme.icon, `Theme missing metadata: ${theme.id}`);
    assert.ok(Array.isArray(theme.promptIds), `Theme ${theme.id} promptIds must be array`);
    assert.ok(
      theme.promptIds.length >= 7,
      `Theme ${theme.id} has only ${theme.promptIds.length} questions (need >= 7)`
    );

    const uniqueInTheme = new Set(theme.promptIds);
    assert.equal(uniqueInTheme.size, theme.promptIds.length, `Duplicate prompt IDs in theme ${theme.id}`);

    for (const pid of theme.promptIds) {
      assert.ok(promptIds.has(pid), `Theme ${theme.id} references unknown prompt ID: ${pid}`);
      assert.ok(
        fs.existsSync(path.join(ROOT, 'db', `${pid}.json`)),
        `Missing db/${pid}.json for theme ${theme.id}`
      );
      assert.ok(!seenAcrossThemes.has(pid), `Prompt ${pid} duplicated across themes`);
      seenAcrossThemes.add(pid);
    }

    const sampled = DATA.getThemePrompts(theme.id, 7);
    assert.equal(sampled.length, 7, `getThemePrompts(${theme.id}) must return 7 prompts`);
    assert.equal(new Set(sampled.map((p) => p.id)).size, 7, `getThemePrompts(${theme.id}) must be unique`);
  }

  assert.equal(seenAcrossThemes.size, promptIds.size, 'All prompts should be categorized into THEMES');

  // Verify existing Expeditions still intact
  assert.equal(DATA.EXPEDITIONS.length, 16, 'Expected 16 Expeditions preserved');
  for (const exp of DATA.EXPEDITIONS) {
    const expPrompts = DATA.getExpeditionPrompts(exp.id);
    assert.equal(expPrompts.length, 7, `Expedition ${exp.id} must resolve 7 valid prompts`);
  }
});

test('data.js: archive date selection is deterministic across past dates and does not mutate daily state', () => {
  const DATA = loadDataModule();

  // Epoch is 2026-11-06 -> Dive #1
  assert.equal(DATA.getDiveNumberForIsoDate('2026-11-06'), 1);
  assert.equal(DATA.getDiveDateIso(1), '2026-11-06');
  assert.equal(DATA.getDiveDateLabel(1), '06.11.2026');

  // Pre-epoch and invalid dates return null / empty
  assert.equal(DATA.getDiveNumberForIsoDate('2026-11-05'), null);
  assert.equal(DATA.getDiveNumberForIsoDate('2026-02-30'), null);
  assert.deepEqual(DATA.getArchivePromptsForDate('2026-11-05'), []);

  const testDates = [
    '2026-11-06', // #1 (locked schedule)
    '2026-11-15', // #10 (locked schedule)
    '2026-11-21', // #16 (mixed deck)
    '2026-12-08', // #33 (end of mixed deck)
    '2026-12-09', // #34 (epoch 0)
    '2026-12-25', // #50 (yesterday relative to 2026-12-26)
  ];

  const todayNum = DATA.getTodayDiveNumber();
  const todayBefore = DATA.getDailyPrompts(todayNum).map((p) => p.id);

  const firstPass = new Map();
  for (const iso of testDates) {
    const diveNum = DATA.getDiveNumberForIsoDate(iso);
    assert.ok(diveNum >= 1, `Expected valid dive number for ${iso}`);
    assert.equal(DATA.getDiveDateIso(diveNum), iso, `ISO round-trip failed for ${iso}`);
    assert.match(DATA.getDiveDateLabel(diveNum), /^\d{2}\.\d{2}\.\d{4}$/);

    const prompts = DATA.getArchivePromptsForDate(iso);
    assert.equal(prompts.length, 7, `Expected 7 prompts for ${iso}`);
    const ids = prompts.map((p) => p.id);
    assert.equal(new Set(ids).size, 7, `Expected 7 unique prompts for ${iso}`);
    assert.deepEqual(
      ids,
      DATA.getDailyPrompts(diveNum).map((p) => p.id),
      `Archive prompts for ${iso} must match deterministic daily selection for #${diveNum}`
    );
    firstPass.set(iso, ids);
  }

  // Second pass must be 100% identical (deterministic)
  for (const iso of testDates) {
    const secondIds = DATA.getArchivePromptsForDate(iso).map((p) => p.id);
    assert.deepEqual(secondIds, firstPass.get(iso), `Non-deterministic archive selection for ${iso}`);
  }

  // Today's daily selection must be completely unaffected
  const todayAfter = DATA.getDailyPrompts(todayNum).map((p) => p.id);
  assert.deepEqual(todayAfter, todayBefore, 'Daily selection must remain untouched after archive queries');
});

test('worker.js: returns 503 rooms_kv_not_configured when ROOMS_KV binding is missing', async () => {
  const DATA = loadDataModule();
  const qIds = DATA.PROMPTS.slice(0, 7).map((p) => p.id);

  const rCreate = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      body: { mode: 'random', questionIds: qIds, creatorName: 'Тестер', creatorBuddy: 'krillion' },
    }),
    {}
  );
  assert.equal(rCreate.status, 503);
  const dCreate = await rCreate.json();
  assert.equal(dCreate.error, 'rooms_kv_not_configured');

  const rGet = await worker.fetch(makeReq('GET', '/api/rooms/KR7X2M'), {});
  assert.equal(rGet.status, 503);
  const dGet = await rGet.json();
  assert.equal(dGet.error, 'rooms_kv_not_configured');

  const rSub = await worker.fetch(
    makeReq('POST', '/api/rooms/KR7X2M/submit', {
      body: { playerId: 'p_123456', name: 'Тестер', buddyId: 'krillion', score: 300, depth: 3000, rounds: [] },
    }),
    {}
  );
  assert.equal(rSub.status, 503);
  const dSub = await rSub.json();
  assert.equal(dSub.error, 'rooms_kv_not_configured');

  const rHealth = await worker.fetch(makeReq('GET', '/health'), {});
  assert.equal(rHealth.status, 200);
  const dHealth = await rHealth.json();
  assert.equal(dHealth.ok, true);
  assert.equal(dHealth.roomsKv, false);
});

test('worker.js: enforces Origin allowlist across room and feedback endpoints', async () => {
  const env = { ROOMS_KV: new MockKV() };
  const DATA = loadDataModule();
  const qIds = DATA.PROMPTS.slice(0, 7).map((p) => p.id);

  const badCreate = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      origin: 'https://evil-site.example',
      body: { mode: 'random', questionIds: qIds, creatorName: 'Хакер' },
    }),
    env
  );
  assert.equal(badCreate.status, 403);

  const badGet = await worker.fetch(
    makeReq('GET', '/api/rooms/KR7X2M', { origin: 'https://evil-site.example' }),
    env
  );
  assert.equal(badGet.status, 403);

  const badSubmit = await worker.fetch(
    makeReq('POST', '/api/rooms/KR7X2M/submit', {
      origin: 'https://evil-site.example',
      body: { playerId: 'p_1111', name: 'Хакер', score: 100, depth: 1000 },
    }),
    env
  );
  assert.equal(badSubmit.status, 403);

  const badFeedback = await worker.fetch(
    makeReq('POST', '/feedback', {
      origin: 'https://evil-site.example',
      body: { description: 'test' },
    }),
    env
  );
  assert.equal(badFeedback.status, 403);
});

test('worker.js: full room lifecycle (create, get, submit, sorting, dedup, validation, 404, 50-player cap)', async () => {
  const kv = new MockKV();
  const env = { ROOMS_KV: kv };
  const DATA = loadDataModule();
  const theme = DATA.THEMES[0];
  const qIds = theme.promptIds.slice(0, 7);

  // 1. Health reports roomsKv: true
  const healthRes = await worker.fetch(makeReq('GET', '/health'), env);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.roomsKv, true);

  // 2. Invalid create payloads -> 400
  const badLenRes = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      body: { mode: 'random', questionIds: qIds.slice(0, 3), creatorName: 'Алиса' },
    }),
    env
  );
  assert.equal(badLenRes.status, 400);

  const dupQRes = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      body: { mode: 'random', questionIds: [qIds[0], qIds[0], ...qIds.slice(2)], creatorName: 'Алиса' },
    }),
    env
  );
  assert.equal(dupQRes.status, 400);

  // 3. Create valid themed room
  const createRes = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      body: {
        mode: 'theme',
        themeId: theme.id,
        themeTitle: `${theme.icon} ${theme.title}`,
        questionIds: qIds,
        creatorName: 'Алиса',
        creatorBuddy: 'cosmic-krill',
      },
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const createJson = await createRes.json();
  assert.equal(createJson.ok, true);
  assert.match(createJson.code, /^[A-Z0-9]{6}$/);
  assert.deepEqual(createJson.room.questionIds, qIds);
  assert.equal(createJson.room.themeId, theme.id);
  assert.equal(createJson.room.creatorName, 'Алиса');
  assert.equal(kv.ttls.get(`room:${createJson.code}`), 7 * 24 * 60 * 60);

  const code = createJson.code;

  // 4. Invalid / nonexistent codes -> 404
  const notFoundRes = await worker.fetch(makeReq('GET', '/api/rooms/ZZZZZZ'), env);
  assert.equal(notFoundRes.status, 404);
  assert.equal((await notFoundRes.json()).error, 'room_not_found');

  const malformedCodeRes = await worker.fetch(makeReq('GET', '/api/rooms/BAD!'), env);
  assert.equal(malformedCodeRes.status, 404);

  // 5. GET created room (lowercase code should also normalize to uppercase)
  const getRes = await worker.fetch(makeReq('GET', `/api/rooms/${code.toLowerCase()}`), env);
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.code, code);
  assert.deepEqual(getJson.room.players, []);

  // 6. Invalid submit bounds -> 400
  const oobRes = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      body: { playerId: 'p_alice_01', name: 'Алиса', buddyId: 'krillion', score: 999, depth: 9990, rounds: [] },
    }),
    env
  );
  assert.equal(oobRes.status, 400);

  // 7. Submit 3 players (test sorting by score desc, then finishedAt asc)
  const sub1 = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      body: {
        playerId: 'p_bob_001',
        name: 'Боб',
        buddyId: 'rare',
        score: 420,
        depth: 4200,
        rounds: [{ promptId: qIds[0], answer: 'Шрек', tier: 'schooler', pts: 30, depth: 300 }],
      },
    }),
    env
  );
  assert.equal(sub1.status, 200);

  await new Promise((r) => setTimeout(r, 15));

  const sub2 = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      body: {
        playerId: 'p_alice_01',
        name: 'Алиса',
        buddyId: 'cosmic-krill',
        score: 580,
        depth: 5800,
        rounds: [{ promptId: qIds[0], answer: 'Ранго', tier: 'krillion', pts: 100, depth: 1000 }],
      },
    }),
    env
  );
  assert.equal(sub2.status, 200);

  await new Promise((r) => setTimeout(r, 15));

  const sub3 = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      body: {
        playerId: 'p_charlie',
        name: 'Чарли',
        buddyId: 'deepcut',
        score: 420,
        depth: 4200,
        rounds: [],
      },
    }),
    env
  );
  assert.equal(sub3.status, 200);
  const sub3Json = await sub3.json();
  assert.deepEqual(
    sub3Json.players.map((p) => p.playerId),
    ['p_alice_01', 'p_bob_001', 'p_charlie'],
    'Leaderboard should sort by score desc, then finishedAt asc'
  );

  // 8. Deduplicate / update existing playerId
  const subUpdate = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      body: {
        playerId: 'p_charlie',
        name: 'Чарли PRO',
        buddyId: 'king-kraken',
        score: 650,
        depth: 6500,
        rounds: [],
      },
    }),
    env
  );
  assert.equal(subUpdate.status, 200);
  const subUpdateJson = await subUpdate.json();
  assert.equal(subUpdateJson.players.length, 3, 'Should deduplicate existing playerId');
  assert.equal(subUpdateJson.players[0].playerId, 'p_charlie');
  assert.equal(subUpdateJson.players[0].score, 650);

  // 9. Enforce max 50 players cap
  for (let i = 4; i <= 50; i++) {
    const r = await worker.fetch(
      makeReq('POST', `/api/rooms/${code}/submit`, {
        body: {
          playerId: `p_fill_${String(i).padStart(3, '0')}`,
          name: `Игрок ${i}`,
          buddyId: 'krillion',
          score: 100 + i,
          depth: (100 + i) * 10,
          rounds: [],
        },
      }),
      env
    );
    assert.equal(r.status, 200, `Expected player ${i} to be accepted`);
  }
  const overCapRes = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      body: {
        playerId: 'p_overflow_51',
        name: 'Лишний',
        buddyId: 'krillion',
        score: 700,
        depth: 7000,
        rounds: [],
      },
    }),
    env
  );
  assert.equal(overCapRes.status, 409);
  assert.equal((await overCapRes.json()).error, 'room_full');
});

test('worker.js: existing webhook fail-closed and feedback honeypot preserved', async () => {
  const whRes = await worker.fetch(
    makeReq('POST', '/webhook', { body: { message: { text: '/start' } }, origin: null }),
    {}
  );
  assert.equal(whRes.status, 503);

  const hpRes = await worker.fetch(
    makeReq('POST', '/feedback', {
      body: { website: 'https://spam.bot', description: 'buy now' },
    }),
    { BOT_TOKEN: 'fake', ADMIN_CHAT_ID: '123' }
  );
  assert.equal(hpRes.status, 200);
  assert.equal((await hpRes.json()).ok, true);
});

test('index.html: contains all required modal & feature hooks for Archive Calendar, Themes, and Duel Rooms', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const requiredIds = [
    'archive-backdrop',
    'archive-summary',
    'archive-prev-month',
    'archive-month-label',
    'archive-next-month',
    'archive-calendar-grid',
    'archive-today-btn',
    'themes-backdrop',
    'themes-grid',
    'duel-backdrop',
    'duel-tabs',
    'duel-panel-create',
    'duel-create-name',
    'duel-create-pack',
    'duel-create-submit',
    'duel-panel-join',
    'duel-join-name',
    'duel-join-code',
    'duel-join-submit',
    'duel-panel-room',
    'duel-room-code',
    'duel-room-pack',
    'duel-room-meta',
    'duel-room-link',
    'duel-copy-link-btn',
    'duel-room-nick-input',
    'duel-start-btn',
    'duel-refresh-btn',
    'duel-leaderboard',
  ];
  for (const id of requiredIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing id="${id}"`);
  }
});

test('worker.js: live presence, playing round progress, non-downgrade, and anti-spoiler answer visibility', async () => {
  const kv = new MockKV();
  const env = { ROOMS_KV: kv };
  const DATA = loadDataModule();
  const qIds = DATA.THEMES[0].promptIds.slice(0, 7);

  // 1. Creator creates room with creatorPlayerId -> immediately visible in lobby
  const createRes = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      ip: '10.10.0.1',
      body: {
        mode: 'random',
        questionIds: qIds,
        creatorName: 'Гога',
        creatorBuddy: 'krillion',
        creatorPlayerId: 'player_host_01',
      },
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const { code, room: createdRoom } = await createRes.json();
  assert.equal(createdRoom.players.length, 1);
  assert.equal(createdRoom.players[0].playerId, 'player_host_01');
  assert.equal(createdRoom.players[0].status, 'lobby');
  assert.equal(createdRoom.viewerFinished, false);

  // 2. Friend joins via link/code -> calls /presence (status: lobby) -> visible immediately to host
  const joinRes = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/presence`, {
      ip: '10.10.0.2',
      body: {
        playerId: 'player_guest_02',
        name: 'Васян',
        buddyId: 'cosmic-krill',
        status: 'lobby',
      },
    }),
    env
  );
  assert.equal(joinRes.status, 200);
  const joinJson = await joinRes.json();
  assert.equal(joinJson.room.players.length, 2);
  assert.equal(joinJson.room.players.find((p) => p.playerId === 'player_guest_02').status, 'lobby');

  // 3. Friend enters game on round 3 (2 answered -> 5 remaining)
  const progRes = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/presence`, {
      ip: '10.10.0.2',
      body: {
        playerId: 'player_guest_02',
        name: 'Васян',
        buddyId: 'cosmic-krill',
        status: 'playing',
        currentRound: 3,
        answeredCount: 2,
      },
    }),
    env
  );
  assert.equal(progRes.status, 200);
  const progJson = await progRes.json();
  const guestPlaying = progJson.room.players.find((p) => p.playerId === 'player_guest_02');
  assert.equal(guestPlaying.status, 'playing');
  assert.equal(guestPlaying.currentRound, 3);
  assert.equal(guestPlaying.answeredCount, 2);
  // Playing player sorts before lobby player
  assert.equal(progJson.room.players[0].playerId, 'player_guest_02');
  assert.equal(progJson.room.players[1].playerId, 'player_host_01');

  // 4. Host finishes first with rounds
  const hostSubmit = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      ip: '10.10.0.1',
      body: {
        playerId: 'player_host_01',
        name: 'Гога',
        buddyId: 'krillion',
        score: 520,
        depth: 5200,
        rounds: [
          { promptId: qIds[0], answer: 'Редкий ответ Гоги', tier: 'rare', pts: 80, depth: 800 },
          { promptId: qIds[1], answer: 'Криллион Гоги', tier: 'krillion', pts: 100, depth: 1000 },
        ],
      },
    }),
    env
  );
  assert.equal(hostSubmit.status, 200);
  const hostSubmitJson = await hostSubmit.json();
  // Finished sorts before playing; host sees guest is still on round 3 with 2 answered
  assert.equal(hostSubmitJson.room.players[0].playerId, 'player_host_01');
  assert.equal(hostSubmitJson.room.players[0].status, 'finished');
  assert.equal(hostSubmitJson.room.players[1].playerId, 'player_guest_02');
  assert.equal(hostSubmitJson.room.players[1].status, 'playing');
  assert.equal(hostSubmitJson.room.players[1].answeredCount, 2);

  // 5. Anti-spoiler: guest is still playing -> GET with viewerId=guest MUST NOT expose host's rounds
  const guestPeek = await worker.fetch(
    makeReq('GET', `/api/rooms/${code}?viewerId=player_guest_02`, { ip: '10.10.0.2' }),
    env
  );
  assert.equal(guestPeek.status, 200);
  const guestPeekJson = await guestPeek.json();
  assert.equal(guestPeekJson.room.viewerFinished, false);
  const hostSeenByGuest = guestPeekJson.room.players.find((p) => p.playerId === 'player_host_01');
  assert.equal(hostSeenByGuest.rounds, undefined);

  // 6. Reopening lobby as finished host MUST NOT downgrade host's finished status or erase rounds
  const hostReopen = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/presence`, {
      ip: '10.10.0.1',
      body: {
        playerId: 'player_host_01',
        name: 'Гога',
        buddyId: 'krillion',
        status: 'lobby',
      },
    }),
    env
  );
  assert.equal(hostReopen.status, 200);
  const hostAfterReopen = (await hostReopen.json()).room.players.find((p) => p.playerId === 'player_host_01');
  assert.equal(hostAfterReopen.status, 'finished');
  assert.equal(hostAfterReopen.score, 520);
  assert.equal(hostAfterReopen.rounds.length, 2);

  // 7. Guest finishes -> now BOTH players can inspect each other's answers!
  const guestSubmit = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/submit`, {
      ip: '10.10.0.2',
      body: {
        playerId: 'player_guest_02',
        name: 'Васян',
        buddyId: 'cosmic-krill',
        score: 590,
        depth: 5900,
        rounds: [
          { promptId: qIds[0], answer: 'Ответ Васяна', tier: 'deepcut', pts: 90, depth: 900 },
          { promptId: qIds[1], answer: 'Второй Васяна', tier: 'rare', pts: 80, depth: 800 },
        ],
      },
    }),
    env
  );
  assert.equal(guestSubmit.status, 200);
  const guestSubmitJson = await guestSubmit.json();
  assert.equal(guestSubmitJson.room.viewerFinished, true);
  // Guest (590) ranks #1 ahead of Host (520), and sees Host's answers
  assert.equal(guestSubmitJson.room.players[0].playerId, 'player_guest_02');
  assert.equal(guestSubmitJson.room.players[1].playerId, 'player_host_01');
  assert.equal(guestSubmitJson.room.players[1].rounds[0].answer, 'Редкий ответ Гоги');

  // Host refreshes room -> sees Guest's answers too
  const hostRefresh = await worker.fetch(
    makeReq('GET', `/api/rooms/${code}?viewerId=player_host_01`, { ip: '10.10.0.1' }),
    env
  );
  assert.equal(hostRefresh.status, 200);
  const hostRefreshJson = await hostRefresh.json();
  assert.equal(hostRefreshJson.room.viewerFinished, true);
  assert.equal(hostRefreshJson.room.players[0].rounds[0].answer, 'Ответ Васяна');
  assert.equal(hostRefreshJson.room.players[1].rounds[0].answer, 'Редкий ответ Гоги');
});

test('worker.js: KV write conservation (0 writes on mid-round updates & unchanged lobby) and graceful quota error', async () => {
  let putCount = 0;
  class CountingKV extends MockKV {
    async put(key, value, opts) {
      putCount += 1;
      return super.put(key, value, opts);
    }
  }
  const kv = new CountingKV();
  const env = { ROOMS_KV: kv };
  const DATA = loadDataModule();
  const qIds = DATA.THEMES[0].promptIds.slice(0, 7);

  // 1. Create room (1 write)
  const createRes = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      ip: '10.20.0.1',
      body: {
        mode: 'random',
        questionIds: qIds,
        creatorName: 'Хост',
        creatorBuddy: 'krillion',
        creatorPlayerId: 'player_kv_host',
      },
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const { code } = await createRes.json();
  assert.equal(putCount, 1);

  // 2. Host reopens lobby with unchanged profile -> 0 extra writes
  const noopLobby = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/presence`, {
      ip: '10.20.0.1',
      body: { playerId: 'player_kv_host', name: 'Хост', buddyId: 'krillion', status: 'lobby' },
    }),
    env
  );
  assert.equal(noopLobby.status, 200);
  assert.equal(putCount, 1, 'Unchanged lobby reopen must not write to KV');

  // 3. Host transitions lobby -> playing round 1 (1 write -> total 2)
  const startPlay = await worker.fetch(
    makeReq('POST', `/api/rooms/${code}/presence`, {
      ip: '10.20.0.1',
      body: {
        playerId: 'player_kv_host',
        name: 'Хост',
        buddyId: 'krillion',
        status: 'playing',
        currentRound: 1,
        answeredCount: 0,
      },
    }),
    env
  );
  assert.equal(startPlay.status, 200);
  assert.equal(putCount, 2, 'lobby -> playing transition writes once to KV');

  // 4. Mid-game rounds 2..7 -> 0 KV writes, yet GET still reflects round 6 / answered 5
  for (let r = 2; r <= 6; r++) {
    const step = await worker.fetch(
      makeReq('POST', `/api/rooms/${code}/presence`, {
        ip: '10.20.0.1',
        body: {
          playerId: 'player_kv_host',
          name: 'Хост',
          buddyId: 'krillion',
          status: 'playing',
          currentRound: r,
          answeredCount: r - 1,
        },
      }),
      env
    );
    assert.equal(step.status, 200);
  }
  assert.equal(putCount, 2, 'Mid-round updates must use 0 KV writes');

  const getRoom = await worker.fetch(makeReq('GET', `/api/rooms/${code}`, { ip: '10.20.0.2' }), env);
  assert.equal(getRoom.status, 200);
  const getJson = await getRoom.json();
  const hostState = getJson.room.players.find((p) => p.playerId === 'player_kv_host');
  assert.equal(hostState.status, 'playing');
  assert.equal(hostState.currentRound, 6);
  assert.equal(hostState.answeredCount, 5);

  // 5. Quota exceeded error on KV put returns clean 503 kv_quota_exceeded
  const quotaKv = {
    async get() { return null; },
    async put() { throw new Error('KV put() limit exceeded for the day'); },
  };
  const quotaRes = await worker.fetch(
    makeReq('POST', '/api/rooms', {
      ip: '10.20.0.3',
      body: {
        mode: 'random',
        questionIds: qIds,
        creatorName: 'Тест',
        creatorBuddy: 'krillion',
        creatorPlayerId: 'player_kv_quota',
      },
    }),
    { ROOMS_KV: quotaKv }
  );
  assert.equal(quotaRes.status, 503);
  const quotaJson = await quotaRes.json();
  assert.equal(quotaJson.error, 'kv_quota_exceeded');
});


