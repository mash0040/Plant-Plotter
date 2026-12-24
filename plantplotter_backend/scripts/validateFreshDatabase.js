// Explicit integration check: owns a disposable Docker database, never reads .env.
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync, mkdtempSync, rmdirSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { createDatabasePool } = require('../config/databasePool');
const { buildDatabasePoolConfig } = require('../config/databasePoolConfig');

const run = promisify(execFile);
const databaseDir = path.resolve(__dirname, '../../plantplotter_db');
const read = (file) => readFileSync(path.join(databaseDir, file), 'utf8');
const container = `plantplotter-schema-${randomBytes(6).toString('hex')}`;
const password = randomBytes(24).toString('hex');
const workDir = mkdtempSync(path.join(os.tmpdir(), 'plantplotter-schema-'));
const docker = (args, options = {}) => run('docker', args, {
  windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024, ...options
});
let db;
let backend;
let backendClosed;
let created = false;
let backendOutput = '';
let validationEnv;
const signupEmails = [];

async function runRestore(expectedExit = 0) {
  let result;
  try {
    result = await run(process.execPath, [path.resolve(__dirname, 'restoreDemoData.js')], {
      cwd: workDir, env: validationEnv, windowsHide: true, timeout: 30000
    });
    assert.equal(expectedExit, 0, 'Restore should have refused this fixture');
    assert.match(result.stdout, /Restore committed: 5 gardens, 65 plants, 23 tasks, 40 activities/);
  } catch (error) {
    if (expectedExit === 0) throw error;
    assert.equal(error.code, expectedExit);
    assert.match(error.stderr, /Restore failed/);
    assert.doesNotMatch(error.stdout || '', /Restore committed/);
  }
}

async function eventually(check, description) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await check()) return;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function stopBackend() {
  if (!backend) return;
  if (backend.exitCode === null) backend.kill();
  await backendClosed;
  backend = null;
}

async function validateNumericIds(request, cookie) {
  const task = { title: 'Water', due_date: '2099-01-01', task_type: 'water' };
  const activity = { activity_type: 'watered', activity_date: '2026-03-08' };
  const cases = [
    ['GET', '/gardens/1abc'],
    ['GET', '/gardens/2147483648/plants'],
    ['PUT', '/gardens/1.5/planner', { garden: { name: 'Test', width: 4, height: 4 }, plantedItems: [] }],
    ['DELETE', '/gardens/bad'],
    ['DELETE', '/gardens/1/plants/not-an-id'],
    ['GET', '/advice/garden/1e2'],
    ['GET', '/tasks?gardenId=1&gardenId=2'],
    ['GET', '/activities?gardenId=bad'],
    ['GET', '/tasks?gardenId='],
    ['GET', '/activities?gardenId=0'],
    ['GET', '/gardens/-1'],
    ['POST', '/tasks', { ...task, garden_id: '1abc' }],
    ['POST', '/activities', { ...activity, garden_id: 2147483648 }],
    ['PATCH', '/tasks/bad', { status: 'completed' }],
    ['PUT', '/activities/1.5', activity],
    ['DELETE', '/tasks/2147483648'],
    ['DELETE', '/activities/bad']
  ];
  for (const [method, route, body] of cases) {
    const result = await request(route, body, cookie, 400, method);
    assert.equal(result.body.code, 'VALIDATION_ERROR', route);
    assert.ok(result.body.errors, route);
  }
  await request('/gardens/bad', null, null, 401);
  await request('/gardens/2147483647', null, cookie, 404);
  await request('/plants/tomato', null, cookie);
  console.log('PASS: invalid numeric IDs return 400, authentication, not-found and text IDs preserved');
}

