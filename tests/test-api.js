'use strict';
// Integration tests for the «علمی مشغولیت» MongoDB API.
// Runs against an in-memory MongoDB (mongodb-memory-server) — no Atlas,
// no network, no credentials. Run with: npm test
//
// Env is set BEFORE requiring the app, because src/config.js throws
// when MONGO_URI/JWT_SECRET are missing at require time.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { MongoMemoryServer } = require('mongodb-memory-server');

let mongod;
let server;
let BASE;

async function start() {
  mongod = await MongoMemoryServer.create();
  process.env.MONGO_URI = mongod.getUri();
  process.env.JWT_SECRET = 'test-secret-that-is-long-enough-for-jwt';
  // The suite performs dozens of logins/refreshes from one loopback IP;
  // production keeps the default 60/15min (see src/app.js authLimiter).
  process.env.AUTH_RATE_MAX = '1000';
  const app = require('../src/app');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  try { if (server) await new Promise((r) => server.close(r)); } catch (e) {}
  try {
    const { close } = require('../src/db');
    await close();
  } catch (e) {}
  try { if (mongod) await mongod.stop(); } catch (e) {}
}

async function call(path, opts) {
  opts = opts || {};
  const headers = { 'Content-Type': 'application/json' };
  if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
  const res = await fetch(BASE + path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  return { status: res.status, data };
}

// Direct DB handle for seeding (same in-memory server the app uses).
async function db() {
  const { getDb } = require('../src/db');
  return getDb();
}

async function seedUser(doc) {
  const d = await db();
  await d.collection('users').insertOne(doc);
  return doc;
}

async function login(email, password) {
  const r = await call('/api/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, 'login should succeed: ' + JSON.stringify(r.data));
  return r.data.accessToken;
}

// Karachi "today" for open attendance windows (Asia/Karachi wall date).
function karachiToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  return `${o.year}-${o.month}-${o.day}`;
}

before(start);
after(stop);

test('health endpoints answer ok + uptime, no data', async () => {
  for (const p of ['/health', '/api/health']) {
    const r = await call(p);
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.equal(typeof r.data.uptimeMs, 'number');
    assert.equal(r.data.db, undefined, 'health must not leak internals');
  }
});

test('re-register: approved migrated account -> migrated, login works immediately', async () => {
  await seedUser({
    _id: 'mig-approved', uid: 'mig-approved', email: 'approved-old@example.com',
    name: 'Old Approved', status: 'approved', role: 'student', profile: {},
  });
  const r = await call('/api/auth/re-register', {
    method: 'POST', body: { email: 'approved-old@example.com', password: 'newpass123' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.outcome, 'migrated');
  assert.equal(r.data.status, 'approved');
  const token = await login('approved-old@example.com', 'newpass123');
  const me = await call('/api/users/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'approved-old@example.com');
  assert.equal(me.data.user.status, 'approved');
});

test('re-register: pending migrated account stays pending, gated content blocked', async () => {
  await seedUser({
    _id: 'mig-pending', uid: 'mig-pending', email: 'pending-old@example.com',
    name: 'Old Pending', status: 'pending', role: 'student', profile: {},
  });
  const r = await call('/api/auth/re-register', {
    method: 'POST', body: { email: 'pending-old@example.com', password: 'newpass123' },
  });
  assert.equal(r.data.outcome, 'migrated');
  assert.equal(r.data.status, 'pending');
  const token = await login('pending-old@example.com', 'newpass123');
  const gated = await call('/api/content/announcements', { token });
  assert.equal(gated.status, 403, 'pending students must not read gated content');
});

test('re-register: unknown email -> brand-new pending registration', async () => {
  const r = await call('/api/auth/re-register', {
    method: 'POST', body: { email: 'brand-new@example.com', password: 'newpass123', name: 'Brand New' },
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.outcome, 'new_registration');
  assert.equal(r.data.status, 'pending');
  await login('brand-new@example.com', 'newpass123');
});

test('re-register: account that already has a password is never overwritten', async () => {
  const { hashPassword } = require('../src/auth');
  await seedUser({
    _id: 'has-pass', uid: 'has-pass', email: 'haspass@example.com',
    name: 'Has Pass', status: 'approved', role: 'student',
    passwordHash: await hashPassword('original123'), profile: {},
  });
  const r = await call('/api/auth/re-register', {
    method: 'POST', body: { email: 'haspass@example.com', password: 'hijack1234' },
  });
  assert.equal(r.data.outcome, 'already_migrated');
  // Old password still works, the attempted overwrite does not.
  await login('haspass@example.com', 'original123');
  const bad = await call('/api/auth/login', { method: 'POST', body: { email: 'haspass@example.com', password: 'hijack1234' } });
  assert.equal(bad.status, 401);
});

test('login before migration says re-register, never "wrong password"', async () => {
  await seedUser({
    _id: 'mig-nopass', uid: 'mig-nopass', email: 'nopass@example.com',
    name: 'No Pass', status: 'approved', role: 'student', profile: {},
  });
  const r = await call('/api/auth/login', { method: 'POST', body: { email: 'nopass@example.com', password: 'whatever123' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'no_password_set');
  assert.match(r.data.error.message, /دوبارہ رجسٹریشن/);
});

test('login rejects wrong password and unknown email with 401', async () => {
  const bad = await call('/api/auth/login', { method: 'POST', body: { email: 'haspass@example.com', password: 'nope-nope-nope' } });
  assert.equal(bad.status, 401);
  const unknown = await call('/api/auth/login', { method: 'POST', body: { email: 'nobody@example.com', password: 'whatever123' } });
  assert.equal(unknown.status, 401);
});

test('role enforcement: students cannot read others, delete, or touch admin routes', async () => {
  const d = await db();
  await d.collection('notifications').insertMany([
    { _id: 'n-a1', id: 'n-a1', email: 'approved-old@example.com', title: 'A', body: '', date: new Date().toISOString(), read: false },
    { _id: 'n-b1', id: 'n-b1', email: 'other-student@example.com', title: 'B', body: '', date: new Date().toISOString(), read: false },
  ]);
  const tokenA = await login('approved-old@example.com', 'newpass123');
  const mine = await call('/api/notifications', { token: tokenA });
  assert.equal(mine.status, 200);
  assert.ok(mine.data.docs.every((x) => x.email === 'approved-old@example.com'), 'only own notifications');
  assert.equal(mine.data.docs.length, 1);
  const del = await call('/api/content/announcements/x', { method: 'DELETE', token: tokenA });
  assert.equal(del.status, 403, 'students have no DELETE route');
  const adminUsers = await call('/api/admin/users', { token: tokenA });
  assert.equal(adminUsers.status, 403);
  const secrets = await call('/api/admin/secrets', { token: tokenA });
  assert.equal(secrets.status, 403, 'students must never read secret codes');
});

test('attendance: registration required, code checked server-side, one claim only', async () => {
  const d = await db();
  const today = karachiToday();
  await d.collection('courseSessions').insertOne({
    _id: 'cs-test', sessionId: 'sess-test-1', sessionDate: today,
    startTime: '00:00', endTime: '23:59', title: 'Test session',
  });
  await d.collection('sessionSecrets').insertOne({ _id: 'sec-test', sessionId: 'sess-test-1', code: 'QTT77' });
  const token = await login('approved-old@example.com', 'newpass123');
  // No registration yet -> 403 not_registered.
  const early = await call('/api/attendance/claim', { method: 'POST', token, body: { sessionId: 'sess-test-1', code: 'QTT77' } });
  assert.equal(early.status, 403);
  assert.equal(early.data.error.code, 'not_registered');
  // Register, then wrong code -> 403 bad_code (reveals nothing).
  await call('/api/attendance/register', { method: 'POST', token, body: { sessionId: 'sess-test-1' } });
  const wrong = await call('/api/attendance/claim', { method: 'POST', token, body: { sessionId: 'sess-test-1', code: 'WRONG' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.data.error.code, 'bad_code');
  // Right code -> claim recorded as "under review".
  const ok = await call('/api/attendance/claim', { method: 'POST', token, body: { sessionId: 'sess-test-1', code: 'QTT77' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'زیرِ جائزہ');
  // Second claim -> 409 already_claimed (unique index).
  const dup = await call('/api/attendance/claim', { method: 'POST', token, body: { sessionId: 'sess-test-1', code: 'QTT77' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.error.code, 'already_claimed');
});

test('notifications exactly-once: repeated admin approve creates one doc', async () => {
  const d = await db();
  await d.collection('admins').insertOne({ _id: 'admin@example.com' });
  const { hashPassword } = require('../src/auth');
  await seedUser({
    _id: 'adm-1', uid: 'adm-1', email: 'admin@example.com',
    name: 'Admin', status: 'approved', role: 'student',
    passwordHash: await hashPassword('adminpass123'), profile: {},
  });
  await seedUser({
    _id: 'pend-1', uid: 'pend-1', email: 'toapprove@example.com',
    name: 'To Approve', status: 'pending', role: 'student', profile: {},
  });
  const adminToken = await login('admin@example.com', 'adminpass123');
  await call('/api/admin/users/pend-1/approve', { method: 'POST', token: adminToken, body: {} });
  await call('/api/admin/users/pend-1/approve', { method: 'POST', token: adminToken, body: {} });
  const count = await d.collection('notifications').countDocuments({ email: 'toapprove@example.com', id: 'approved-pend-1' });
  assert.equal(count, 1, 'decision notification must exist exactly once');
});

test('vision scorer: approve / incomplete / borderline cases', async () => {
  const { scoreVision } = require('../src/lib/rules');
  const approveText = 'میں یونیورسٹی میں تحقیق کرنا چاہتا ہوں اور مدرسہ ڈاٹ پی کے کے ساتھ مل کر ادارہ سازی کے لیے مفت تربیت دینا چاہتا ہوں';
  const a = scoreVision(approveText);
  assert.equal(a.decision, 'approve');
  assert.ok(a.score >= 3 && a.topical);
  const junk = 'ہاہاہا یہ ایک مذاق ہے';
  const j = scoreVision(junk);
  assert.equal(j.decision, 'incomplete');
  const thin = 'میں پڑھنا چاہتا ہوں';
  const t = scoreVision(thin);
  assert.notEqual(t.decision, 'approve');
});

test('vision API: approving vision auto-approves a pending student only', async () => {
  const d = await db();
  await seedUser({
    _id: 'vis-1', uid: 'vis-1', email: 'vision@example.com',
    name: 'Vision', status: 'pending', role: 'student', profile: {},
  });
  const token = await login('vision@example.com', 'newpass123').catch(async () => {
    // Vision user has no password yet: re-register first, then log in.
    await call('/api/auth/re-register', { method: 'POST', body: { email: 'vision@example.com', password: 'newpass123' } });
    return login('vision@example.com', 'newpass123');
  });
  const text = 'میں یونیورسٹی میں تحقیق کرنا چاہتا ہوں اور مدرسہ ڈاٹ پی کے کے ساتھ مل کر ادارہ سازی کے لیے مفت تربیت دینا چاہتا ہوں';
  const r = await call('/api/users/me/vision', { method: 'POST', token, body: { text } });
  assert.equal(r.status, 200);
  assert.equal(r.data.review.decision, 'approve');
  assert.equal(r.data.status, 'approved');
  const after = await d.collection('users').findOne({ _id: 'vis-1' });
  assert.equal(after.status, 'approved');
});

test('group-joined: confirm persists on the server doc (gate stops repeating)', async () => {
  const d = await db();
  await seedUser({
    _id: 'gj-1', uid: 'gj-1', email: 'groupjoined@example.com',
    name: 'GroupJoined', status: 'approved', role: 'student', profile: {},
  });
  const token = await login('groupjoined@example.com', 'newpass123').catch(async () => {
    await call('/api/auth/re-register', { method: 'POST', body: { email: 'groupjoined@example.com', password: 'newpass123' } });
    return login('groupjoined@example.com', 'newpass123');
  });
  const before = await d.collection('users').findOne({ _id: 'gj-1' });
  assert.equal(before.groupJoined, undefined);
  const r = await call('/api/users/me/group-joined', { method: 'POST', token, body: {} });
  assert.equal(r.status, 200);
  assert.equal(r.data.groupJoined, true);
  const after = await d.collection('users').findOne({ _id: 'gj-1' });
  assert.equal(after.groupJoined, true);
  assert.ok(after.groupJoinedAt);
});

test('profile gate reads both top-level and profile fields (migrated shape)', async () => {
  const { profileMissing } = require('../src/lib/rules');
  const complete = {
    uni: 'GUTech', madrasa: 'Jamia', degree: 'MPhil',
    profile: { docName: 'doc.pdf', linkedin: 'https://linkedin.example/x', scholar: 'https://scholar.example/x', whatsapp: '03001234567', gender: 'مرد', photo: 'data:image/png;base64,AAA' },
  };
  assert.deepEqual(profileMissing(complete), []);
  const empty = { profile: {} };
  const miss = profileMissing(empty);
  assert.ok(miss.includes('document') && miss.includes('uni') && miss.includes('madrasa') && miss.includes('degree') && miss.includes('whatsapp'));
  assert.ok(!miss.includes('linkedin') && !miss.includes('scholar'), 'LinkedIn/Google Scholar are optional (Mufti 2026-12-18)');
  const noSocial = {
    uni: 'U', madrasa: 'M', degree: 'BS',
    profile: { docName: 'd', whatsapp: 'w', gender: 'خاتون' },
  };
  assert.deepEqual(profileMissing(noSocial), [], 'profile complete without LinkedIn/Google Scholar');
  const womanNoPhoto = {
    uni: 'U', madrasa: 'M', degree: 'BS',
    profile: { docName: 'd', linkedin: 'l', scholar: 's', whatsapp: 'w', gender: 'خاتون' },
  };
  assert.deepEqual(profileMissing(womanNoPhoto), [], 'photo is mandatory for men only');
});

test('book lock: grant unlocks; full attendance + ended course unlocks; else locked', async () => {
  const { bookAccessState } = require('../src/lib/rules');
  const sessions = [
    { sessionId: 's1', sessionDate: '2020-01-01' },
    { sessionId: 's2', sessionDate: '2020-01-08' },
  ];
  assert.equal(bookAccessState({ bookAccess: true }, sessions, []).unlocked, true);
  assert.equal(bookAccessState({ courseReg: true }, sessions, [
    { sessionId: 's1', status: 'تصدیق شدہ' }, { sessionId: 's2', status: 'تصدیق شدہ' },
  ]).unlocked, true);
  assert.equal(bookAccessState({ courseReg: true }, sessions, [
    { sessionId: 's1', status: 'تصدیق شدہ' },
  ]).unlocked, false);
  assert.equal(bookAccessState({}, sessions, []).unlocked, false);
});

test('admin migration overview counts migrated vs pending correctly', async () => {
  const adminToken = await login('admin@example.com', 'adminpass123');
  const r = await call('/api/admin/migration', { token: adminToken });
  assert.equal(r.status, 200);
  assert.ok(r.data.total >= 8, 'several seeded users exist');
  assert.ok(r.data.migrated >= 3, 'users with passwords counted as migrated');
  assert.equal(r.data.total, r.data.migrated + r.data.pendingMigration);
  assert.equal(r.data.byStatus.approved !== undefined, true);
});

test('refresh rotation: previous token has a one-time 60s grace, then is dead; logout revokes', async () => {
  const first = await call('/api/auth/login', { method: 'POST', body: { email: 'approved-old@example.com', password: 'newpass123' } });
  assert.equal(first.status, 200);
  const rotated = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: first.data.refreshToken } });
  assert.equal(rotated.status, 200);
  // GRACE (2026-10-31): a second tab still holding the previous token must
  // not kill the session — the old token is accepted exactly ONCE inside
  // its 60-second grace window and issues that tab its own fresh pair.
  const grace = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: first.data.refreshToken } });
  assert.equal(grace.status, 200, 'previous token must be accepted once inside the grace window');
  assert.ok(grace.data.refreshToken && grace.data.refreshToken !== first.data.refreshToken);
  const stale = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: first.data.refreshToken } });
  assert.equal(stale.status, 401, 'previous token must be dead once its grace is consumed');
  const out = await call('/api/auth/logout', { method: 'POST', body: { refreshToken: grace.data.refreshToken } });
  assert.equal(out.status, 200);
  const afterLogout = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: grace.data.refreshToken } });
  assert.equal(afterLogout.status, 401, 'logged-out refresh token must be revoked');
});

test('refresh tokens are effectively permanent (~10 years)', async () => {
  const { refreshExpiresDays } = require('../src/config');
  assert.ok(refreshExpiresDays >= 3650, 'config TTL must be ~10 years, got ' + refreshExpiresDays);
  const r = await call('/api/auth/login', { method: 'POST', body: { email: 'approved-old@example.com', password: 'newpass123' } });
  assert.equal(r.status, 200);
  const d = await db();
  const u = await d.collection('users').findOne({ email: 'approved-old@example.com' });
  const fresh = (u.refreshTokens || []).filter((t) => !t.rotatedAt);
  const latest = fresh[fresh.length - 1];
  const years = (new Date(latest.expiresAt) - Date.now()) / (365.25 * 86400000);
  assert.ok(years > 9, 'stored refresh expiry must be ~10 years out, got ' + years.toFixed(2));
});

test('refresh grace: previous token dies once the grace window has passed', async () => {
  const first = await call('/api/auth/login', { method: 'POST', body: { email: 'approved-old@example.com', password: 'newpass123' } });
  assert.equal(first.status, 200);
  const rotated = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: first.data.refreshToken } });
  assert.equal(rotated.status, 200);
  // Rewind the old entry's grace into the past, as if the 60s had elapsed.
  const { hashToken } = require('../src/auth');
  const d = await db();
  const h = hashToken(first.data.refreshToken);
  await d.collection('users').updateOne(
    { 'refreshTokens.hash': h },
    { $set: { 'refreshTokens.$.graceUntil': new Date(Date.now() - 1000).toISOString() } }
  );
  const stale = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: first.data.refreshToken } });
  assert.equal(stale.status, 401, 'previous token must be rejected after its grace window');
  // The current token is untouched by the old token's death.
  const ok = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: rotated.data.refreshToken } });
  assert.equal(ok.status, 200, 'current token must keep working');
});

