const { transaction } = require('./transaction');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const JWT_SECRET = require('../config/jwtSecret');
const { sendSignupCodeEmail } = require('./emailService');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const hashCredential = value => crypto.createHash('sha256').update(value).digest('hex');
const verifierKey = crypto.createHmac('sha256', JWT_SECRET).update('plantplotter/signup-code/v1').digest();
const codeVerifier = (attempt, code) => crypto.createHmac('sha256', verifierKey)
  .update(JSON.stringify([attempt.id, attempt.email, attempt.revision, code])).digest('hex');
const failure = (status, code, message, extra = {}) => ({ status, body: { code, message, ...extra } });
const unavailable = () => failure(400, 'SIGNUP_EXPIRED', 'This signup has expired. Start again to create your account.');
const duplicate = () => failure(409, 'EMAIL_ALREADY_REGISTERED', 'Email already registered. Sign in or use another email address.');

// Lock every bucket in a stable order. Limits live in PostgreSQL, shared across API
// instances, restarts, new attempts and resends. Only expired buckets are reset.
async function takeBudget(connection, specifications, now) {
  const buckets = [];
  for (const [kind, identity, duration, maximum] of specifications
    .map(([kind, identity, duration, maximum]) => [kind, hashCredential(identity), duration, maximum])
    .sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`))) {
    const key = `${kind}:${identity}`;
    // The no-op update locks an existing bucket until commit, including
    // between an expiry cleanup and a concurrent request for the same key.
    const { rows: [bucket] } = await connection.query(
      `INSERT INTO signup_limits (bucket_key, used, expires_at) VALUES ($1, 0, $2)
       ON CONFLICT (bucket_key) DO UPDATE SET bucket_key = EXCLUDED.bucket_key
       RETURNING used, expires_at`, [key, new Date(now + duration)]
    );
    const expired = new Date(bucket.expires_at).getTime() <= now;
    if (!expired && bucket.used >= maximum) {
      return failure(429, 'RATE_LIMITED', 'Too many requests. Please wait before trying again.', {
        retryAfter: Math.max(1, Math.ceil((new Date(bucket.expires_at).getTime() - now) / 1000))
      });
    }
    buckets.push({ key, used: expired ? 0 : bucket.used, expires: expired ? new Date(now + duration) : bucket.expires_at });
  }
  for (const bucket of buckets) {
    await connection.query('UPDATE signup_limits SET used = $1, expires_at = $2 WHERE bucket_key = $3', [bucket.used + 1, bucket.expires, bucket.key]);
  }
  return null;
}

const sendBudgets = (email, ip) => [
  ['send-email-cooldown', email, MINUTE, 1], ['send-email-hour', email, HOUR, 5],
  ['send-email-day', email, DAY, 10], ['send-ip-hour', ip, HOUR, 20], ['send-ip-day', ip, DAY, 100]
];
const publicAttempt = (attempt, now) => ({
  attemptId: attempt.id, revision: attempt.revision, email: attempt.email,
  delivery: attempt.delivery_state,
  expiresAt: attempt.code_expires_at,
  resendAfter: Math.max(0, Math.ceil((new Date(attempt.resend_at).getTime() - now) / 1000)),
  exhausted: attempt.failed_guesses >= 5
});

function createSignupService({ db, sendEmail = sendSignupCodeEmail, now = Date.now,
  generateCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0') }) {
  async function load(connection, credential, lock = false) {
    if (typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential)) return null;
    const { rows } = await connection.query(`SELECT * FROM pending_signups WHERE credential_hash = $1${lock ? ' FOR UPDATE' : ''}`, [hashCredential(credential)]);
    return rows[0] || null;
  }
  const usable = attempt => attempt && new Date(attempt.expires_at).getTime() > now();
  const matches = (attempt, input) => attempt.id === input.attemptId && attempt.revision === input.revision;
  async function cleanup() {
    for (const [table, key] of [['pending_signups', 'id'], ['signup_limits', 'bucket_key']]) {
      await db.query(`DELETE FROM ${table} WHERE ${key} IN (
        SELECT ${key} FROM ${table} WHERE expires_at <= $1
        ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
      )`, [new Date(now())]);
    }
  }
  async function deliver(attempt, code) {
    let accepted = false;
    try {
      const result = await sendEmail({ to: attempt.email, code });
      accepted = result?.sent === true;
    } catch { /* Never log provider errors: they may contain message bodies. */ }
    // A slow provider response cannot reactivate a changed/consumed generation.
    const result = await db.query(`UPDATE pending_signups SET delivery_state = $1
      WHERE id = $2 AND revision = $3 AND delivery_state = 'sending' AND consumed_at IS NULL`,
    [accepted ? 'sent' : 'failed', attempt.id, attempt.revision]);
    if (result.rowCount !== 1) return failure(409, 'SIGNUP_CHANGED', 'Your signup changed. Reload to continue with the latest details.');
    attempt.delivery_state = accepted ? 'sent' : 'failed';
    return { status: 202, body: { pending: publicAttempt(attempt, now()),
      message: accepted ? 'Check your inbox for your verification code.' : 'We could not send your code. Use Resend code to try again.' } };
  }
  function prepare(attempt, email = attempt.email) {
    let code;
    // Even an accidental random collision must not make the previous email's
    // six digits valid after a resend or address correction.
    do { code = generateCode(); } while (attempt.code_verifier && codeVerifier(attempt, code) === attempt.code_verifier);
    const timestamp = now();
    Object.assign(attempt, { email, revision: attempt.revision + 1, failed_guesses: 0,
      code_expires_at: new Date(timestamp + 10 * MINUTE), resend_at: new Date(timestamp + MINUTE), delivery_state: 'sending' });
    attempt.code_verifier = codeVerifier(attempt, code);
    return code;
  }
  async function existing(connection, email) {
    const { rows: users } = await connection.query('SELECT id FROM users WHERE lower(btrim(email)) = $1', [email]);
    return users.length > 0;
  }
  return {
    async start({ username, email, password, ip, credential: previousCredential, onReserved = () => {} }) {
      if (await existing(db, email)) return duplicate();
      await cleanup();
      const credential = crypto.randomBytes(32).toString('hex');
      const attempt = { id: crypto.randomUUID(), credential_hash: hashCredential(credential), username, email,
        password_hash: await bcrypt.hash(password, 10), revision: 0, expires_at: new Date(now() + DAY) };
      const code = prepare(attempt);
      const reserved = await transaction(db, async connection => {
        const previous = await load(connection, previousCredential, true);
        const limited = await takeBudget(connection, sendBudgets(email, ip), now());
        if (limited) return limited;
        if (previous && !previous.consumed_at) {
          await connection.query('DELETE FROM pending_signups WHERE id = $1', [previous.id]);
        }
        await connection.query(`INSERT INTO pending_signups
          (id, credential_hash, username, email, password_hash, revision, code_verifier,
           code_expires_at, resend_at, delivery_state, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [attempt.id, attempt.credential_hash, username, email, attempt.password_hash, attempt.revision,
          attempt.code_verifier, attempt.code_expires_at, attempt.resend_at, attempt.delivery_state, attempt.expires_at]);
        return null;
      });
      if (reserved) return reserved;
      onReserved(credential);
      return { ...await deliver(attempt, code), credential };
    },
    async status(credential) {
      const attempt = await load(db, credential);
      if (!usable(attempt)) return { status: 200, body: { pending: null } };
      if (attempt.consumed_at) return { status: 200, body: { pending: null, completed: true } };
      return { status: 200, body: { pending: publicAttempt(attempt, now()) } };
    },
    async resend({ credential, ip, email, ...input }) {
      let attempt;
      let code;
      const reserved = await transaction(db, async connection => {
        attempt = await load(connection, credential, true);
        if (!usable(attempt) || attempt.consumed_at) return unavailable();
        if (!matches(attempt, input)) return failure(409, 'SIGNUP_CHANGED', 'Your signup changed. Reload to continue with the latest details.');
        const remaining = Math.ceil((new Date(attempt.resend_at).getTime() - now()) / 1000);
        if (remaining > 0) return failure(429, 'RATE_LIMITED', 'Please wait before requesting another code.', { retryAfter: remaining });
        const destination = email || attempt.email;
        if (await existing(connection, destination)) return duplicate();
        const limited = await takeBudget(connection, sendBudgets(destination, ip), now());
        if (limited) return limited;
        code = prepare(attempt, destination);
        await connection.query(`UPDATE pending_signups SET email = $1, revision = $2, code_verifier = $3,
          code_expires_at = $4, resend_at = $5, delivery_state = 'sending', failed_guesses = 0 WHERE id = $6`,
        [attempt.email, attempt.revision, attempt.code_verifier, attempt.code_expires_at, attempt.resend_at, attempt.id]);
        return null;
      });
      return reserved || deliver(attempt, code);
    },
    async verify({ credential, ip, code, ...input }) {
      return transaction(db, async connection => {
        const attempt = await load(connection, credential, true);
        if (!usable(attempt)) return unavailable();
        if (attempt.consumed_at) return failure(400, 'CODE_CONSUMED', 'This code has already been used. Sign in to your account.');
        if (!matches(attempt, input)) return failure(409, 'SIGNUP_CHANGED', 'Your signup changed. Reload to continue with the latest details.');
        if (attempt.failed_guesses >= 5) return failure(400, 'CODE_EXHAUSTED', 'Too many incorrect codes. Request a new code.');
        if (new Date(attempt.code_expires_at).getTime() <= now()) return failure(400, 'CODE_EXPIRED', 'This code has expired. Request a new code.');
        if (attempt.delivery_state !== 'sent') return failure(400, 'CODE_NOT_SENT', 'Your code is not ready. Wait a moment or resend it.');
        const limited = await takeBudget(connection, [
          ['guess-email-hour', attempt.email, HOUR, 25], ['guess-ip-hour', ip, HOUR, 100]
        ], now());
        if (limited) return limited;
        const valid = typeof code === 'string' && /^\d{6}$/.test(code)
          && crypto.timingSafeEqual(Buffer.from(codeVerifier(attempt, code), 'hex'), Buffer.from(attempt.code_verifier, 'hex'));
        if (!valid) {
          await connection.query('UPDATE pending_signups SET failed_guesses = failed_guesses + 1 WHERE id = $1', [attempt.id]);
          const message = attempt.failed_guesses >= 4 ? 'Too many incorrect codes. Request a new code.' : 'Enter the six-digit code from your latest email.';
          return failure(400, attempt.failed_guesses >= 4 ? 'CODE_EXHAUSTED' : 'CODE_INVALID', message, { errors: { code: message } });
        }
        // A competing attempt may already have registered this address. Keep
        // the transaction usable so the guess budget is committed on conflict.
        const result = await connection.query(`INSERT INTO users
          (username, email, password_hash, is_active, email_verified, session_version, created_at, updated_at)
          VALUES ($1, $2, $3, TRUE, TRUE, 0, NOW(), NOW())
          ON CONFLICT (lower(btrim(email))) DO NOTHING RETURNING id`,
        [attempt.username, attempt.email, attempt.password_hash]);
        if (!result.rowCount) return duplicate();
        await connection.query(`UPDATE pending_signups SET consumed_at = $1, password_hash = NULL, code_verifier = NULL WHERE id = $2`, [new Date(now()), attempt.id]);
        return { status: 201, body: { user: { id: result.rows[0].id, username: attempt.username, email: attempt.email } } };
      });
    }
  };
}

module.exports = { createSignupService, codeVerifier, hashCredential };