async function validateDemo(request) {
  const demoSection = readFileSync(path.resolve(databaseDir, '../README.md'), 'utf8')
    .split('## Demo')[1]?.split('## ')[0];
  assert.ok(demoSection, 'README must document the demo account');
  const email = demoSection.match(/- Email:\s*(\S+)/)?.[1];
  const demoPassword = demoSection.match(/- Password:\s*(\S+)/)?.[1];
  assert.ok(email);
  assert.ok(demoPassword);
  const { rows: users } = await db.query('SELECT id, email, role, preferences FROM users');
  assert.equal(users.length, 1, 'Seed must create only the required demo user');
  assert.equal(users[0].id, 1);
  assert.equal(users[0].email, email);
  assert.equal(users[0].role, 'user');
  assert.equal(users[0].preferences, null);

  const demo = await request('/auth/login', { email, password: demoPassword });
  assert.ok(demo.cookie, 'Documented demo credentials must issue a session');
  assert.equal(demo.body.user.isProtectedDemo, true);
  await validateNumericIds(request, demo.cookie);
  const catalogue = (await request('/plants', null, demo.cookie)).body;
  assert.equal(catalogue.length, 103);
  assert.equal(catalogue[0].category, 'vegetables');
  assert.ok(catalogue.find(p => p.id === 'tomato').companion_plants.includes('basil'));
  await request('/advice/plant/tomato', null, demo.cookie);
  await request('/advice/garden/1', null, demo.cookie);
  const profile = await request('/users/profile', null, demo.cookie);
  assert.equal(profile.body.preferences, null);
  const gardens = (await request('/gardens', null, demo.cookie)).body;
  assert.ok(gardens.length >= 5, 'Demo account must see the showcase gardens');
  const totals = { plants: 0, tasks: 0, activities: 0 };
  for (const garden of gardens) {
    assert.equal(garden.isDeletionProtected, true);
    assert.ok(!Object.hasOwn(garden, 'demo_showcase_key'));
    await request(`/gardens/${garden.id}`, null, demo.cookie);
    const plants = (await request(`/gardens/${garden.id}/plants`, null, demo.cookie)).body;
    assert.ok(plants.length > 0, `${garden.name}: planner must have planted items`);
    totals.plants += plants.length;
    for (const route of ['tasks', 'activities']) {
      const records = (await request(`/${route}?gardenId=${garden.id}`, null, demo.cookie)).body;
      assert.ok(records.length > 0, `${garden.name}: tracker must have ${route}`);
      assert.ok(records.every(record => record.garden_id === garden.id && record.user_id === users[0].id),
        `${garden.name}: ${route} must belong to the demo user and selected garden`);
      totals[route] += records.length;
      assert.ok(records.every(record => record.isDeletionProtected === true && !Object.hasOwn(record, 'demo_showcase_key')));
      const blocked = await request(`/${route}/${records[0].id}`, {}, demo.cookie, 403, 'DELETE');
      assert.equal(blocked.body.code, 'DEMO_DATA_PROTECTED');
    }
    const blocked = await request(`/gardens/${garden.id}`, {}, demo.cookie, 403, 'DELETE');
    assert.equal(blocked.body.code, 'DEMO_DATA_PROTECTED');
  }
  assert.ok(totals.plants >= 65 && totals.tasks >= 23 && totals.activities >= 40,
    'Demo API must expose the populated showcase dataset');
  const experiment = await request('/gardens', { name: 'Demo experiment', width: 4, height: 4 }, demo.cookie, 201);
  assert.equal(experiment.body.isDeletionProtected, false);
  await request(`/gardens/${experiment.body.id}`, {}, demo.cookie, 200, 'DELETE');
  const summaries = (await request('/gardens/summary', null, demo.cookie)).body;
  assert.equal(summaries.length, 5);
  assert.ok(summaries.every(garden => garden.isDeletionProtected));
  for (const [table, expected] of [['gardens', 5], ['planted_items', 65], ['garden_tasks', 23], ['garden_activities', 40]]) {
    const { rows: [row] } = await db.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
    assert.equal(row.count, expected, `${table}: blocked requests must preserve all canonical data`);
  }
  await request('/auth/logout', {}, demo.cookie);
  console.log('PASS: documented demo login, unset preferences, and populated garden/planner/tracker API data');
}

async function validateDatabase() {
  // All acquisitions share the same queue, including one-off pool queries.
  const held = await db.connect();
  const queued = db.query('SELECT 1 AS probe');
  try {
    await assert.rejects(db.connect(), { code: 'DB_QUEUE_FULL' });
    await assert.rejects(db.query('SELECT 1'), { code: 'DB_QUEUE_FULL' });
  } finally {
    held.release();
  }
  assert.equal((await queued).rows[0].probe, 1);
  for (const [sql, code] of [
    ["UPDATE garden_tasks SET is_recurring = TRUE, recurring_pattern = NULL WHERE id = 1", '23514'],
    ["UPDATE garden_tasks SET task_type = 'unknown' WHERE id = 1", '23514'],
    ["UPDATE gardens SET user_id = -1 WHERE id = 1", '23503'],
    ["UPDATE gardens SET demo_showcase_key = 'garden-2' WHERE id = 1", '23505'],
    ["UPDATE users SET session_version = -1 WHERE id = 1", '23514'],
    ["INSERT INTO users (username,email,password_hash) VALUES ('duplicate',' DEMO@PLANTPLOTTER.COM ','test')", '23505']
  ]) await assert.rejects(db.query(sql), { code });
  console.log('PASS: bounded pool, queue recovery, domain, ownership and uniqueness constraints');
}