test('re-register duplicate email is flagged for admin resolution', async () => {
  const d = await db();
  // The production unique index normally prevents this; drop it in the
  // TEST database only so the defensive branch can be exercised.
  try { await d.collection('users').dropIndex('email_1'); } catch (e) {}
  await d.collection('users').insertMany([
    { _id: 'dup-1', uid: 'dup-1', email: 'dup@example.com', name: 'Dup One', status: 'approved', role: 'student', profile: {} },
    { _id: 'dup-2', uid: 'dup-2', email: 'dup@example.com', name: 'Dup Two', status: 'pending', role: 'student', profile: {} },
  ]);
  const r = await call('/api/auth/re-register', {
    method: 'POST', body: { email: 'dup@example.com', password: 'newpass123' },
  });
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'duplicate_email');
  const flag = await d.collection('migrationFlags').findOne({ email: 'dup@example.com' });
  assert.ok(flag, 'duplicate must be flagged for admin resolution');
});

// ---------- Idara Sazi course classroom (2026-10-30) ----------
async function seedCourseUser(id, email, degree, eduStatus) {
  const { hashPassword } = require('../src/auth');
  await seedUser({
    _id: id, uid: id, email, name: 'Course ' + id, status: 'approved', role: 'student',
    passwordHash: await hashPassword('coursepass123'),
    degree, profile: { eduStatus },
  });
  return login(email, 'coursepass123');
}

test('course eligibility: MPhil graduate + PhD student register; BS student refused server-side', async () => {
  const mphilTok = await seedCourseUser('cu-mphil', 'cu-mphil@example.com', 'ایم فل', 'ایم فل مکمل ہے — فی الحال مزید تعلیم جاری نہیں');
  const ok1 = await call('/api/attendance/course-register', { method: 'POST', token: mphilTok, body: {} });
  assert.equal(ok1.status, 200, 'MPhil graduate must register: ' + JSON.stringify(ok1.data));
  const phdTok = await seedCourseUser('cu-phd', 'cu-phd@example.com', 'پی ایچ ڈی', 'پی ایچ ڈی جاری ہے');
  const ok2 = await call('/api/attendance/course-register', { method: 'POST', token: phdTok, body: {} });
  assert.equal(ok2.status, 200, 'PhD student must register');
  const bsTok = await seedCourseUser('cu-bs', 'cu-bs@example.com', 'بی ایس', 'بی ایس جاری ہے');
  const no = await call('/api/attendance/course-register', { method: 'POST', token: bsTok, body: {} });
  assert.equal(no.status, 403);
  assert.equal(no.data.error.code, 'not_eligible');
  const mphilOngoingTok = await seedCourseUser('cu-mphil-on', 'cu-mphil-on@example.com', 'ایم فل', 'ایم فل جاری ہے');
  const no2 = await call('/api/attendance/course-register', { method: 'POST', token: mphilOngoingTok, body: {} });
  assert.equal(no2.status, 403, 'MPhil still studying is NOT a graduate — refused');
});

