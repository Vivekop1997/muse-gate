// Runs the real server against a fake Telegram API: node --test test/e2e.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
const PORT = 3971, BASE = `http://127.0.0.1:${PORT}`;
const alerts = [], queue = [], sent = [], members = new Set();
let blocked = 0, uid = 1, fake, child, csv = '';
const sleep = ms => new Promise(r => setTimeout(r, ms));

before(async () => {
  fake = http.createServer((req, res) => {
    const bufs = [];
    req.on('data', d => bufs.push(d)).on('end', async () => {
      const raw = Buffer.concat(bufs).toString(), method = req.url.split('/').pop();
      const ok = result => res.end(JSON.stringify({ ok: true, result }));
      if (method === 'sendDocument') { csv = raw; return ok({}); }
      const b = JSON.parse(raw);
      if (method === 'getMe') return ok({ id: 999, username: 'test_bot' });
      if (method === 'getChatMember') return ok({ status: b.user_id === 999 ? 'administrator' : members.has(b.user_id) ? 'member' : 'left' });
      if (method === 'getUpdates') { if (!queue.length) await sleep(30); return ok(queue.splice(0)); }
      if (method === 'sendMessage' && b.chat_id === blocked) return res.end(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }));
      if (method === 'sendMessage') (/^(👋|🎉) New /u.test(b.text) ? alerts : sent).push({ to: b.chat_id, text: b.text, codes: (b.entities || []).map(e => b.text.substr(e.offset, e.length)) });
      ok({});
    });
  }).listen(3972);
  const conf = { ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'))), channel: '@chan' };
  fs.writeFileSync(path.join(tmp, 'c.json'), JSON.stringify(conf));
  child = spawn('node', [path.join(__dirname, '..', 'server.js')], { stdio: 'inherit', env: { ...process.env, PORT, BOT_TOKEN: 'x',
    ADMIN_IDS: '1', TELEGRAM_API: 'http://127.0.0.1:3972', GATE_DB: path.join(tmp, 'g.db'), GATE_CONFIG: path.join(tmp, 'c.json') } });
  for (let i = 0; i < 100; i++) {
    const s = await fetch(BASE + '/api/state').then(r => r.json()).catch(() => null);
    if (s?.bot) return;
    await sleep(100);
  }
  throw new Error('server did not start');
});
after(() => { child.kill(); fake.close(); fake.closeAllConnections(); fs.rmSync(tmp, { recursive: true }); });

async function push(id, up) {
  const n = sent.length;
  queue.push({ update_id: uid++, ...up });
  for (let i = 0; i < 100 && sent.length === n; i++) await sleep(30);
  assert.ok(sent.length > n, 'bot did not reply');
  assert.equal(sent.at(-1).to, id);
  return sent.at(-1).text;
}
const msg = (id, text) => push(id, { message: { chat: { id, type: 'private' }, from: { id, first_name: '=cmd' }, text } });
const tap = id => push(id, { callback_query: { id: 'q', from: { id }, data: 'joined' } });