async function validatePlanner(request, cookie, id) {
  assert.ok(Number.isInteger(id) && id > 5);
  const garden = { name: 'Personal layout', width: 5, height: 4 };
  const plant = { plant_id: 'basil', plant_name: 'Basil', plant_category: 'herbs',
    x_position: 1, y_position: 2, planted_date: '2026-03-08' };
  const layout = { garden, plantedItems: [plant] };
  await request('/gardens/1/planner', layout, cookie, 404, 'PUT');
  await request('/gardens/1', null, cookie, 404);
  await request(`/gardens/${id}/planner`, layout, cookie, 200, 'PUT');
  const readPlants = async () => (await request(`/gardens/${id}/plants`, null, cookie)).body;
  const saved = await readPlants();
  assert.equal(saved[0].plantedDate, plant.planted_date);
  assert.ok(saved[0].id > 65);
  await db.query("ALTER TABLE planted_items ADD CONSTRAINT reject_layout CHECK (plant_name <> 'Fail') NOT VALID");
  try {
    await request(`/gardens/${id}/planner`, {
      garden: { ...garden, name: 'Must roll back' }, plantedItems: [plant, { ...plant, plant_name: 'Fail' }]
    }, cookie, 500, 'PUT');
  } finally {
    await db.query('ALTER TABLE planted_items DROP CONSTRAINT reject_layout');
  }
  assert.deepEqual(await readPlants(), saved);
  const list = (await request('/gardens', null, cookie)).body;
  assert.deepEqual(list.map(row => row.name), [garden.name]);
  const task = (await request('/tasks', { garden_id: id, task_type: 'water', title: 'Monthly',
    due_date: '2099-01-31', is_recurring: true, recurring_pattern: 'monthly' }, cookie, 201)).body;
  assert.ok(task.id > 23);
  await Promise.all([1, 2].map(() => request(`/tasks/${task.id}`, { status: 'completed' }, cookie, 200, 'PATCH')));
  const tasks = (await request(`/tasks?gardenId=${id}`, null, cookie)).body;
  assert.deepEqual(tasks.map(t => [t.due_date, t.status]), [['2099-01-31', 'completed'], ['2099-02-28', 'pending']]);
  for (const time of [null, '09:15']) {
    const activity = (await request('/activities', { garden_id: id, activity_type: 'watered',
      activity_time: time, activity_date: '2026-03-08' }, cookie, 201)).body;
    assert.ok(activity.id > 40);
  }
  const history = (await request(`/activities?gardenId=${id}&date=2026-03-08`, null, cookie)).body;
  assert.deepEqual(history.map(a => a.activity_time), ['09:15:00', null]);
  assert.ok(history.every(a => a.activity_date === '2026-03-08'));
  const first = history[0];
  const update = { activity_type: 'pruned', activity_date: '2026-03-09' };
  for (const fields of [update, { ...update, activity_time: null }]) {
    const edited = await request(`/activities/${first.id}`, fields, cookie, 200, 'PUT');
    assert.equal(edited.body.activity_time, fields === update ? '09:15:00' : null);
  }
  assert.equal((await request('/activities?date=2026-03-09', null, cookie)).body.length, 1);
  console.log('PASS: isolated planner save and rollback, date handling, concurrent recurrence and activity ordering');
}