test('course seed: 10 sessions + stable codes, announcement retargeted, secrets never reach students', async () => {
  const d = await db();
  const course = require('../src/lib/course');
  await d.collection('announcements').insertOne({
    _id: 'idara-batch1-launch', id: 'idara-batch1-launch', title: 't', body: 'b', audience: 'all',
  });
  const s1 = await course.seedCourseBatch(d);
  assert.equal(s1.sessions, 10);
  assert.equal(s1.announcement, 'retargeted-to-alumni');
  const s2 = await course.seedCourseBatch(d);
  assert.equal(s2.codesCreated, 0, 're-seed must never rotate codes');
  assert.equal(s2.announcement, 'already-alumni');
  assert.equal(await d.collection('courseSessions').countDocuments({ courseBatch: 'b1' }), 10);
  assert.equal(await d.collection('sessionSecrets').countDocuments({ sessionId: /^idara-b1-s/ }), 10);
  // Targeted notification exists for the eligible student, not for the BS one.
  assert.equal(await d.collection('notifications').countDocuments({ email: 'cu-mphil@example.com', id: /^course-b1-launch-/ }), 1);
  assert.equal(await d.collection('notifications').countDocuments({ email: 'cu-bs@example.com', id: /^course-b1-launch-/ }), 0);
  // Student session list carries NO secret code anywhere.
  const tok = await login('cu-mphil@example.com', 'coursepass123');
  const sess = await call('/api/attendance/sessions', { token: tok });
  assert.equal(sess.status, 200);
  assert.ok(!JSON.stringify(sess.data).includes('"code"'), 'secret codes must never reach students');
});

test('course releases: due items created once, registered students notified once', async () => {
  const d = await db();
  const course = require('../src/lib/course');
  const t1 = Date.parse('2026-11-03T09:00:00+05:00'); // Tue after session 1: form 1 only
  const r1 = await course.runCourseReleases(d, t1);
  assert.deepEqual(r1.created, ['asg-b1-f1-s1']);
  const r2 = await course.runCourseReleases(d, t1);
  assert.deepEqual(r2.created, [], 'second run creates nothing twice');
  const t2 = Date.parse('2026-11-04T09:00:00+05:00'); // Wed: activity (session 1 has no form 2)
  const r3 = await course.runCourseReleases(d, t2);
  assert.deepEqual(r3.created, ['asg-b1-act-s1']);
  assert.equal(await d.collection('notifications').countDocuments({ email: 'cu-mphil@example.com', id: /^asg-new-asg-b1-f1-s1-/ }), 1);
  assert.equal(await d.collection('notifications').countDocuments({ email: 'cu-bs@example.com', id: /^asg-new-/ }), 0, 'unregistered students are not notified');
  assert.ok(course.planGaps().some((g) => g.includes('session 7')), 'session 7 gap must be logged');
  assert.ok(course.planGaps().some((g) => g.includes('session 1')), 'session 1 single-form gap must be logged');
});

test('course assignments: submit, edit before deadline, grade -> points; late points halved', async () => {
  const d = await db();
  const { hashPassword } = require('../src/auth');
  await d.collection('admins').updateOne({ _id: 'admin@example.com' }, { $set: {} }, { upsert: true });
  const adminTok = await login('admin@example.com', 'adminpass123');
  const stuTok = await login('cu-mphil@example.com', 'coursepass123');
  const now = Date.now();
  const mk = await call('/api/course/admin/assignments', {
    method: 'POST', token: adminTok,
    body: { doc: { id: 'asg-test-1', title: 'ٹیسٹ مشق', instructions: 'جواب لکھیں', type: 'in-app', session: 1, maxMarks: 20, releaseAtMs: now - 1000, deadlineMs: now + 86400000 } },
  });
  assert.equal(mk.status, 201);
  const list = await call('/api/course/assignments', { token: stuTok });
  assert.ok(list.data.assignments.some((a) => a.id === 'asg-test-1'), 'registered student sees released assignment');
  const bsTok = await login('cu-bs@example.com', 'coursepass123');
  const listBs = await call('/api/course/assignments', { token: bsTok });
  assert.equal(listBs.data.assignments.length, 0, 'unregistered student sees no assignments');
  const sub = await call('/api/course/assignments/asg-test-1/submit', { method: 'POST', token: stuTok, body: { text: 'میرا جواب' } });
  assert.equal(sub.status, 200);
  assert.equal(sub.data.late, false);
  const edit = await call('/api/course/assignments/asg-test-1/submit', { method: 'POST', token: stuTok, body: { text: 'ترمیم شدہ جواب' } });
  assert.equal(edit.status, 200);
  assert.equal(edit.data.edited, true);
  const grade = await call('/api/course/admin/grade', { method: 'POST', token: adminTok, body: { submissionId: 'asg-test-1:cu-mphil@example.com', marks: 16, feedback: 'عمدہ' } });
  assert.equal(grade.status, 200);
  assert.equal(grade.data.points.assignmentPoints, 16);
  const afterGrade = await call('/api/course/assignments/asg-test-1/submit', { method: 'POST', token: stuTok, body: { text: 'دوبارہ' } });
  assert.equal(afterGrade.status, 409, 'graded submission is locked');
  // Late submission: full marks graded, points halved.
  await call('/api/course/admin/assignments', {
    method: 'POST', token: adminTok,
    body: { doc: { id: 'asg-test-late', title: 'تاخیری مشق', instructions: 'x', type: 'in-app', session: 1, maxMarks: 20, releaseAtMs: now - 3 * 86400000, deadlineMs: now - 86400000 } },
  });
  const lateSub = await call('/api/course/assignments/asg-test-late/submit', { method: 'POST', token: stuTok, body: { text: 'دیر سے جواب' } });
  assert.equal(lateSub.status, 200);
  assert.equal(lateSub.data.late, true);
  const g2 = await call('/api/course/admin/grade', { method: 'POST', token: adminTok, body: { submissionId: 'asg-test-late:cu-mphil@example.com', marks: 10 } });
  assert.equal(g2.data.points.assignmentPoints, 16 + 5, 'late 10 marks -> 5 points');
  const gb = await call('/api/course/admin/gradebook', { token: adminTok });
  assert.equal(gb.status, 200);
  assert.ok(gb.data.rows.some((r) => r.email === 'cu-mphil@example.com'));
});

