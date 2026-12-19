// Muse gate: website (follow 3 accounts -> access code) + Telegram bot (code -> join channel -> Muse code).
// One process, no dependencies. Node 22.13+ (node:sqlite).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DIR = __dirname;
try { process.loadEnvFile(path.join(DIR, '.env')); } catch { /* no .env yet: website-only mode */ }

const cfg = JSON.parse(fs.readFileSync(process.env.GATE_CONFIG || path.join(DIR, 'config.json'), 'utf8'));
const PORT = Number(process.env.PORT || cfg.port);
const TOKEN = process.env.BOT_TOKEN || '';
const API = process.env.TELEGRAM_API || 'https://api.telegram.org';
const ADMINS = new Set((process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
const MUSE_RE = new RegExp(cfg.museCodePattern);
const CODES_PER_HOUR = 30; // per IP; generous because mobile carriers share IPs
let botUsername = '';

// ---------- storage ----------
const DB_FILE = process.env.GATE_DB || path.join(DIR, 'data', 'gate.db');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, opened INTEGER NOT NULL DEFAULT 0, code TEXT UNIQUE, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS users (
    tg_id INTEGER PRIMARY KEY, username TEXT, name TEXT,
    access_code TEXT NOT NULL UNIQUE, verified_at INTEGER NOT NULL,
    joined_at INTEGER, muse_code TEXT UNIQUE, done_at INTEGER);
`);
if (!db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'tried'))
  db.exec('ALTER TABLE sessions ADD COLUMN tried INTEGER NOT NULL DEFAULT 0');
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'paid_at'))
  db.exec('ALTER TABLE users ADD COLUMN paid_at INTEGER; ALTER TABLE users ADD COLUMN paid TEXT;');
const q = {
  byMuse: db.prepare('SELECT * FROM users WHERE muse_code = ?'),
  pay: db.prepare('UPDATE users SET paid_at = ?, paid = ? WHERE tg_id = ? AND paid_at IS NULL'),
  unpay: db.prepare('UPDATE users SET paid_at = NULL, paid = NULL WHERE tg_id = ?'),
  reopen: db.prepare('UPDATE users SET muse_code = NULL, done_at = NULL WHERE tg_id = ? AND paid_at IS NULL'),
  pending: db.prepare('SELECT * FROM users WHERE done_at IS NOT NULL AND paid_at IS NULL ORDER BY done_at'),
  retry: db.prepare('UPDATE sessions SET opened = 0, tried = 1 WHERE id = ?'),
  session: db.prepare('SELECT * FROM sessions WHERE id = ?'),
  newSession: db.prepare('INSERT INTO sessions (id, opened, created) VALUES (?, ?, ?)'),
  open: db.prepare('UPDATE sessions SET opened = opened | ? WHERE id = ?'),
  setCode: db.prepare('UPDATE sessions SET code = ? WHERE id = ? AND code IS NULL'),
  byCode: db.prepare('SELECT * FROM sessions WHERE code = ?'),
  user: db.prepare('SELECT * FROM users WHERE tg_id = ?'),
  claim: db.prepare('INSERT OR IGNORE INTO users (tg_id, username, name, access_code, verified_at) VALUES (?, ?, ?, ?, ?)'),
  unjoin: db.prepare('UPDATE users SET joined_at = NULL WHERE tg_id = ? AND done_at IS NULL'),
  forget: db.prepare('DELETE FROM users WHERE tg_id = ?'),
  joined: db.prepare('UPDATE users SET joined_at = ? WHERE tg_id = ? AND joined_at IS NULL'),
  finish: db.prepare('UPDATE OR IGNORE users SET muse_code = ?, done_at = ? WHERE tg_id = ? AND muse_code IS NULL'),
  stats: db.prepare(`SELECT (SELECT count(*) FROM sessions WHERE code IS NOT NULL) codes, count(*) verified,
    count(joined_at) joined, count(done_at) done, count(paid_at) paid FROM users`),
  all: db.prepare('SELECT * FROM users ORDER BY verified_at'),
};

// ---------- access codes ----------
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O/1/I/L
const newCode = () => {
  const c = Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
};
// Accepts "abcd-efgh", "ABCDEFGH", "abcd efgh"
const normalise = s => {
  const c = s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
};

// ---------- website ----------
const ALL = (1 << cfg.accounts.length) - 1;
const page = fs.readFileSync(path.join(DIR, 'index.html'));
const pageGz = require('node:zlib').gzipSync(page);
const hits = new Map();
setInterval(() => hits.clear(), 3600e3).unref();

function clientIp(req) {
  const remote = req.socket.remoteAddress || '';
  // Only believe a forwarded IP from a local proxy, or when the host always puts one in front (TRUST_PROXY=1).
  if (process.env.TRUST_PROXY !== '1' && !/^(::ffff:)?127\.|^::1$/.test(remote)) return remote;
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || remote;
}
const SITES = new Set(cfg.sites || []); // other addresses that host a static copy of the page
const cookieId = req => /[?&]s=([a-f0-9]{32})(?:&|$)/.exec(req.url)?.[1] || /(?:^|;\s*)gate=([a-f0-9]{32})/.exec(req.headers.cookie || '')?.[1];
const getSession = req => { const id = cookieId(req); return id && q.session.get(id); };
const newCookie = (req, id) => `gate=${id}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
const state = s => ({
  site: cfg.siteName,
  accounts: cfg.accounts.map(({ name, handle }, i) => ({ name, handle, done: !!(s && s.opened & (1 << i)) })),
  code: s?.code || null,
  bot: botUsername || null,
});

function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://x');
  const json = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (SITES.has(req.headers.origin)) {
    res.setHeader('access-control-allow-origin', req.headers.origin);
    res.setHeader('vary', 'origin');
  }
  if (pathname === '/healthz') return res.end('ok');
  if (pathname === '/' && req.method === 'GET') {
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const headers = {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', vary: 'accept-encoding',
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
    };
    if (gz) headers['content-encoding'] = 'gzip';
    // Cookie goes out with the page, so quick taps on Follow all land on one visitor.
    if (!cookieId(req)) headers['set-cookie'] = newCookie(req, crypto.randomBytes(16).toString('hex'));
    res.writeHead(200, headers);
    return res.end(gz ? pageGz : page);
  }
  const asset = /^\/assets\/(\w+\.(webp|woff2|webm))$/.exec(pathname);
  const file = asset && path.join(DIR, 'assets', asset[1]);
  if (file && fs.existsSync(file)) {
    res.writeHead(200, { 'content-type': { webp: 'image/webp', woff2: 'font/woff2', webm: 'video/webm' }[asset[2]], 'cache-control': 'public, max-age=604800' });
    return res.end(fs.readFileSync(file));
  }
  if (pathname === '/api/state') return json(200, state(getSession(req)));

  // Records that the visitor opened this account, then sends them to X's follow screen.
  const f = /^\/follow\/(\d)$/.exec(pathname);
  if (f && req.method === 'GET' && cfg.accounts[f[1]]) {
    const bit = 1 << Number(f[1]);
    const headers = {
      location: `https://x.com/intent/follow?screen_name=${encodeURIComponent(cfg.accounts[f[1]].handle)}`,
      'cache-control': 'no-store',
    };
    const s = getSession(req);
    if (s) q.open.run(bit, s.id);
    else {
      const known = cookieId(req), id = known || crypto.randomBytes(16).toString('hex');
      q.newSession.run(id, bit, Date.now());
      if (!known) headers['set-cookie'] = newCookie(req, id);
    }
    res.writeHead(302, headers);
    return res.end();
  }

  if (pathname === '/api/code' && req.method === 'POST') {
    const s = getSession(req);
    if (!s || (s.opened & ALL) !== ALL) return json(403, { error: 'Follow all the accounts first.' });
    // X gives us no way to check follows, so everyone is sent round once more before getting a code.
    if (!s.code && !s.tried) {
      q.retry.run(s.id);
      return json(409, { error: "We couldn't confirm your follows. Follow all 3 and stay following, then try again.", retry: true });
    }
    if (!s.code) {
      const ip = clientIp(req), n = (hits.get(ip) || 0) + 1;
      if (n > CODES_PER_HOUR) return json(429, { error: 'Too many codes from this network. Try again in an hour.' });
      hits.set(ip, n);
      q.setCode.run(newCode(), s.id);
    }
    return json(200, state(q.session.get(s.id)));
  }
  json(404, { error: 'Not found' });
}

// ---------- Telegram ----------
async function tg(method, body, retry = true) {
  const isForm = body instanceof FormData;
  const r = await fetch(`${API}/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: isForm ? undefined : { 'content-type': 'application/json' },
    body: isForm ? body : JSON.stringify(body || {}),
    signal: AbortSignal.timeout(40e3),
  });
  const j = await r.json();
  if (j.ok) return j.result;
  const wait = j.parameters?.retry_after;
  if (wait && retry && wait <= 30) {
    await new Promise(ok => setTimeout(ok, wait * 1000));
    return tg(method, body, false);
  }
  throw new Error(`${method}: ${j.description}`);
}
// Muse codes are sent as monospace, which Telegram copies on one tap. Entities, not HTML, so names need no escaping.
const codeSpans = text => [...text.matchAll(/(?<=Muse [Cc]ode: )[A-Z0-9_-]{4,64}|^[A-Z0-9_-]{4,64}(?=  )|\/done [A-Z0-9_-]{4,64} 3B/gm)]
  .map(m => ({ type: 'code', offset: m.index, length: m[0].length }));
const say = (chat_id, text, reply_markup) => tg('sendMessage', { chat_id, text, reply_markup, entities: codeSpans(text), link_preview_options: { is_disabled: true } });

async function inChannel(id) {
  const m = await tg('getChatMember', { chat_id: cfg.channel, user_id: id });
  return ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member);
}

const BAR = '━━━━━━━━━━━━━━━━━━━━━';
const paidText = u => `TOKENS SENT BUDDY !!!
${BAR}
🌻 ${u.paid || '3B'} Muse AI Tokens
🌸 Muse Code: ${u.muse_code}
${BAR}
✅ Tokens have arrived in your Muse account!
Open your Muse app to check your new balance.

And one small request, buddy: please take a screenshot of your successful claim and post it in the comments of this X post:

${cfg.claimPost}

I'll really appreciate it if you'll do this 🥹🫶`;
const ask = {
  code: id => say(id, 'Welcome! Paste the access code you got on the website.\n\nIt looks like this: ABCD-2345'),
  join: id => say(id, '✅ Access code verified.\n\nNext, join our Telegram channel, then tap "I\'ve joined".', {
    inline_keyboard: [[{ text: '📢 Join channel', url: cfg.channelUrl }], [{ text: "✅ I've joined", callback_data: 'joined' }]],
  }),
  muse: (id, intro = '✅ Access code verified and you\'re in the channel.') => say(id, intro + '\n\nLast step: paste your Muse invite code here. This is a different code, from the Muse app.\n\nTo get it, open the Muse app or muse.ai, tap Invite Friends in the menu and copy the code. It looks like this: AB12CD'),
  done: id => {
    const u = q.user.get(id);
    return say(id, u?.paid_at ? paidText(u) : '🎉 All done! We got your Muse code.\n\nWe\'ll message you right here once your tokens are added, so don\'t block or delete this bot.');
  },
};
// Puts the user back at whichever step they are on.
const resume = (id, u) => !u ? ask.code(id) : u.done_at ? ask.done(id) : u.joined_at ? ask.muse(id) : ask.join(id);

// Tells every admin. Never holds up or breaks the user's own step.
function alertAdmins(text) {
  for (const a of ADMINS) say(Number(a), text).catch(e => console.error('[alert]', a, e.message));
}
const who = u => u.username ? `@${u.username}` : `${u.name || 'User'} (${u.tg_id})`;
const joinAlerted = new Set(); // pasting the code again repeats the join step; alert once

async function passJoin(id) {
  if (!q.joined.run(Date.now(), id).changes) return;
  await ask.muse(id);
  if (joinAlerted.has(id)) return;
  joinAlerted.add(id);
  alertAdmins(`👋 New Member Joined!\n\n${who(q.user.get(id))} has joined the channel and verified their access code.\n📢 Total joined: ${q.stats.get().joined}\n\nTap /stats for all numbers.`);
}

const cell = v => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // names are user-controlled: stop spreadsheet formulas
  return `"${s.replaceAll('"', '""')}"`;
};
function csv() {
  const t = ms => ms ? new Date(ms).toISOString() : '';
  const rows = q.all.all().map(u => [u.tg_id, u.username, u.name, u.access_code, u.muse_code, t(u.verified_at), t(u.joined_at), t(u.done_at), u.paid, t(u.paid_at)]);
  return [['telegram_id', 'username', 'name', 'access_code', 'muse_code', 'verified', 'joined', 'completed', 'tokens', 'tokens_sent'], ...rows]
    .map(r => r.map(cell).join(',')).join('\n');
}

// Admin marks someone's tokens as added; the person hears about it once, whoever of the admins does it.
async function payOut(admin, muse, amount, custom) {
  const u = q.byMuse.get(muse);
  if (!u) return say(admin, `No one submitted the Muse code ${muse}.`);
  if (!q.pay.run(Date.now(), amount || '3B', u.tg_id).changes)
    return say(admin, `Already done: ${who(u)} was told about ${u.paid || 'the tokens'} earlier. Nothing sent.`);
  try { await say(u.tg_id, custom || paidText(q.user.get(u.tg_id))); } catch (e) {
    q.unpay.run(u.tg_id);
    return say(admin, `❌ Couldn't message ${who(u)} (${e.message}). They probably blocked the bot. Still pending.`);
  }
  const s = q.stats.get(), text = `✅ Sent to ${who(u)} (${muse}): ${amount || '3B'} tokens.\nStill pending: ${s.done - s.paid}`;
  for (const a of ADMINS) if (a !== String(admin)) say(Number(a), text).catch(() => {});
  return say(admin, text);
}
// Admin rejects a Muse code: the person gets the reason and can send a new code.
async function reject(admin, muse, reason) {
  const u = q.byMuse.get(muse);
  if (!u) return say(admin, `No one has the Muse code ${muse} right now.`);
  if (!q.reopen.run(u.tg_id).changes) return say(admin, `⚠️ Not sent. ${who(u)} was already marked /done for ${muse}.`);
  const text = `${reason || `❌ Your Muse code ${muse} didn't work.`}\n\n👉 Paste a new Muse invite code here to try again.`;
  try { await say(u.tg_id, text); } catch (e) {
    return say(admin, `❌ Couldn't message ${who(u)} (${e.message}). Their code was still removed.`);
  }
  const s = q.stats.get(), note = `↩️ Undone: ${who(u)} (${muse}) was told and can send a new code.\nStill pending: ${s.done - s.paid}`;
  for (const a of ADMINS) if (a !== String(admin)) say(Number(a), note).catch(() => {});
  return say(admin, note);
}
async function passNote(admin, muse, note) {
  const u = q.byMuse.get(muse);
  if (!u) return say(admin, `No one submitted the Muse code ${muse}.`);
  try { await say(u.tg_id, `💬 Message about your Muse code ${muse}:\n\n${note}`); } catch (e) {
    return say(admin, `❌ Couldn't message ${who(u)} (${e.message}).`);
  }
  return say(admin, `💬 Sent to ${who(u)}. Not marked as done.`);
}

async function onMessage(m) {
  if (m.chat.type !== 'private') return;
  const id = m.from.id, text = (m.text || '').trim();

  if (text === '/id') return say(id, String(id));
  if (ADMINS.has(String(id))) {
    if (text === '/stats') {
      const s = q.stats.get();
      return say(id, `Codes generated: ${s.codes}\nVerified in bot: ${s.verified}\nJoined channel: ${s.joined}\nCompleted: ${s.done}\nTokens sent: ${s.paid}\nStill pending: ${s.done - s.paid}`);
    }
    // Nothing reaches a user unless the admin's message has /done (marks them paid) or /msg (doesn't).
    const about = /Muse code: ([A-Z0-9_-]+)/i.exec(m.reply_to_message?.from?.is_bot ? m.reply_to_message.text || '' : '')?.[1].toUpperCase();
    const end = /^([\s\S]+?)\s*\/(done|undone|msg)$/i.exec(text);
    if (end) {
      const written = /Muse code:\s*([A-Z0-9_-]+)/i.exec(end[1])?.[1].toUpperCase();
      if (about && written && about !== written)
        return say(id, `⚠️ Not sent. You replied to the alert for ${about}, but your message says ${written}. Fix the code and send it again.`);
      const muse = about || written;
      if (!muse) return say(id, '⚠️ Not sent. Reply to a Muse code alert, or include a line like this in your message:\nMuse Code: AB12CD');
      if (end[2].toLowerCase() === 'msg') return passNote(id, muse, end[1]);
      if (end[2].toLowerCase() === 'undone') return reject(id, muse, end[1]);
      return payOut(id, muse, /(\S+)\s+Muse AI Tokens/i.exec(end[1])?.[1], end[1]);
    }
    if (about && /^\/undone$/i.test(text)) return reject(id, about);
    const quick = about && /^\/?done\b[\s:,-]*(\S*)$/i.exec(text);
    if (quick) return payOut(id, about, quick[1]);
    const cmd = /^\/done\s+([A-Z0-9_-]{4,64})(?:\s+(\S+))?$/i.exec(text);
    if (cmd) return payOut(id, cmd[1].toUpperCase(), cmd[2]);
    if (/^\/?(done|undone|msg)\b/i.test(text)) return say(id, 'Reply /done or /undone to a Muse code alert, or send: /done AB12CD 3B');
    if (about) return say(id, 'Not sent. Put /done at the end (tokens sent), /undone (code rejected, they can send a new one) or /msg (just a message).');
    if (text === '/pending') {
      const p = q.pending.all();
      if (!p.length) return say(id, 'Nobody is waiting. 🎉');
      return say(id, `⏳ ${p.length} waiting for tokens${p.length > 40 ? ' (oldest 40)' : ''}:\n\n${p.slice(0, 40).map(u => `${u.muse_code}  ${who(u)}`).join('\n')}\n\nTo mark one: /done ${p[0].muse_code} 3B`);
    }
    if (text === '/reset') { // lets an admin test as a new user; only touches their own record
      q.forget.run(id);
      return say(id, 'Your own progress is cleared. Send /start to test as a new user.');
    }
    if (text === '/export') {
      const form = new FormData();
      form.set('chat_id', String(id));
      form.set('document', new Blob([csv()], { type: 'text/csv' }), 'muse-codes.csv');
      return tg('sendDocument', form);
    }
  }

  const u = q.user.get(id);
  // "/start CODE" (a t.me/bot?start=CODE link) is the same as pasting the code.
  const start = /^\/start(?:\s+(.+))?$/.exec(text);
  if (u && start) return resume(id, u);
  const input = start ? start[1] : text;
  if (!input) return resume(id, u);

  if (!u) {
    const code = normalise(input);
    if (!code || !q.byCode.get(code)) return say(id, "That code isn't right. Copy it from the website and paste it here.");
    const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(' ');
    if (!q.claim.run(id, m.from.username || null, name, code, Date.now()).changes)
      return say(id, 'That code was already used by someone else. Each person needs their own code from the website.');
    return ask.join(id);
  }
  if (u.done_at) return ask.done(id);
  // A website code pasted again always leads back to the join step.
  const again = normalise(input);
  if (again && q.byCode.get(again)) {
    q.unjoin.run(id);
    return ask.join(id);
  }
  if (!u.joined_at) return checkJoin(id);

  const muse = input.toUpperCase();
  if (!MUSE_RE.test(muse)) return say(id, "That doesn't look like a Muse code. It's 6 letters and numbers, like AB12CD. Paste only the code.");
  if (!await inChannel(id)) return say(id, 'You left the channel. Join again, then paste your Muse code.', {
    inline_keyboard: [[{ text: 'Join channel', url: cfg.channelUrl }]],
  });
  if (!q.finish.run(muse, Date.now(), id).changes) return say(id, 'That Muse code was already submitted. Paste your own code.');
  await ask.done(id);
  alertAdmins(`🎉 New Muse Code Dropped! 💎\n\n${who(u)} completed all the steps.\n🎁 Muse code: ${muse}\n📊 Total codes: ${q.stats.get().done}\n\nTokens added? Reply to this message with /done\nOr paste your own message with /done at the end.\nCode didn't work? Write the reason with /undone at the end.\n\n/pending shows who is still waiting.`);
}

async function checkJoin(id) {
  if (await inChannel(id)) return passJoin(id);
  return say(id, "You haven't joined the channel yet. Join it, then tap \"I've joined\".", {
    inline_keyboard: [[{ text: 'Join channel', url: cfg.channelUrl }], [{ text: "I've joined", callback_data: 'joined' }]],
  });
}

async function onUpdate(up) {
  const id = up.message?.from?.id || up.callback_query?.from.id;
  try {
    if (up.message) return await onMessage(up.message);
    if (up.callback_query) {
      tg('answerCallbackQuery', { callback_query_id: up.callback_query.id }).catch(() => {});
      const u = q.user.get(id);
      return await (u && !u.joined_at ? checkJoin(id) : resume(id, u));
    }
    if (up.chat_member) { // joined the channel: move them on without another tap
      const c = up.chat_member, uid = c.new_chat_member.user.id, u = q.user.get(uid);
      const ours = `@${c.chat.username}`.toLowerCase() === cfg.channel.toLowerCase() || String(c.chat.id) === cfg.channel;
      if (ours && u && !u.joined_at && await inChannel(uid)) await passJoin(uid);
    }
  } catch (e) {
    console.error('[bot]', e.message);
    if (id) await say(id, 'Something went wrong on our side. Please try again in a minute.').catch(() => {});
  }
}

// One user's updates run in order; different users run side by side.
function dispatch(updates) {
  const lanes = new Map();
  for (const up of updates) {
    const key = (up.message?.from || up.callback_query?.from || up.chat_member?.new_chat_member.user)?.id;
    lanes.set(key, (lanes.get(key) || Promise.resolve()).then(() => onUpdate(up)));
  }
  return Promise.all(lanes.values());
}

async function runBot() {
  if (!TOKEN) return console.warn('[bot] no BOT_TOKEN in .env: website only');
  let offset = 0, checked = false;
  for (;;) {
    try {
      if (!checked) {
        const me = await tg('getMe');
        botUsername = me.username;
        console.log(`[bot] running as @${me.username}`);
        checked = true;
        try {
          const m = await tg('getChatMember', { chat_id: cfg.channel, user_id: me.id });
          if (m.status !== 'administrator') throw new Error(`bot is "${m.status}"`);
          console.log(`[bot] admin in ${cfg.channel}`);
        } catch (e) {
          console.error(`[bot] PROBLEM: make the bot an admin of ${cfg.channel}, or joins can't be checked (${e.message})`);
        }
      }
      const ups = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query', 'chat_member'] });
      if (ups.length) { await dispatch(ups); offset = ups.at(-1).update_id + 1; }
    } catch (e) {
      console.error('[bot]', e.message);
      await new Promise(ok => setTimeout(ok, 3000));
    }
  }
}

http.createServer((req, res) => {
  try { handle(req, res); } catch (e) {
    console.error('[web]', e.message);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(PORT, process.env.HOST, () => console.log(`[web] http://localhost:${PORT}/`));
runBot();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0)); // needed as PID 1 in Docker