async function validateAuth(port) {
  const api = `http://127.0.0.1:${port}/api`;
  const request = async (route, body, cookie, expected = 200, method) => {
    const response = await fetch(`${api}${route}`, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Protection': '1', ...(cookie ? { Cookie: cookie } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5000)
    });
    if (Array.isArray(expected)) assert.ok(expected.includes(response.status), route + ': ' + response.status);
    else assert.equal(response.status, expected, `${route}: unexpected HTTP status`);
    const result = await response.json();
    return { status: response.status, body: result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  await eventually(async () => {
    if (backend.exitCode !== null) throw new Error('Backend exited before becoming ready');
    try { return (await fetch(`${api}/health`, { signal: AbortSignal.timeout(1000) })).ok; }
    catch { return false; }
  }, 'backend startup');

  await validateDemo(request);

  const email = 'schema-check@example.com';
  const oldPassword = 'SchemaCheck!2026';
  const newPassword = 'SchemaChanged!2026';
  const pending = await request('/auth/register', { username: 'Schema Check', email, password: oldPassword }, null, 202);
  assert.ok(pending.cookie.startsWith('plantplotter_signup='));
  const { rows: [count] } = await db.query('SELECT COUNT(*)::int AS count FROM users WHERE email = $1', [email]);
  assert.equal(count.count, 0, 'Signup must not create a user before verification');
  await request('/auth/verify', null, pending.cookie, 401);
  await request('/auth/login', { email, password: oldPassword }, null, 401);
  await eventually(() => signupEmails.some(message => message.to === email), 'mock signup delivery');
  const code = signupEmails.find(message => message.to === email).code;
  const registered = await request('/auth/register/verify', { ...pending.body.pending, code }, pending.cookie, 201);
  assert.ok(registered.cookie.startsWith('plantplotter_session='));
  await request('/auth/register/verify', { ...pending.body.pending, code }, pending.cookie, 400);
  const { rows: [verified] } = await db.query('SELECT email_verified FROM users WHERE email = $1', [email]);
  assert.equal(verified.email_verified, true);
  const loggedIn = await request('/auth/login', { email, password: oldPassword });
  assert.ok(loggedIn.cookie, 'Login must issue a session cookie');
  await request('/auth/verify', null, loggedIn.cookie);
  await request('/auth/forgot-password', { email });
  await eventually(() => /Dev reset link: (\S+)/.test(backendOutput), 'development reset link');
  const token = new URL(backendOutput.match(/Dev reset link: (\S+)/)[1]).searchParams.get('token');
  const { rows } = await db.query('SELECT reset_password_token_hash, reset_password_expires, session_version FROM users WHERE email = $1', [email]);
  const { createHash } = require('node:crypto');
  assert.equal(rows[0].reset_password_token_hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(rows[0].reset_password_expires > new Date());
  assert.equal(rows[0].session_version, 0);
  await request('/auth/reset-password', { token: 'invalid', password: newPassword, confirmPassword: newPassword }, null, 400);
  const resets = await Promise.all([1, 2].map(() =>
    request('/auth/reset-password', { token, password: newPassword, confirmPassword: newPassword }, null, [200, 400])));
  assert.deepEqual(resets.map(r => r.status).sort(), [200, 400]);
  const { rows: resetRows } = await db.query('SELECT reset_password_token_hash, reset_password_expires, session_version FROM users WHERE email = $1', [email]);
  assert.equal(resetRows[0].reset_password_token_hash, null);
  assert.equal(resetRows[0].reset_password_expires, null);
  assert.equal(resetRows[0].session_version, 1);
  await request('/auth/verify', null, loggedIn.cookie, 401);
  await request('/auth/verify', null, registered.cookie, 401);
  await request('/auth/login', { email, password: oldPassword }, null, 401);
  const newLogin = await request('/auth/login', { email, password: newPassword });
  await request('/auth/verify', null, newLogin.cookie);
  const ownGarden = await request('/gardens', { name: 'Personal experiment', width: 4, height: 4 }, newLogin.cookie, 201);
  await validatePlanner(request, newLogin.cookie, ownGarden.body.id);
  for (const [route, body] of [
    ['tasks', { garden_id: ownGarden.body.id, title: 'Water basil', due_date: '2099-01-01', task_type: 'water' }],
    ['activities', { garden_id: ownGarden.body.id, activity_type: 'watered' }]
  ]) {
    const created = await request(`/${route}`, body, newLogin.cookie, 201);
    assert.equal(created.body.isDeletionProtected, false);
    await request(`/${route}/${created.body.id}`, {}, newLogin.cookie, 200, 'DELETE');
  }
  await request(`/gardens/${ownGarden.body.id}`, {}, newLogin.cookie, 200, 'DELETE');
  for (const table of ['planted_items', 'garden_tasks', 'garden_activities']) {
    const children = await db.query(`SELECT id FROM ${table} WHERE garden_id = $1`, [ownGarden.body.id]);
    assert.equal(children.rowCount, 0, table + ' must cascade on garden deletion');
  }
  const preserved = await request('/gardens', { name: 'Keep across restore', width: 3, height: 3 }, newLogin.cookie, 201);
  await request('/auth/reset-password', { token, password: newPassword, confirmPassword: newPassword }, null, 400);
  console.log('PASS: backend registration, login, password reset, token consumption, and session revocation');
  await require('./validateDemoRestore')(db, request, runRestore);
  const personal = await request('/gardens', null, newLogin.cookie);
  assert.deepEqual(personal.body.map(garden => garden.id), [preserved.body.id]);
  await request('/users/account', { password: 'wrong' }, newLogin.cookie, 403, 'DELETE');
  const deletions = await Promise.all([1, 2].map(() =>
    request('/users/account', { password: newPassword }, newLogin.cookie, [200, 401, 404], 'DELETE')));
  assert.equal(deletions.filter(r => r.status === 200).length, 1);
  await request('/auth/verify', null, newLogin.cookie, 401);
  assert.equal((await db.query('SELECT id FROM gardens WHERE id = $1', [preserved.body.id])).rowCount, 0);
  console.log('PASS: concurrent reset and account deletion, session revocation');
}

async function main() {
  console.log('Starting disposable PostgreSQL 16 (Docker may download the image)...');
  await docker(['run', '--detach', '--rm', '--name', container, '--publish', '127.0.0.1::5432',
    '--env', `POSTGRES_PASSWORD=${password}`, '--env', 'POSTGRES_DB=garden_plotter', 'postgres:16-alpine']);
  created = true;
  const { stdout } = await docker(['port', container, '5432/tcp']);
  const dbPort = Number(stdout.trim().split(':').pop());
  assert.ok(Number.isInteger(dbPort) && dbPort > 0);
  const apiPort = await freePort();
  validationEnv = { ...process.env, NODE_ENV: 'test', TZ: 'Pacific/Auckland', SIGNUP_EMAIL_MODE: 'email', PORT: String(apiPort), JWT_SECRET: randomBytes(32).toString('hex'),
      DB_HOST: '127.0.0.1', DB_PORT: String(dbPort), DB_USER: 'postgres', DB_PASSWORD: password,
      DB_NAME: 'garden_plotter', DB_SSL: 'false', DB_SSL_CA_PATH: '', DB_CONNECT_TIMEOUT_MS: '2000',
      DB_QUEUE_LIMIT: '50', DB_CONNECTION_LIMIT: '10', DB_IDLE_TIMEOUT_MS: '60000',
      EMAIL_PROVIDER: '', EMAIL_FROM: '', RESEND_API_KEY: '', SENDGRID_API_KEY: '',
      PASSWORD_RESET_BASE_URL: 'http://localhost:3000/reset-password' };
  const config = buildDatabasePoolConfig({ env: validationEnv });
  db = createDatabasePool({ ...config, max: 1, queueLimit: 1 });
  await eventually(async () => {
    try { await db.query('SELECT 1'); return true; } catch { return false; }
  }, 'PostgreSQL startup');
  await db.query(read('plantPlotterSchema.sql'));
  await db.query(read('data_instance.sql'));
  for (const [table, expected] of Object.entries({
    users: 1, plant_library: 103, gardens: 5, planted_items: 65, garden_tasks: 23, garden_activities: 40
  })) {
    const { rows } = await db.query(`SELECT count(*)::int AS count FROM ${table}`);
    assert.equal(rows[0].count, expected, table);
  }
  console.log('PASS: fresh PostgreSQL schema and exact seed counts');
  await validateDatabase();
  backend = spawn(process.execPath, ['--require', path.resolve(__dirname, 'fixtures/validationEmail.js'), path.resolve(__dirname, '../server.js')], {
    cwd: workDir, windowsHide: true, env: validationEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  backend.on('message', message => { if (message.type === 'signup-email') signupEmails.push(message); });
  backendClosed = once(backend, 'close');
  backend.stdout.on('data', chunk => { backendOutput += chunk; });
  backend.stderr.on('data', chunk => { backendOutput += chunk; });
  await validateAuth(apiPort);
  await stopBackend();
  const previousDir = process.cwd();
  try {
    process.chdir(workDir); // Isolate dotenv in the signup service's configuration imports.
    await require('./validateSignup')(db, validationEnv);
  } finally {
    process.chdir(previousDir);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await stopBackend();
  if (db) await db.end();
  if (created) await docker(['rm', '--force', '--volumes', container]);
  rmdirSync(workDir);
  console.log('Disposable validation resources removed.');
});