test('course form claims: claim -> grade (clamp 10) -> gradebook; manual + remove; backfill heal; notice once', async () => {
  const d = await db();
  const course = require('../src/lib/course');
  const adminTok = await login('admin@example.com', 'adminpass123');
  const tok = await seedCourseUser('cu-form', 'cu-form@example.com', 'ایم فل', 'ایم فل مکمل ہے — فی الحال مزید تعلیم جاری نہیں');
  // course-register is CLOSED by Mufti's decision, so the fixture sets
  // courseReg directly (the same state a pre-closure registrant is in).
  await d.collection('users').updateOne({ email: 'cu-form@example.com' }, { $set: { courseReg: true } });
  const now = Date.now();
  const mkForm = (id, deadlineMs) => call('/api/course/admin/assignments', {
    method: 'POST', token: adminTok,
    body: { doc: { id, title: 'فارم ٹیسٹ ' + id, instructions: 'x', type: 'google-form', formUrl: 'https://docs.google.com/forms/d/xyz/viewform', session: 1, maxMarks: 10, releaseAtMs: now - 1000, deadlineMs } },
  });
  assert.equal((await mkForm('asg-form-1', now + 86400000)).status, 201);
  // Form claim with an EMPTY body is valid (answers live in the Sheet).
  const claim = await call('/api/course/assignments/asg-form-1/submit', { method: 'POST', token: tok, body: {} });
  assert.equal(claim.status, 200, JSON.stringify(claim.data));
  assert.equal(claim.data.late, false);
  const doc = await d.collection('assignmentSubmissions').findOne({ _id: 'asg-form-1:cu-form@example.com' });
  assert.ok(doc, 'claim doc created');
  assert.equal(doc.formClaim, true);
  assert.equal(doc.source, 'student');
  assert.equal(doc.marks, null);
  // The claim is visible to the student in GET /assignments.
  const list = await call('/api/course/assignments', { token: tok });
  assert.ok(list.data.submissions.some((s) => s.assignmentId === 'asg-form-1'), 'claim appears in student list');
  // Gradebook now includes google-form assignments (type carried).
  const gb = await call('/api/course/admin/gradebook', { token: adminTok });
  assert.equal(gb.status, 200);
  const col = gb.data.assignments.findIndex((a) => a.id === 'asg-form-1');
  assert.ok(col >= 0, 'gradebook includes the google-form assignment');
  assert.equal(gb.data.assignments[col].type, 'google-form');
  const row = gb.data.rows.find((r) => r.email === 'cu-form@example.com');
  assert.ok(row, 'registered student row present');
  assert.equal(row.marks[col].submitted, true);
  // Grading clamps to the form max (10) and the points ledger counts it.
  const grade = await call('/api/course/admin/grade', { method: 'POST', token: adminTok, body: { submissionId: 'asg-form-1:cu-form@example.com', marks: 14, feedback: 'درست' } });
  assert.equal(grade.status, 200);
  assert.equal(grade.data.marks, 10, 'marks clamp to maxMarks 10');
  assert.equal(grade.data.points.assignmentPoints, 10, 'points include the graded form claim');
  // A graded record cannot be removed.
  const rmGraded = await call('/api/course/admin/submissions/remove', { method: 'POST', token: adminTok, body: { submissionId: 'asg-form-1:cu-form@example.com' } });
  assert.equal(rmGraded.status, 409, 'graded submission removal refused');
  // Manual entry: creates an ungraded record, duplicate refused, remove works.
  assert.equal((await mkForm('asg-form-2', now + 86400000)).status, 201);
  const man = await call('/api/course/admin/submissions/manual', { method: 'POST', token: adminTok, body: { assignmentId: 'asg-form-2', email: 'cu-form@example.com' } });
  assert.equal(man.status, 201, JSON.stringify(man.data));
  assert.equal(man.data.doc.source, 'manual');
  assert.equal(man.data.doc.formClaim, true);
  assert.equal(man.data.doc.marks, null);
  const dup = await call('/api/course/admin/submissions/manual', { method: 'POST', token: adminTok, body: { assignmentId: 'asg-form-2', email: 'cu-form@example.com' } });
  assert.equal(dup.status, 409, 'duplicate manual entry refused');
  const rm = await call('/api/course/admin/submissions/remove', { method: 'POST', token: adminTok, body: { submissionId: 'asg-form-2:cu-form@example.com' } });
  assert.equal(rm.status, 200);
  assert.equal(await d.collection('assignmentSubmissions').countDocuments({ _id: 'asg-form-2:cu-form@example.com' }), 0);
  // Late flag on a form claim past its deadline.
  assert.equal((await mkForm('asg-form-late', now - 86400000)).status, 201);
  const lateClaim = await call('/api/course/assignments/asg-form-late/submit', { method: 'POST', token: tok, body: { text: 'نوٹ' } });
  assert.equal(lateClaim.status, 200);
  assert.equal(lateClaim.data.late, true);
  // Plan values: forms 10, in-app 20.
  assert.ok(course.releasePlan().filter((p) => p.type === 'google-form').every((p) => p.maxMarks === 10));
  assert.ok(course.releasePlan().filter((p) => p.type === 'in-app').every((p) => p.maxMarks === 20));
  // New release days (Mufti 2026-11-05): session 2 (Mon 2026-11-09) ->
  // form 1 Tue +1, form 2 Thu +3, activity Sat +5, all 09:00 Karachi;
  // deadline unchanged (next Mon 20:00 Karachi).
  const s2 = Object.fromEntries(course.releasePlan().filter((p) => p.session === 2).map((p) => [p.kind, p]));
  assert.equal(s2.form1.releaseAtMs, Date.parse('2026-11-10T09:00:00+05:00'));
  assert.equal(s2.form2.releaseAtMs, Date.parse('2026-11-12T09:00:00+05:00'));
  assert.equal(s2.activity.releaseAtMs, Date.parse('2026-11-14T09:00:00+05:00'));
  assert.equal(s2.activity.deadlineMs, Date.parse('2026-11-16T20:00:00+05:00'));
  // Mufti 2026-11-05: every slide activity carries the FULL in-app
  // explanation from ACTIVITY_INSTRUCTIONS (never the old generic
  // 'read the slides in the folder' text).
  const acts = course.releasePlan().filter((p) => p.type === 'in-app');
  assert.ok(acts.length === 9); // sessions 1-6, 8, 9, 10 (7 has none)
  for (const a of acts) {
    assert.equal(a.instructions, course.ACTIVITY_INSTRUCTIONS[a.session]);
    assert.ok(a.instructions.includes('🧭 پس منظر') && a.instructions.includes('📤 جمع کرانے کی صورت'));
    assert.ok(!a.instructions.includes('سلائیڈز کھول کر'));
  }
  // Backfill: an existing plan form assignment stored with maxMarks 0 heals.
  await d.collection('assignments').insertOne({
    _id: 'asg-b1-f2-s2', id: 'asg-b1-f2-s2', course: 'idara-b1', auto: true, kind: 'form2',
    title: 'heal fixture', type: 'google-form', formUrl: 'https://docs.google.com/forms/d/xyz/viewform',
    releaseAtMs: Date.parse('2026-11-12T09:00:00+05:00'), deadlineMs: Date.parse('2026-11-16T20:00:00+05:00'), maxMarks: 0,
  });
  const rr = await course.runCourseReleases(d, Date.parse('2026-11-12T10:00:00+05:00'));
  assert.ok((rr.healed || []).includes('asg-b1-f2-s2'), 'healed list carries the fixture');
  assert.equal((await d.collection('assignments').findOne({ _id: 'asg-b1-f2-s2' })).maxMarks, 10);
  // The form-system notice is exactly-once per registered student.
  await course.notifyFormSystemOnce(d);
  const n2 = await course.notifyFormSystemOnce(d);
  assert.equal(n2.created, 0, 'second notice run creates nothing');
  assert.equal(await d.collection('notifications').countDocuments({ email: 'cu-form@example.com', id: 'form-system-2026-11-03-cu-form@example.com' }), 1);
});

test('course attendance: courseReg counts as registration; verified claim adds +10 points', async () => {
  const d = await db();
  const today = karachiToday();
  await d.collection('courseSessions').insertOne({
    _id: 'cs-course-today', sessionId: 'cs-course-today', sessionDate: today,
    startTime: '00:00', endTime: '23:59', title: 'ادارہ سازی کورس — ٹیسٹ کلاس', isCourseSession: true,
  });
  await d.collection('sessionSecrets').insertOne({ _id: 'cs-course-today', sessionId: 'cs-course-today', code: 'ABC12' });
  const stuTok = await login('cu-phd@example.com', 'coursepass123'); // courseReg in the eligibility test
  const claim = await call('/api/attendance/claim', { method: 'POST', token: stuTok, body: { sessionId: 'cs-course-today', code: 'ABC12' } });
  assert.equal(claim.status, 200, 'course-registered student claims without per-session registration: ' + JSON.stringify(claim.data));
  const adminTok = await login('admin@example.com', 'adminpass123');
  const ver = await call('/api/attendance/verify', { method: 'POST', token: adminTok, body: { claimId: 'cs-course-today:cu-phd@example.com', verified: true } });
  assert.equal(ver.status, 200);
  const pts = await call('/api/course/points', { token: stuTok });
  assert.equal(pts.data.points.attendanceCount, 1);
  assert.equal(pts.data.points.attendancePoints, 10);
  const board = await call('/api/course/leaderboard', { token: stuTok });
  assert.ok(board.data.leaderboard.some((b) => b.totalPoints >= 10));
});

test('course gradebook: ONE attendance rule — code/manual/pending/none states agree on every surface', async () => {
  const d = await db();
  const sid = 'gb-sess-1';
  await d.collection('courseSessions').insertOne({
    _id: sid, sessionId: sid, sessionDate: '2026-10-26', startTime: '20:00', endTime: '21:30',
    title: 'ادارہ سازی کورس — گریڈ بک ٹیسٹ کلاس', isCourseSession: true, courseBatch: 'b1',
  });
  const mk = async (id, email, extra) => {
    await d.collection('users').insertOne(Object.assign({
      _id: id, uid: id, email, name: 'GB ' + id, status: 'approved', role: 'student', courseReg: true,
    }, extra || {}));
  };
  await mk('gb-code', 'gb-code@example.com');
  await mk('gb-man', 'gb-man@example.com');
  await mk('gb-pend', 'gb-pend@example.com');
  await mk('gb-none', 'gb-none@example.com');
  await mk('gb-store', 'gb-store@example.com', { sessionAtts: { [sid]: true } });
  const claim = (email, status, source) => Object.assign({
    _id: sid + ':' + email, id: sid + ':' + email, sessionId: sid, email,
    name: 'GB', sessionTitle: 'ٹیسٹ', code: '***', date: new Date().toISOString(), status,
  }, source ? { source } : {});
  await d.collection('attendanceClaims').insertMany([
    claim('gb-code@example.com', 'تصدیق شدہ'),
    claim('gb-man@example.com', 'تصدیق شدہ', 'manual'),
    claim('gb-pend@example.com', 'زیرِ جائزہ'),
  ]);
  const adminTok = await login('admin@example.com', 'adminpass123');
  const gb = await call('/api/course/admin/gradebook', { token: adminTok });
  assert.equal(gb.status, 200);
  const sIdx = gb.data.sessions.findIndex((s) => s.sessionId === sid);
  assert.ok(sIdx >= 0, 'fixture session must appear in the gradebook');
  const row = (e) => gb.data.rows.find((r) => r.email === e);
  assert.deepEqual([row('gb-code@example.com').att[sIdx], row('gb-code@example.com').attState[sIdx]], [true, 'code']);
  assert.deepEqual([row('gb-man@example.com').att[sIdx], row('gb-man@example.com').attState[sIdx]], [true, 'manual']);
  assert.deepEqual([row('gb-store@example.com').att[sIdx], row('gb-store@example.com').attState[sIdx]], [true, 'manual'],
    'a user-doc-only admin entry must count present (manual)');
  assert.deepEqual([row('gb-pend@example.com').att[sIdx], row('gb-pend@example.com').attState[sIdx]], [false, 'pending'],
    'an unverified claim is its own state — never blank-as-absent, never counted present');
  assert.deepEqual([row('gb-none@example.com').att[sIdx], row('gb-none@example.com').attState[sIdx]], [false, '']);
  assert.equal(row('gb-code@example.com').attCount, 1);
  assert.equal(row('gb-pend@example.com').attCount, 0);
  assert.equal(row('gb-pend@example.com').attPend, 1);
  // The per-session attendance endpoint must tell the same story.
  const att = await call('/api/course/admin/attendance/' + sid, { token: adminTok });
  assert.equal(att.status, 200);
  const has = (list, e) => (att.data[list] || []).some((x) => x.email === e);
  assert.ok(has('present', 'gb-code@example.com') && has('present', 'gb-man@example.com') && has('present', 'gb-store@example.com'));
  assert.equal((att.data.present.find((x) => x.email === 'gb-store@example.com') || {}).legacy, true);
  assert.ok(has('pending', 'gb-pend@example.com') && !has('absent', 'gb-pend@example.com'));
  assert.ok(has('absent', 'gb-none@example.com') && !has('present', 'gb-none@example.com'));
  // A user-doc-only presence earns its +10 on recompute (the points union).
  const course = require('../src/lib/course');
  const pts = await course.recomputeCoursePoints(d, 'gb-store@example.com');
  assert.equal(pts.attendanceCount, 1);
  assert.equal(pts.attendancePoints, 10);
  // Verification moves pending -> present(code) everywhere and pays +10.
  const ver = await call('/api/attendance/verify', { method: 'POST', token: adminTok, body: { claimId: sid + ':gb-pend@example.com', verified: true } });
  assert.equal(ver.status, 200);
  const gb2 = await call('/api/course/admin/gradebook', { token: adminTok });
  const row2 = gb2.data.rows.find((r) => r.email === 'gb-pend@example.com');
  assert.equal(row2.attState[sIdx], 'code');
  assert.equal(row2.attCount, 1);
  assert.equal(row2.attPend, 0);
  const cp = await d.collection('coursePoints').findOne({ _id: 'gb-pend@example.com' });
  assert.equal(cp.attendanceCount, 1, 'verify must recompute course points (+10)');
});