async function getCode() {
  let cookie = '';
  const gen = () => fetch(BASE + '/api/code', { method: 'POST', headers: { cookie } });
  const followAll = async () => {
    for (const i of [0, 1, 2]) {
      if (cookie) assert.equal((await gen()).status, 403);
      const r = await fetch(`${BASE}/follow/${i}`, { redirect: 'manual', headers: { cookie } });
      assert.match(r.headers.get('location'), /^https:\/\/x\.com\/intent\/follow\?screen_name=(kawaidgaf|Rivonn|itsjdraven)$/);
      cookie ||= r.headers.get('set-cookie').split(';')[0];
    }
  };
  await followAll();
  assert.equal((await gen()).status, 409, 'first try is sent back');
  await followAll();
  const { code } = await (await gen()).json();
  assert.match(code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
  assert.equal((await (await gen()).json()).code, code, 'same visitor keeps the same code');
  return code;
}

test('no code without following, no file leaks', async () => {
  assert.equal((await fetch(BASE + '/api/code', { method: 'POST' })).status, 403);
  for (const p of ['/.env', '/data/gate.db', '/assets/..%2f.env', '/config.json']) assert.equal((await fetch(BASE + p)).status, 404);
});

test('full flow, pasted code', async () => {
  const code = await getCode();
  assert.match(await msg(10, '/start'), /Paste the access code|paste the access code/);
  assert.match(await msg(10, 'ZZZZ-ZZZZ'), /isn't right/);
  assert.match(await msg(10, code.toLowerCase().replace('-', '')), /join our Telegram channel/);
  assert.match(await msg(11, code), /already used/);
  assert.match(await tap(10), /haven't joined/);
  assert.match(await msg(10, 'AQ3JTQ'), /haven't joined/);
  members.add(10);
  assert.match(await tap(10), /paste your Muse invite code/);
  assert.match(await msg(10, code), /join our Telegram channel/);
  assert.match(await tap(10), /paste your Muse invite code/);
  assert.match(await msg(10, 'not a code'), /doesn't look like/);
  members.delete(10);
  assert.match(await msg(10, 'AQ3JTQ'), /left the channel/);
  members.add(10);
  assert.match(await msg(10, 'aq3jtq'), /All done/);
  assert.match(await msg(10, '/start'), /All done/);
});

test('someone already in the channel still sees the join step', async () => {
  const code = await getCode();
  members.add(40);
  assert.match(await msg(40, code), /join our Telegram channel/);
  assert.match(await tap(40), /paste your Muse invite code/);
});

test('deep link, auto-advance on join, duplicate Muse code', async () => {
  const code = await getCode();
  assert.match(await msg(20, `/start ${code}`), /join our Telegram channel/);
  members.add(20);
  assert.match(await push(20, { chat_member: { chat: { id: -5, username: 'chan' }, from: { id: 20 }, new_chat_member: { user: { id: 20 }, status: 'member' } } }), /paste your Muse invite code/);
  assert.match(await msg(20, 'AQ3JTQ'), /already submitted/);
  assert.match(await msg(20, 'UVI0QD'), /All done/);
});

test('admin commands are admin only, CSV is formula-safe', async () => {
  assert.match(await msg(1, '/stats'), /Codes generated: 3\nVerified in bot: 3\nJoined channel: 3\nCompleted: 2/);
  assert.match(await msg(30, '/stats'), /isn't right/);
  queue.push({ update_id: uid++, message: { chat: { id: 1, type: 'private' }, from: { id: 1 }, text: '/export' } });
  for (let i = 0; i < 100 && !csv; i++) await sleep(30);
  assert.match(csv, /"AQ3JTQ"/);
  assert.match(csv, /"'=cmd"/);
});

test('static copy on another address works with ?s= and no cookies', async () => {
  const s = '?s=' + 'ab'.repeat(16), o = { headers: { origin: 'https://kawai-muse-code.surge.sh' } };
  const follow = async () => { for (const i of [0, 1, 2]) assert.equal((await fetch(`${BASE}/follow/${i}${s}`, { redirect: 'manual' })).status, 302); };
  await follow();
  assert.equal((await fetch(BASE + '/api/code' + s, { method: 'POST', ...o })).status, 409);
  await follow();
  const r = await fetch(BASE + '/api/code' + s, { method: 'POST', ...o });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://kawai-muse-code.surge.sh');
  assert.equal((await fetch(BASE + '/api/state', { headers: { origin: 'https://evil.example' } })).headers.get('access-control-allow-origin'), null);
});

test('/reset lets an admin start over, and does nothing for others', async () => {
  const code = await getCode();
  members.add(1);
  assert.match(await msg(1, code), /join our Telegram channel/);
  assert.match(await tap(1), /paste your Muse invite code/);
  assert.match(await msg(1, '/reset'), /cleared/);
  assert.match(await msg(1, code), /join our Telegram channel/);
  assert.match(await msg(10, '/reset'), /All done/);
});

test('admins are alerted once per join and once per Muse code', async () => {
  const code = await getCode();
  alerts.length = 0;
  members.add(50);
  await msg(50, code); await tap(50);
  await msg(50, code); await tap(50);
  await msg(50, 'zz99zz');
  await sleep(200);
  assert.deepEqual(alerts.map(a => a.to), [1, 1]);
  assert.match(alerts[0].text, /New Member Joined[\s\S]*\(50\)/);
  assert.match(alerts[1].text, /Muse code: ZZ99ZZ\n📊 Total codes: 3/);
});

test('replying done to an alert tells the person, once', async () => {
  const alert = alerts.find(a => /ZZ99ZZ/.test(a.text)).text;
  const reply = async (from, text) => {
    const n = sent.length;
    queue.push({ update_id: uid++, message: { chat: { id: from, type: 'private' }, from: { id: from }, text, reply_to_message: { from: { id: 999, is_bot: true }, text: alert } } });
    await sleep(400);
    return sent.slice(n);
  };
  assert.match(await msg(1, '/pending'), /ZZ99ZZ/);
  assert.ok(sent.at(-1).codes.includes('ZZ99ZZ'));
  assert.deepEqual(alerts.find(a => /ZZ99ZZ/.test(a.text)).codes, ['ZZ99ZZ']);
  let r = await reply(1, 'plain text');
  assert.equal(r.length, 1); assert.match(r[0].text, /^Not sent/);
  r = await reply(1, 'your code has expired, send a new one /msg');
  assert.equal(r[0].to, 50); assert.match(r[0].text, /expired/); assert.match(r[1].text, /Not marked as done/);
  r = await reply(10, 'done 3B'); // not an admin
  assert.ok(r.every(x => x.to === 10));
  blocked = 50;
  r = await reply(1, 'done 3B');
  assert.match(r[0].text, /Still pending/);
  blocked = 0;
  r = await reply(1, 'TOKENS SENT\n🌸 Muse Code: WRONG1\n/done');
  assert.equal(r.length, 1); assert.match(r[0].text, /Not sent[\s\S]*WRONG1/);
  r = await reply(1, '/done');
  assert.equal(r[0].to, 50); assert.match(r[0].text, /3B Muse AI Tokens\n🌸 Muse Code: ZZ99ZZ[\s\S]*status\/2133104052573708767/); assert.match(r[1].text, /Sent to [\s\S]*3B tokens/);
  r = await reply(1, 'done 3B');
  assert.equal(r.length, 1); assert.match(r[0].text, /Already done/);
  assert.doesNotMatch(await msg(1, '/pending'), /ZZ99ZZ/);
  assert.match(await msg(50, '/start'), /TOKENS SENT BUDDY/);
});

test('pasted message with /done goes to the owner of the code, word for word', async () => {
  const text = 'TOKENS SENT BUDDY !!!\n🌻 5B Muse AI Tokens\n🌸 Muse Code: UVI0QD\nthank you 🥹🫶';
  const n = sent.length;
  assert.match(await msg(1, 'Muse Code: UVI0QD hello'), /./); // no /done: nobody else hears it
  assert.ok(sent.slice(n).every(x => x.to === 1));
  queue.push({ update_id: uid++, message: { chat: { id: 1, type: 'private' }, from: { id: 1 }, text: text + '\n/done' } });
  await sleep(400);
  const [toUser, toAdmin] = sent.slice(-2);
  assert.deepEqual([toUser.to, toUser.text, toUser.codes], [20, text, ['UVI0QD']]);
  assert.match(toAdmin.text, /5B tokens/);
});

test('/undone sends the reason and lets them send a new code', async () => {
  const code = await getCode();
  members.add(60);
  await msg(60, code); await tap(60);
  await msg(60, 'BAD111');
  const say1 = async text => { queue.push({ update_id: uid++, message: { chat: { id: 1, type: 'private' }, from: { id: 1 }, text } }); await sleep(400); };
  let n = sent.length;
  await say1('Muse code reached the limit 😔\nMuse Code: BAD111\n/undone');
  let r = sent.slice(n);
  assert.equal(r[0].to, 60); assert.match(r[0].text, /^Muse code reached the limit 😔[\s\S]*Paste a new Muse invite code/);
  assert.match(r[1].text, /Undone/);
  assert.match(await msg(60, 'GOOD22'), /All done/);
  n = sent.length;
  await say1('/done GOOD22');
  await say1('nope\nMuse Code: GOOD22\n/undone');
  assert.match(sent.at(-1).text, /already marked \/done/);
});