test('admin-login: admin WITHOUT a users doc gets a passwordless session (refresh rotates, logout revokes)', async () => {
  const d = await db();
  await d.collection('admins').insertOne({ _id: 'boss@example.com' });
  const r = await call('/api/auth/admin-login', { method: 'POST', body: { email: '  Boss@Example.COM ' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.isAdmin, true);
  assert.ok(r.data.accessToken && r.data.refreshToken, 'same token pair shape as password login');
  assert.equal(r.data.user.email, 'boss@example.com');
  const me = await call('/api/users/me', { token: r.data.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.data.isAdmin, true, 'middleware must resolve the synthetic admin identity');
  const adm = await call('/api/admin/users?limit=5', { token: r.data.accessToken });
  assert.equal(adm.status, 200, 'admin-only session must reach admin routes');
  // Refresh rotation works for admin-only sessions (hashes live on the
  // admins doc, not in users).
  const rot = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: r.data.refreshToken } });
  assert.equal(rot.status, 200, JSON.stringify(rot.data));
  assert.equal(rot.data.isAdmin, true);
  // Same grace contract as users (hashes live on the admins doc): the
  // previous token is accepted once inside its grace, then dead.
  const grace = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: r.data.refreshToken } });
  assert.equal(grace.status, 200, 'previous admin token must be accepted once inside the grace window');
  assert.equal(grace.data.isAdmin, true);
  const stale = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: r.data.refreshToken } });
  assert.equal(stale.status, 401, 'old admin refresh token must be dead once its grace is consumed');
  await call('/api/auth/logout', { method: 'POST', body: { refreshToken: grace.data.refreshToken } });
  const afterLogout = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: grace.data.refreshToken } });
  assert.equal(afterLogout.status, 401, 'logged-out admin refresh token must be revoked');
});

test('admin-login: admin WITH a users doc but no password (the stuck case) gets in', async () => {
  const d = await db();
  await d.collection('admins').insertOne({ _id: 'chief@example.com' });
  await seedUser({
    _id: 'chief-1', uid: 'chief-1', email: 'chief@example.com',
    name: 'Chief Admin', status: 'pending', role: 'student', profile: {},
  });
  // Password login honestly refuses (no password was ever set) — this is
  // exactly the admin Mufti described, stuck while approvals wait.
  const pw = await call('/api/auth/login', { method: 'POST', body: { email: 'chief@example.com', password: 'whatever123' } });
  assert.equal(pw.status, 403);
  assert.equal(pw.data.error.code, 'no_password_set');
  const r = await call('/api/auth/admin-login', { method: 'POST', body: { email: 'chief@example.com' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.isAdmin, true);
  assert.equal(r.data.user.uid, 'chief-1', 'session must be issued for the real users doc');
  const me = await call('/api/users/me', { token: r.data.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.data.isAdmin, true);
  // ...and the session survives a refresh, like any other login.
  const rot = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: r.data.refreshToken } });
  assert.equal(rot.status, 200);
});

test('admin-login: non-admin emails rejected generically; student password login untouched', async () => {
  const reg = await call('/api/auth/register', { method: 'POST', body: { email: 'plain-student@example.com', password: 'studentpass123', name: 'Plain' } });
  assert.equal(reg.status, 201);
  for (const email of ['plain-student@example.com', 'nobody@example.com', 'not-an-email']) {
    const r = await call('/api/auth/admin-login', { method: 'POST', body: { email } });
    assert.equal(r.status, 403, email);
    assert.equal(r.data.error.code, 'bad_credentials', 'same generic failure as a wrong password');
    assert.equal(r.data.accessToken, undefined);
  }
  const missing = await call('/api/auth/admin-login', { method: 'POST', body: {} });
  assert.equal(missing.status, 400);
  // The student themself still logs in with the password — and only with it.
  const ok = await call('/api/auth/login', { method: 'POST', body: { email: 'plain-student@example.com', password: 'studentpass123' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.isAdmin, undefined, 'normal login response shape unchanged for students');
  const bad = await call('/api/auth/login', { method: 'POST', body: { email: 'plain-student@example.com', password: '' } });
  assert.equal(bad.status, 400, 'an empty password must never log a student in');
});

const VISION_APPROVE_TEXT = 'میں یونیورسٹی میں تحقیق کرنا چاہتا ہوں اور مدرسہ ڈاٹ پی کے کے ساتھ مل کر ادارہ سازی کے لیے مفت تربیت دینا چاہتا ہوں';
const VISION_BORDERLINE_TEXT = 'میں یونیورسٹی میں تحقیق کرنا چاہتا ہوں اور مدرسہ میں پڑھاتا ہوں';

test('student-login: existing approved student enters with Gmail alone (Mufti 2026-10-31)', async () => {
  const r = await call('/api/auth/student-login', { method: 'POST', body: { email: '  Approved-Old@Example.COM ' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.accessToken && r.data.refreshToken, 'standard session pair');
  assert.equal(r.data.user.status, 'approved');
  const me = await call('/api/users/me', { token: r.data.accessToken });
  assert.equal(me.status, 200, 'issued access token must work');
});

test('student-login: pending + rejected records enter too — entry is not approval', async () => {
  await seedUser({ _id: 'pend-sl', uid: 'pend-sl', email: 'pending-student@example.com', name: 'Pending One', status: 'pending', role: 'student', profile: {} });
  await seedUser({ _id: 'rej-sl', uid: 'rej-sl', email: 'rejected-student@example.com', name: 'Rejected One', status: 'rejected', role: 'student', profile: {} });
  const p = await call('/api/auth/student-login', { method: 'POST', body: { email: 'pending-student@example.com' } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.user.status, 'pending', 'status preserved — pending screen routing is the client\u2019s job');
  const rj = await call('/api/auth/student-login', { method: 'POST', body: { email: 'rejected-student@example.com' } });
  assert.equal(rj.status, 200);
  assert.equal(rj.data.user.status, 'rejected');
});

test('student-login: unknown email -> generic 403, nothing revealed', async () => {
  const r = await call('/api/auth/student-login', { method: 'POST', body: { email: 'nobody-here@example.com' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'bad_credentials');
});

test('student-login: an email that is also an admin keeps isAdmin in the payload', async () => {
  const d = await db();
  await d.collection('admins').insertOne({ _id: 'dual@example.com' });
  await seedUser({ _id: 'dual-1', uid: 'dual-1', email: 'dual@example.com', name: 'Dual Role', status: 'approved', role: 'student', profile: {} });
  const r = await call('/api/auth/student-login', { method: 'POST', body: { email: 'dual@example.com' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.isAdmin, true, 'admin flag computed as usual even on the student path');
  const me = await call('/api/users/me', { token: r.data.accessToken });
  assert.equal(me.data.isAdmin, true);
});

test('student-login: per-route rate limit trips under hammering', async () => {
  const statuses = [];
  for (let i = 0; i < 40; i++) {
    const r = await call('/api/auth/student-login', { method: 'POST', body: { email: `rl-probe-${i}@example.com` } });
    statuses.push(r.status);
  }
  assert.ok(statuses.includes(429), 'route limiter (30/15min) must trip; got: ' + statuses.join(','));
});

test('register: name + form fields + vision persist; matching vision auto-approves + welcome notification (Mufti 2026-10-30)', async () => {
  const r = await call('/api/auth/register', {
    method: 'POST',
    body: {
      email: 'new-student@example.com', password: 'studentpass123',
      name: 'نیا طالب علم', mobile: '03001234567', degree: 'پی ایچ ڈی', dept: 'اسلامک سٹڈیز',
      madrasa: 'جامعہ مثال', uni: 'مثال یونیورسٹی', country: 'پاکستان', admissionRoute: 'madrasa',
      visionSummary: VISION_APPROVE_TEXT,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.user.name, 'نیا طالب علم');
  assert.equal(r.data.user.status, 'approved', 'clearly matching vision auto-approves at submission time');
  const d = await db();
  const doc = await d.collection('users').findOne({ email: 'new-student@example.com' });
  assert.equal(doc.name, 'نیا طالب علم', 'admin card name line reads top-level name');
  assert.equal(doc.degree, 'پی ایچ ڈی');
  assert.equal(doc.uni, 'مثال یونیورسٹی');
  assert.equal(doc.visionSummary, VISION_APPROVE_TEXT, 'admin card vision line reads visionSummary');
  assert.equal(doc.visionReview.decision, 'approve');
  assert.equal(doc.visionReview.source, 'auto');
  const notif = await d.collection('notifications').findOne({ id: `welcome-approved-${doc.uid}` });
  assert.ok(notif, 'welcome notification with the old flow deterministic id');
  assert.equal(notif.kind, 'welcome-approved');
});

test('register: junk vision marks incomplete with deterministic notification; account stays pending', async () => {
  const r = await call('/api/auth/register', {
    method: 'POST',
    body: { email: 'junk-vision@example.com', password: 'studentpass123', name: 'فضول خلاصہ', visionSummary: 'ہاہاہا ہاہاہا یہ سب مذاق ہے مذاق' },
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.status, 'pending');
  const d = await db();
  const doc = await d.collection('users').findOne({ email: 'junk-vision@example.com' });
  assert.equal(doc.status, 'pending');
  assert.equal(doc.visionReview.decision, 'incomplete');
  assert.equal(doc.incomplete.reason, 'vision');
  assert.equal(doc.incomplete.state, 'awaiting');
  const { visionHash } = require('../src/lib/rules');
  const notif = await d.collection('notifications').findOne({ id: `incomplete-auto-${doc.uid}-${visionHash(doc.visionSummary)}` });
  assert.ok(notif, 'incomplete notification id matches the old flow format incomplete-auto-<uid>-<hash>');
  assert.equal(notif.kind, 'incomplete');
});

test('register: without vision fields the old sparse behaviour is unchanged', async () => {
  const r = await call('/api/auth/register', { method: 'POST', body: { email: 'plain-reg@example.com', password: 'studentpass123' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.status, 'pending');
  const d = await db();
  const doc = await d.collection('users').findOne({ email: 'plain-reg@example.com' });
  assert.equal(doc.visionReview, undefined);
  assert.equal(doc.visionSummary, undefined);
});

test('vision API: one decision per text — resubmission of the same text is a no-op, notification stays single', async () => {
  await call('/api/auth/register', { method: 'POST', body: { email: 'vision-dedupe@example.com', password: 'studentpass123', name: 'دوبارہ جمع' } });
  const token = await login('vision-dedupe@example.com', 'studentpass123');
  const first = await call('/api/users/me/vision', { method: 'POST', token, body: { text: VISION_APPROVE_TEXT } });
  assert.equal(first.status, 200);
  assert.equal(first.data.review.decision, 'approve');
  assert.equal(first.data.status, 'approved');
  const second = await call('/api/users/me/vision', { method: 'POST', token, body: { text: VISION_APPROVE_TEXT } });
  assert.equal(second.status, 200);
  assert.equal(second.data.review.decision, 'approve');
  assert.equal(second.data.review.hash, first.data.review.hash);
  const d = await db();
  const doc = await d.collection('users').findOne({ email: 'vision-dedupe@example.com' });
  const count = await d.collection('notifications').countDocuments({ id: `welcome-approved-${doc.uid}` });
  assert.equal(count, 1, 'exactly-once: repeated submission must not duplicate the welcome notification');
});

test('vision API: borderline text records the review only — no status change, no notification', async () => {
  await call('/api/auth/register', { method: 'POST', body: { email: 'vision-border@example.com', password: 'studentpass123', name: 'سرحدی' } });
  const token = await login('vision-border@example.com', 'studentpass123');
  const r = await call('/api/users/me/vision', { method: 'POST', token, body: { text: VISION_BORDERLINE_TEXT } });
  assert.equal(r.status, 200);
  assert.equal(r.data.review.decision, 'borderline');
  assert.equal(r.data.status, 'pending', 'borderline stays with the human — no auto status change');
  const d = await db();
  const doc = await d.collection('users').findOne({ email: 'vision-border@example.com' });
  assert.equal(doc.visionSummary, VISION_BORDERLINE_TEXT);
  assert.equal(doc.incomplete, undefined);
  const n = await d.collection('notifications').countDocuments({ email: 'vision-border@example.com' });
  assert.equal(n, 0);
});

test('vision heal: verdict + name backfilled only where missing; idempotent; awaiting/approved/sample untouched', async () => {
  const d = await db();
  const { healVisionRecords } = require('../src/lib/vision');
  const { visionHash } = require('../src/lib/rules');
  await seedUser({ _id: 'heal-1', uid: 'heal-1', email: 'heal1@example.com', name: '', status: 'pending', role: 'student', profile: { name: 'شفاء احمد' }, visionSummary: VISION_APPROVE_TEXT });
  await seedUser({ _id: 'heal-2', uid: 'heal-2', email: 'heal2@example.com', name: 'پہلے سے فیصلہ شدہ', status: 'pending', role: 'student', profile: {}, visionSummary: VISION_APPROVE_TEXT, visionReview: { decision: 'borderline', hash: visionHash(VISION_APPROVE_TEXT), source: 'auto' } });
  await seedUser({ _id: 'heal-3', uid: 'heal-3', email: 'heal3@example.com', name: 'منظور شدہ', status: 'approved', role: 'student', profile: {}, visionSummary: VISION_APPROVE_TEXT });
  await seedUser({ _id: 'heal-4', uid: 'heal-4', email: 'heal4@example.com', name: 'زیر التوا انسانی فیصلہ', status: 'pending', role: 'student', profile: {}, visionSummary: 'ہاہاہا مذاق', incomplete: { reason: 'vision', state: 'awaiting' } });
  const c1 = await healVisionRecords(d);
  assert.equal(c1.namesFilled, 1);
  assert.equal(c1.reviewed, 1);
  assert.equal(c1.approved, 1);
  const h1 = await d.collection('users').findOne({ _id: 'heal-1' });
  assert.equal(h1.name, 'شفاء احمد', 'name lifted from profile.name');
  assert.equal(h1.status, 'approved');
  assert.equal(h1.visionReview.decision, 'approve');
  const h2 = await d.collection('users').findOne({ _id: 'heal-2' });
  assert.equal(h2.status, 'pending', 'existing verdict record untouched');
  assert.equal(h2.visionReview.decision, 'borderline');
  const h3 = await d.collection('users').findOne({ _id: 'heal-3' });
  assert.equal(h3.visionReview, undefined, 'approved students are not re-reviewed by the heal');
  const h4 = await d.collection('users').findOne({ _id: 'heal-4' });
  assert.equal(h4.visionReview, undefined, 'human awaiting decision is never touched');
  const c2 = await healVisionRecords(d);
  assert.equal(c2.namesFilled, 0, 'second run fills nothing');
  assert.equal(c2.reviewed, 0, 'second run reviews nothing — idempotent');
});

test('expiry guard: real-data deadline parsing (latest date governs, no date = visible)', async () => {
  const { extractDates, isExpiredGuardedDoc } = require('../src/lib/expiry');
  const TODAY = '2026-10-31';
  // Real stored samples (Firestore export / nightly batches, Oct 2026):
  assert.deepEqual(extractDates('بیچ 60: درخواستیں 1 تا 30 اکتوبر 2026'), ['2026-10-30']);
  assert.deepEqual(extractDates('۳۰ اکتوبر ۲۰۲۶'), ['2026-10-30'], 'Urdu digits parse');
  assert.equal(isExpiredGuardedDoc({ cat: 'سکالرشپس', deadline: 'بیچ 60: درخواستیں 1 تا 30 اکتوبر 2026', expiresAt: '2026-10-30' }, TODAY), true, 'IRSIP expired');
  assert.equal(isExpiredGuardedDoc({ cat: 'سکالرشپس', deadline: 'آخری تاریخ: 28 اکتوبر 2026' }, TODAY), true, 'Fulbright expired');
  assert.equal(isExpiredGuardedDoc({ cat: 'سکالرشپس', deadline: 'Spring/Summer 2027 راؤنڈ: 30 اکتوبر 2026 — Fall 2027 راؤنڈ: 30 مارچ 2027', expiresAt: '2026-10-30' }, TODAY), false, 'Knowledge Corridor: future round keeps it alive');
  assert.equal(isExpiredGuardedDoc({ cat: 'سکالرشپس', deadline: '2026-10-31' }, TODAY), false, 'deadline today is not yet expired');
  assert.equal(isExpiredGuardedDoc({ cat: 'سکالرشپس', deadline: 'سال بھر درخواستیں کھلی؛ پہلا سائیکل: اپریل کے آخر تک (اکتوبر انٹیک)' }, TODAY), false, 'no parseable date -> visible');
  assert.equal(isExpiredGuardedDoc({ cat: 'سکالرشپس', deadline: 'درخواستیں: ہر سال 10 جنوری تا 20 فروری (TBBS) — 2027 کے لیے آخری تاریخ 20 فروری 2027' }, TODAY), false, 'future deadline visible');
  assert.equal(isExpiredGuardedDoc({ cat: 'کورسز و تربیتی مواقع', deadline: '2026-10-01' }, TODAY), false, 'other categories are out of guard scope');
  assert.equal(isExpiredGuardedDoc({ cat: 'کانفرنسز', deadline: '2026-11-01' }, TODAY), false, 'tomorrow\u2019s conference visible');
});

test('expiry guard: student feed hides expired conf/schol; admins unaffected; direct link guarded', async () => {
  const d = await db();
  const seed = [
    { _id: 'n-exp-sch', id: 'n-exp-sch', cat: 'سکالرشپس', title: 'Expired Schol', deadline: 'آخری تاریخ: 28 اکتوبر 2026' },
    { _id: 'n-exp-conf', id: 'n-exp-conf', cat: 'کانفرنسز', title: 'Expired Conf', deadline: '2026-10-15' },
    { _id: 'n-future-sch', id: 'n-future-sch', cat: 'سکالرشپس', title: 'Future Schol', deadline: 'آخری تاریخ: 31 مارچ 2027' },
    { _id: 'n-corridor', id: 'n-corridor', cat: 'سکالرشپس', title: 'Corridor', deadline: 'راؤنڈ 1: 30 اکتوبر 2026 — راؤنڈ 2: 30 مارچ 2027' },
    { _id: 'n-nodate-conf', id: 'n-nodate-conf', cat: 'کانفرنسز', title: 'No Date Conf' },
    { _id: 'n-past-course', id: 'n-past-course', cat: 'کورسز و تربیتی مواقع', title: 'Past Course', deadline: '2026-10-01' },
  ];
  for (const doc of seed) await d.collection('news').insertOne(doc);
  const student = await login('approved-old@example.com', 'newpass123');
  const list = await call('/api/content/news?limit=200', { token: student });
  assert.equal(list.status, 200);
  const ids = list.data.docs.map((x) => x._id);
  assert.ok(!ids.includes('n-exp-sch'), 'expired scholarship hidden from students');
  assert.ok(!ids.includes('n-exp-conf'), 'expired conference hidden from students');
  assert.ok(ids.includes('n-future-sch'), 'future scholarship visible');
  assert.ok(ids.includes('n-corridor'), 'multi-round item visible');
  assert.ok(ids.includes('n-nodate-conf'), 'no-deadline item visible');
  assert.ok(ids.includes('n-past-course'), 'past course (out of scope) still visible');
  const direct = await call('/api/content/news/n-exp-sch', { token: student });
  assert.equal(direct.status, 404, 'expired item direct link closed for students');
  await d.collection('admins').insertOne({ _id: 'guard-admin@example.com' });
  const adm = await call('/api/auth/admin-login', { method: 'POST', body: { email: 'guard-admin@example.com' } });
  assert.equal(adm.status, 200);
  const aList = await call('/api/content/news?limit=200', { token: adm.data.accessToken });
  const aIds = aList.data.docs.map((x) => x._id);
  assert.ok(aIds.includes('n-exp-sch') && aIds.includes('n-exp-conf'), 'admins still see expired items');
  const aDirect = await call('/api/content/news/n-exp-sch', { token: adm.data.accessToken });
  assert.equal(aDirect.status, 200, 'admin direct link unaffected');
});

test('formfill: auth + input validation + unreachable link honesty', async () => {
  process.env.ALLOW_LOCAL_FORM_FETCH = '1';
  const noTok = await call('/api/help/formfill', { method: 'POST', body: { link: 'https://example.com/f' } });
  assert.equal(noTok.status, 401, 'JWT required');
  const d = await db();
  const { hashPassword } = require('../src/auth');
  await d.collection('users').insertOne({
    _id: 'ff-1', uid: 'ff-1', email: 'ff-student@example.com', name: 'FF Student',
    status: 'approved', role: 'student', mobile: '03001234567', degree: 'ایم فل',
    uni: 'IIUI', madrasa: 'Jamia Test', passwordHash: await hashPassword('ffpass1234'),
    profile: { linkedin: 'https://www.linkedin.com/in/ffstudent', scholar: 'https://scholar.google.com/citations?user=FFTEST1234' },
  });
  const tok = await login('ff-student@example.com', 'ffpass1234');
  const neither = await call('/api/help/formfill', { method: 'POST', token: tok, body: {} });
  assert.equal(neither.status, 400);
  assert.equal(neither.data.error.code, 'formfill_needs_input');
  const dead = await call('/api/help/formfill', { method: 'POST', token: tok, body: { link: 'http://127.0.0.1:1/nope' } });
  assert.equal(dead.status, 422, JSON.stringify(dead.data));
  assert.equal(dead.data.error.code, 'form_unreachable');
  const imgOnly = await call('/api/help/formfill', { method: 'POST', token: tok, body: { imageBase64: 'data:image/png;base64,iVBORw0KGgo=' } });
  assert.equal(imgOnly.status, 501, 'no Gemini key in test env -> honest 501 for the image path');
});

test('formfill: generic HTML form — fields in order, answers only from the profile', async () => {
  process.env.ALLOW_LOCAL_FORM_FETCH = '1';
  const http = require('node:http');
  const fixture = `<html><head><title>HEC Scholarship Application Form</title></head><body><form>
    <label for="fn">Full Name</label><input id="fn" type="text" name="fullname">
    <label for="em">Email Address</label><input id="em" type="email">
    <label for="cn">CNIC Number</label><input id="cn" type="text">
    <label for="un">University</label><input id="un" type="text">
    <label for="li">LinkedIn Profile</label><input id="li" type="text">
    <label for="sop">Statement of Purpose</label><textarea id="sop"></textarea>
    <input type="hidden" name="tok"><input type="submit" value="Send">
    </form></body></html>`;
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(fixture); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const tok = await login('ff-student@example.com', 'ffpass1234');
    const r = await call('/api/help/formfill', { method: 'POST', token: tok, body: { link: `http://127.0.0.1:${srv.address().port}/form` } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.formTitle, 'HEC Scholarship Application Form');
    assert.deepEqual(r.data.fields.map((f) => f.label), ['Full Name', 'Email Address', 'CNIC Number', 'University', 'LinkedIn Profile', 'Statement of Purpose']);
    const byLabel = Object.fromEntries(r.data.fields.map((f) => [f.label, f]));
    assert.equal(byLabel['Full Name'].answer, 'FF Student');
    assert.equal(byLabel['Email Address'].answer, 'ff-student@example.com');
    assert.equal(byLabel['University'].answer, 'IIUI');
    assert.equal(byLabel['LinkedIn Profile'].answer, 'https://www.linkedin.com/in/ffstudent');
    assert.equal(byLabel['CNIC Number'].answer, null, 'CNIC absent from the record -> null, never fabricated');
    assert.equal(byLabel['Statement of Purpose'].answer, null);
    assert.equal(byLabel['Statement of Purpose'].kind, 'paragraph');
    assert.equal(byLabel['Email Address'].kind, 'email');
    assert.equal(r.data.provider, 'generic', 'non-Google link stays in guidance mode');
    assert.equal(r.data.prefillAvailable, false);
    assert.equal(r.data.prefillUrl, null);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('formfill: Google-Forms-like page — question titles extracted from the embedded data', async () => {
  process.env.ALLOW_LOCAL_FORM_FETCH = '1';
  const http = require('node:http');
  const fixture = `<html><head><title>Bright Scholarship — Application</title></head><body>
    <script>var FB_PUBLIC_LOAD_DATA_ = [null,[[[111,"Email Address",null,0,[[222,null,0]]],[333,"Full Name",null,0,[[444,null,0]]],[555,"Why do you want this scholarship?",null,1,[[666,null,0]]]]],null];</script>
    </body></html>`;
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(fixture); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const tok = await login('ff-student@example.com', 'ffpass1234');
    const r = await call('/api/help/formfill', { method: 'POST', token: tok, body: { link: `http://127.0.0.1:${srv.address().port}/gform` } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.fields.map((f) => f.label), ['Email Address', 'Full Name', 'Why do you want this scholarship?']);
    assert.deepEqual(r.data.fields.map((f) => f.entryId), [222, 444, 666], 'entry ids captured, aligned with the ordered questions');
    assert.equal(r.data.fields[2].kind, 'paragraph');
    assert.equal(r.data.fields[0].answer, 'ff-student@example.com');
    assert.equal(r.data.fields[2].answer, null);
    assert.equal(r.data.provider, 'google');
    assert.equal(r.data.prefillAvailable, true);
    assert.ok(r.data.formBaseUrl.endsWith('/gform'), 'base is the final (post-redirect) form URL without query');
    assert.ok(r.data.prefillUrl.includes('usp=pp_url'));
    assert.ok(r.data.prefillUrl.includes('entry.222=ff-student%40example.com'));
    assert.ok(r.data.prefillUrl.includes('entry.444=FF%20Student'));
    assert.ok(!r.data.prefillUrl.includes('entry.666='), 'unanswered question is absent from the prefill URL');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('formfill: Google prefill engine — types, file exclusion, date parts, redirect resolution', async () => {
  process.env.ALLOW_LOCAL_FORM_FETCH = '1';
  const http = require('node:http');
  const help = require('../src/routes/help');
  const T = help._test;
  // Builder-level proofs (exact params).
  const built = T.buildGooglePrefillUrl('https://docs.google.com/forms/d/e/TEST/viewform', [
    { label: 'Email Address', kind: 'text', entryId: 101, gType: 0, options: [], prefillCapable: true, answer: 'ff-student@example.com' },
    { label: 'Interests', kind: 'checkbox', entryId: 103, gType: 4, options: ['Research', 'Teaching'], prefillCapable: true, answer: 'Research, Teaching' },
    { label: 'Date of Birth', kind: 'date', entryId: 105, gType: 9, options: [], prefillCapable: true, answer: '2001-03-04' },
    { label: 'Upload CV', kind: 'file', entryId: 104, gType: 7, options: [], prefillCapable: false, answer: null },
    { label: 'Why?', kind: 'paragraph', entryId: 106, gType: 1, options: [], prefillCapable: true, answer: null },
  ]);
  assert.ok(built.includes('entry.101=ff-student%40example.com'));
  assert.equal((built.match(/entry\.103=/g) || []).length, 2, 'checkbox repeats the entry param once per value');
  assert.ok(built.includes('entry.103=Research') && built.includes('entry.103=Teaching'));
  assert.ok(built.includes('entry.105_year=2001') && built.includes('entry.105_month=3') && built.includes('entry.105_day=4'), 'date splits into Google year/month/day params');
  assert.ok(!built.includes('entry.104'), 'file-upload question never travels');
  assert.ok(!built.includes('entry.106'), 'missing answer stays absent until the ask loop supplies it');
  const rebuilt = T.buildGooglePrefillUrl('https://docs.google.com/forms/d/e/TEST/viewform', [
    { label: 'Why?', kind: 'paragraph', entryId: 106, gType: 1, options: [], prefillCapable: true, answer: 'For research' },
  ]);
  assert.ok(rebuilt.includes('entry.106=For%20research'), 'after the ask-loop answer is saved, a rebuild carries it');
  assert.equal(T.googleFormBaseUrl('https://docs.google.com/forms/d/e/ABC/edit#responses'), 'https://docs.google.com/forms/d/e/ABC/viewform', '/edit normalizes to the public /viewform');

  // Redirect (forms.gle-style) resolves to the Google page and is detected.
  const gform = `<html><head><title>Session Registration</title></head><body>
    <script>var FB_PUBLIC_LOAD_DATA_ = [null,[[[201,"Email Address",null,0,[[301,null,0]]],[202,"Full Name",null,0,[[302,null,0]]],[203,"Upload Photo",null,7,[[303,null,0]]]]],null];</script>
    </body></html>`;
  const srv = http.createServer((req, res) => {
    if (req.url === '/short') { res.writeHead(302, { Location: '/gform' }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(gform);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const tok = await login('ff-student@example.com', 'ffpass1234');
    const r = await call('/api/help/formfill', { method: 'POST', token: tok, body: { link: `http://127.0.0.1:${srv.address().port}/short` } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.provider, 'google', 'redirect target detected as a Google Form');
    assert.ok(r.data.formBaseUrl.endsWith('/gform'), 'base uses the resolved final URL');
    const file = r.data.fields.find((f) => f.label === 'Upload Photo');
    assert.equal(file.kind, 'file');
    assert.equal(file.prefillCapable, false, 'file question marked non-carrying');
    assert.ok(!r.data.prefillUrl.includes('entry.303'), 'file entry id absent from the URL');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('formfill: embeddable decided from framing headers (XFO / CSP frame-ancestors)', async () => {
  process.env.ALLOW_LOCAL_FORM_FETCH = '1';
  const http = require('node:http');
  const form = `<html><head><title>Portal Form</title></head><body><form>
    <label for="fn">Full Name</label><input id="fn" type="text">
    <label for="em">Email Address</label><input id="em" type="email">
    </form></body></html>`;
  const srv = http.createServer((req, res) => {
    const extra = {
      '/xfo-deny': { 'X-Frame-Options': 'DENY' },
      '/xfo-same': { 'X-Frame-Options': 'SAMEORIGIN' },
      '/csp-self': { 'Content-Security-Policy': "frame-ancestors 'self'" },
      '/csp-star': { 'Content-Security-Policy': 'frame-ancestors *' },
      '/plain': {},
    }[req.url] || {};
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html' }, extra));
    res.end(form);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const tok = await login('ff-student@example.com', 'ffpass1234');
    const port = srv.address().port;
    const call1 = (p) => call('/api/help/formfill', { method: 'POST', token: tok, body: { link: `http://127.0.0.1:${port}${p}` } });
    assert.equal((await call1('/xfo-deny')).data.embeddable, false, 'XFO DENY -> not embeddable');
    assert.equal((await call1('/xfo-same')).data.embeddable, false, 'XFO SAMEORIGIN -> not embeddable');
    assert.equal((await call1('/csp-self')).data.embeddable, false, "CSP frame-ancestors 'self' -> not embeddable");
    assert.equal((await call1('/csp-star')).data.embeddable, true, 'CSP frame-ancestors * -> embeddable');
    const plain = await call1('/plain');
    assert.equal(plain.data.embeddable, true, 'no framing headers -> embeddable');
    assert.equal(plain.data.loginFirst, false, 'ordinary form is not a login page');
    assert.equal(plain.data.fields.length, 2);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('formfill: a portal LOGIN page is flagged loginFirst and its credential fields are never returned as fillable', async () => {
  process.env.ALLOW_LOCAL_FORM_FETCH = '1';
  const http = require('node:http');
  const loginPage = `<html><head><title>AIOU Student Portal — Login</title></head><body><form>
    <label for="uid">User ID</label><input id="uid" type="text" name="userid">
    <label for="pw">Password</label><input id="pw" type="password" name="password">
    <input type="submit" value="Login">
    </form></body></html>`;
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(loginPage); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const tok = await login('ff-student@example.com', 'ffpass1234');
    const r = await call('/api/help/formfill', { method: 'POST', token: tok, body: { link: `http://127.0.0.1:${srv.address().port}/login` } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.loginFirst, true, 'tiny user+password set -> loginFirst');
    assert.equal(r.data.fields.length, 0, 'no fillable fields are returned for a login page');
    assert.ok(!JSON.stringify(r.data.fields).match(/password/i), 'password field never present');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('formfill extraction hygiene: search/newsletter chrome dropped, real form kept whole', async () => {
  process.env.ALLOW_LOCAL_FORM_FETCH = '1';
  const http = require('node:http');
  const page = `<html><head><title>University Admission Form</title></head><body>
    <header><input type="search" placeholder="Search"><input type="text" name="q" placeholder="Search the site"></header>
    <form method="post" action="/apply">
      <label for="fn">Full Name</label><input id="fn" type="text" name="fullname">
      <label for="fa">Father Name</label><input id="fa" type="text" name="fathername">
      <label for="cn">CNIC Number</label><input id="cn" type="text" name="cnic">
      <label for="em">Email Address</label><input id="em" type="email" name="email">
      <label for="mo">Mobile Number</label><input id="mo" type="tel" name="mobile">
      <input type="submit" value="Apply">
    </form>
    <footer><label for="nl">Subscribe to our newsletter</label><input id="nl" type="email" name="newsletter_email"></footer>
    </body></html>`;
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const tok = await login('ff-student@example.com', 'ffpass1234');
    const r = await call('/api/help/formfill', { method: 'POST', token: tok, body: { link: `http://127.0.0.1:${srv.address().port}/admission` } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.fields.map((f) => f.label), ['Full Name', 'Father Name', 'CNIC Number', 'Email Address', 'Mobile Number'],
      'exactly the 5 real application fields, in order — ordinals 1..5');
    assert.ok(!JSON.stringify(r.data.fields).match(/search|newsletter|subscribe/i), 'no chrome field survives');
    assert.equal(r.data.loginFirst, false);
    // The hygiene path must not break profile mapping.
    const byLabel = Object.fromEntries(r.data.fields.map((f) => [f.label, f.answer]));
    assert.equal(byLabel['Full Name'], 'FF Student');
    assert.equal(byLabel['Email Address'], 'ff-student@example.com');
    assert.equal(byLabel['CNIC Number'], null, 'profile has no CNIC -> null, never fabricated');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('abstract endpoints: a valid JWT is required (401 without token)', async () => {
  const t1 = await call('/api/help/abstract/themes', { method: 'POST', body: { language: 'en', conference: { title: 'Conf' } } });
  assert.equal(t1.status, 401);
  const t2 = await call('/api/help/abstract/write', { method: 'POST', body: { language: 'en', theme: 'Some theme' } });
  assert.equal(t2.status, 401);
});

test('abstract endpoints: language + theme validation, honest 501 without a Gemini key', async () => {
  await call('/api/auth/register', { method: 'POST', body: { email: 'abs@example.com', password: 'studentpass123', name: 'ایبسٹریکٹ طالب' } });
  const t = await login('abs@example.com', 'studentpass123');
  const badLang = await call('/api/help/abstract/themes', { method: 'POST', token: t, body: { language: 'fr' } });
  assert.equal(badLang.status, 400);
  assert.equal(badLang.data.error.code, 'bad_language');
  const badLang2 = await call('/api/help/abstract/write', { method: 'POST', token: t, body: { language: '', theme: 'x' } });
  assert.equal(badLang2.status, 400);
  const noTheme = await call('/api/help/abstract/write', { method: 'POST', token: t, body: { language: 'en' } });
  assert.equal(noTheme.status, 400);
  assert.equal(noTheme.data.error.code, 'bad_theme');
  const valid = await call('/api/help/abstract/themes', { method: 'POST', token: t, body: { language: 'ur', conference: { title: 'بین الاقوامی کانفرنس' } } });
  assert.equal(valid.status, 501, 'valid input + valid token reaches the key check (no GEMINI_API_KEY in tests)');
  assert.equal(valid.data.error.code, 'ai_not_configured');
  const validWrite = await call('/api/help/abstract/write', { method: 'POST', token: t, body: { language: 'en', theme: 'AI in madrasa education' } });
  assert.equal(validWrite.status, 501);
});

test('achievements: create stamps ts + date-derived month; spotlight sanitized, windowed; admin hide keeps the record', async () => {
  const tokA = await login('approved-old@example.com', 'newpass123');
  const tokB = await login('haspass@example.com', 'original123');
  // A date ~3 months ago (achievement's OWN date governs the month).
  const nowD = new Date();
  const oldD = new Date(nowD.getFullYear(), nowD.getMonth() - 3, 15);
  const oldDate = oldD.getFullYear() + '-' + String(oldD.getMonth() + 1).padStart(2, '0') + '-15';
  const oldMonth = oldD.getFullYear() + '-' + (oldD.getMonth() + 1);
  const before = Date.now();
  const created = await call('/api/users/me/achievements', {
    method: 'POST', token: tokA,
    body: { doc: { cat: 'کانفرنس میں شرکت/پریزنٹیشن', title: 'اسپاٹ لائٹ ٹیسٹ کارنامہ', desc: 'ٹیسٹ تفصیل', date: oldDate, evidence: 'proof.pdf', link: '', email: 'spoof@example.com', month: '1999-1', ts: 1 } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const doc = created.data.doc;
  assert.equal(doc.email, 'approved-old@example.com', 'email stamped from JWT, never from the client body');
  assert.equal(doc.month, oldMonth, 'stored month derived from the achievement date, not submission month');
  assert.ok(typeof doc.ts === 'number' && doc.ts >= before && doc.ts <= Date.now(), 'server-stamped precise ts');
  assert.equal(doc.spotlightHidden, false);
  assert.equal(doc.none, false);
  // Future date rejected; missing evidence rejected.
  const fut = new Date(Date.now() + 5 * 24 * 3600 * 1000);
  const futDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(fut);
  const badFuture = await call('/api/users/me/achievements', {
    method: 'POST', token: tokA,
    body: { doc: { cat: 'کورس تکمیل', title: 'مستقبل', desc: 'x', date: futDate, evidence: 'a.pdf', link: '' } },
  });
  assert.equal(badFuture.status, 400);
  assert.equal(badFuture.data.error.code, 'future_date');
  const noEv = await call('/api/users/me/achievements', {
    method: 'POST', token: tokA,
    body: { doc: { cat: 'کورس تکمیل', title: 'بے ثبوت', desc: 'x', date: oldDate, evidence: '', link: '' } },
  });
  assert.equal(noEv.status, 400);
  assert.equal(noEv.data.error.code, 'missing_evidence');
  // Own list contains exactly the one created record.
  const mine = await call('/api/users/me/achievements', { token: tokA });
  assert.equal(mine.status, 200);
  assert.equal(mine.data.docs.filter((x) => x.id === doc.id).length, 1);
  // Spotlight: a SECOND student sees it — sanitized projection only.
  const spot = await call('/api/users/achievements/spotlight', { token: tokB });
  assert.equal(spot.status, 200);
  const s = spot.data.docs.find((x) => x.id === doc.id);
  assert.ok(s, 'new achievement appears in another student\'s spotlight');
  assert.equal(s.title, 'اسپاٹ لائٹ ٹیسٹ کارنامہ');
  assert.equal(s.date, oldDate);
  for (const k of ['email', 'evidence', 'link', 'desc']) assert.equal(s[k], undefined, 'spotlight must not leak ' + k);
  // Admin list carries the full record (evidence intact).
  const admTok = await login('admin@example.com', 'adminpass123');
  const lst = await call('/api/admin/lists/achievements?limit=200', { token: admTok });
  assert.equal(lst.status, 200);
  const full = lst.data.docs.find((x) => x.id === doc.id);
  assert.ok(full, 'admin list includes the achievement');
  assert.equal(full.evidence, 'proof.pdf');
  // Admin hide: gone from the spotlight, record intact everywhere else.
  const hide = await call('/api/admin/achievements/' + doc.id + '/spotlight-visibility', { method: 'POST', token: admTok, body: { hidden: true } });
  assert.equal(hide.status, 200);
  assert.equal(hide.data.spotlightHidden, true);
  const spot2 = await call('/api/users/achievements/spotlight', { token: tokB });
  assert.ok(!spot2.data.docs.some((x) => x.id === doc.id), 'hidden entry leaves the spotlight');
  const mine2 = await call('/api/users/me/achievements', { token: tokA });
  assert.ok(mine2.data.docs.some((x) => x.id === doc.id && x.spotlightHidden === true), 'record intact in the owner list');
  const lst2 = await call('/api/admin/lists/achievements?limit=200', { token: admTok });
  assert.ok(lst2.data.docs.some((x) => x.id === doc.id), 'record intact in the admin list');
  // Students cannot use the admin visibility route.
  const stuHide = await call('/api/admin/achievements/' + doc.id + '/spotlight-visibility', { method: 'POST', token: tokA, body: { hidden: false } });
  assert.equal(stuHide.status, 403);
  // Window: backdate ts beyond 6h directly in DB -> spotlight drops it,
  // own list keeps it.
  const d = await db();
  await d.collection('achievements').updateOne({ _id: doc.id }, { $set: { ts: Date.now() - 7 * 3600 * 1000, spotlightHidden: false } });
  const spot3 = await call('/api/users/achievements/spotlight', { token: tokB });
  assert.ok(!spot3.data.docs.some((x) => x.id === doc.id), 'expired (>6h) entry leaves the spotlight');
  const mine3 = await call('/api/users/me/achievements', { token: tokA });
  assert.ok(mine3.data.docs.some((x) => x.id === doc.id), 'expired entry stays in the owner record');
});
