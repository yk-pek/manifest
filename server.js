// Manifest: a sky of ideas. One small server: Express + Postgres + server-sent events.
import express from 'express';
import pg from 'pg';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

// The rules of the game. All can be changed from the silo's environment.
export const RULES = {
  maxLength: 30, // characters per idea
  maxName: 20, // characters in a builder's name
  skyLimit: num('SKY_LIMIT', 50), // clouds the sky holds
  puffsPerDay: num('PUFFS_PER_DAY', 10), // per visitor, resets at 00:00 UTC
  fadeStartHours: num('FADE_START_HOURS', 72), // untouched this long: starts to shrink and grey
  fadeEndHours: num('FADE_END_HOURS', 336), // untouched this long: drifts out of the sky
};

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ideas (
      id serial PRIMARY KEY,
      text varchar(64) NOT NULL,
      norm text NOT NULL UNIQUE,
      puffs integer NOT NULL DEFAULT 0,
      in_sky boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_puff_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS budget (
      visitor text NOT NULL,
      day date NOT NULL,
      used integer NOT NULL DEFAULT 0,
      PRIMARY KEY (visitor, day)
    );
    CREATE TABLE IF NOT EXISTS puff_events (
      idea_id integer NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
      at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS puff_events_at ON puff_events (at);
    CREATE TABLE IF NOT EXISTS builders (
      idea_id integer NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
      visitor text NOT NULL,
      name varchar(40) NOT NULL,
      at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (idea_id, visitor)
    );
  `);
}

// ---------- text ----------

export function clean(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// "ZK email", "zk-email" and "zk email!" are the same idea.
export function normalise(text) {
  const lower = text.toLowerCase();
  return lower.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '') || lower;
}

// ---------- visitors (anonymous cookie) ----------

function visitor(req, res) {
  const m = /(?:^|;\s*)mid=([a-f0-9]{32})(?:;|$)/.exec(req.headers.cookie || '');
  let id = m && m[1];
  if (!id) {
    id = crypto.randomBytes(16).toString('hex');
    const secure = req.secure ? '; Secure' : '';
    res.append('Set-Cookie', `mid=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`);
  }
  return crypto.createHash('sha256').update(id).digest('hex');
}

async function puffsLeft(who, db = pool) {
  const r = await db.query(
    `SELECT used FROM budget WHERE visitor = $1 AND day = (now() AT TIME ZONE 'utc')::date`, [who]);
  return Math.max(0, RULES.puffsPerDay - (r.rows[0]?.used ?? 0));
}

async function mine(who) {
  const r = await pool.query('SELECT idea_id FROM builders WHERE visitor = $1', [who]);
  return { left: await puffsLeft(who), building: r.rows.map((x) => x.idea_id) };
}

// ---------- state ----------

async function publicState() {
  const r = await pool.query(`
    SELECT i.id, i.text, i.puffs, i.in_sky,
           extract(epoch FROM i.created_at) * 1000 AS created,
           extract(epoch FROM i.last_puff_at) * 1000 AS last,
           COALESCE(r.n, 0)::int AS recent,
           COALESCE((SELECT json_agg(b.name ORDER BY b.at) FROM builders b WHERE b.idea_id = i.id), '[]'::json) AS builders
    FROM ideas i
    LEFT JOIN (SELECT idea_id, count(*) AS n FROM puff_events
               WHERE at > now() - interval '24 hours' GROUP BY 1) r ON r.idea_id = i.id
    ORDER BY i.in_sky DESC, i.puffs DESC, i.id DESC
    LIMIT 400`);
  return {
    now: Date.now(),
    rules: RULES,
    ideas: r.rows.map((x) => ({
      id: x.id, text: x.text, puffs: x.puffs, sky: x.in_sky,
      created: Math.round(x.created), last: Math.round(x.last), recent: x.recent, builders: x.builders,
    })),
  };
}

// ---------- live updates ----------

const listeners = new Set();
let pending = null;
function broadcast() {
  if (pending) return;
  pending = setTimeout(async () => {
    pending = null;
    if (!listeners.size) return;
    try {
      const data = `data: ${JSON.stringify(await publicState())}\n\n`;
      for (const res of listeners) res.write(data);
    } catch (e) { console.error('broadcast failed', e.message); }
  }, 80);
}

// ---------- the rules ----------

async function tx(fn) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(7741)'); // one writer at a time; it is a small sky
    const out = await fn(db);
    await db.query('COMMIT');
    return out;
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    db.release();
  }
}

// Over the limit: the earliest cloud nobody has puffed goes first.
// If every cloud has been puffed, the one left alone longest goes.
// An idea somebody is building is a tree, not a cloud: it takes no room in the sky and is never bumped.
async function makeRoom(db, keepId) {
  const bumped = [];
  for (;;) {
    const c = await db.query(`SELECT count(*)::int AS n FROM ideas WHERE in_sky
      AND NOT EXISTS (SELECT 1 FROM builders b WHERE b.idea_id = ideas.id)`);
    if (c.rows[0].n <= RULES.skyLimit) break;
    const v = await db.query(`
      SELECT id, text FROM ideas WHERE in_sky AND id <> $1
        AND NOT EXISTS (SELECT 1 FROM builders b WHERE b.idea_id = ideas.id)
      ORDER BY (puffs = 0) DESC,
               CASE WHEN puffs = 0 THEN created_at ELSE last_puff_at END ASC, id ASC
      LIMIT 1`, [keepId]);
    if (!v.rows[0]) break;
    await db.query('UPDATE ideas SET in_sky = false WHERE id = $1', [v.rows[0].id]);
    bumped.push(v.rows[0].text);
  }
  return bumped;
}

async function spend(db, who) {
  const r = await db.query(`
    INSERT INTO budget (visitor, day, used) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1)
    ON CONFLICT (visitor, day) DO UPDATE SET used = budget.used + 1 WHERE budget.used < $2
    RETURNING used`, [who, RULES.puffsPerDay]);
  return r.rowCount > 0;
}

async function puff(db, who, id) {
  const idea = await db.query('SELECT id FROM ideas WHERE id = $1', [id]);
  if (!idea.rows[0]) return { error: 'gone', status: 404 };
  if (!(await spend(db, who))) return { error: 'out', status: 429 };
  await db.query(
    'UPDATE ideas SET puffs = puffs + 1, last_puff_at = now(), in_sky = true WHERE id = $1', [id]);
  await db.query('INSERT INTO puff_events (idea_id) VALUES ($1)', [id]);
  return { id, bumped: await makeRoom(db, id) };
}

async function sweep() {
  try {
    const r = await pool.query(
      `UPDATE ideas SET in_sky = false
       WHERE in_sky AND last_puff_at < now() - ($1 || ' hours')::interval
         AND NOT EXISTS (SELECT 1 FROM builders b WHERE b.idea_id = ideas.id)`, [RULES.fadeEndHours]);
    await pool.query(`DELETE FROM puff_events WHERE at < now() - interval '8 days'`);
    await pool.query(`DELETE FROM budget WHERE day < (now() AT TIME ZONE 'utc')::date - 7`);
    if (r.rowCount) broadcast();
  } catch (e) { console.error('sweep failed', e.message); }
}

// ---------- web ----------

export const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'self' https://*.silos.alternet.sh; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  });
  next();
});
app.use(express.json({ limit: '2kb' }));

const fontDir = path.join(path.dirname(require.resolve('@fontsource-variable/baloo-2/package.json')), 'files');
app.use('/fonts', express.static(fontDir, { maxAge: '30d', immutable: true }));
app.use(express.static(path.join(here, 'public'), { maxAge: '5m' }));

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/api/state', async (req, res) => {
  const who = visitor(req, res);
  res.set('Cache-Control', 'no-store');
  res.json({ ...(await publicState()), me: await mine(who) });
});

app.get('/events', async (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  res.write('retry: 4000\n\n');
  listeners.add(res);
  const beat = setInterval(() => res.write(': hi\n\n'), 25000);
  req.on('close', () => { clearInterval(beat); listeners.delete(res); });
});

// Writes must come from our own page (a custom header a plain form or link cannot send).
function ours(req, res, next) {
  if (req.get('X-Manifest') !== '1') return res.status(403).json({ error: 'forbidden' });
  next();
}

async function reply(res, who, result) {
  if (result.error && result.error !== 'out') return res.status(result.status).json({ error: result.error });
  broadcast();
  res.status(result.error ? 429 : 200).json({
    ...result, ...(await publicState()), me: await mine(who),
  });
}

app.post('/api/ideas', ours, async (req, res) => {
  const who = visitor(req, res);
  const text = clean(req.body?.text);
  const length = [...text].length;
  if (!length) return res.status(400).json({ error: 'empty' });
  if (length > RULES.maxLength) return res.status(400).json({ error: 'long' });
  const norm = normalise(text);
  const result = await tx(async (db) => {
    const same = await db.query('SELECT id FROM ideas WHERE norm = $1', [norm]);
    if (same.rows[0]) {
      // Already up there: sending it again counts as a puff.
      const p = await puff(db, who, same.rows[0].id);
      return { ...p, id: same.rows[0].id, duplicate: true };
    }
    const made = await db.query('INSERT INTO ideas (text, norm) VALUES ($1, $2) RETURNING id', [text, norm]);
    return { id: made.rows[0].id, created: true, bumped: await makeRoom(db, made.rows[0].id) };
  });
  await reply(res, who, result);
});

app.post('/api/ideas/:id/puff', ours, async (req, res) => {
  const who = visitor(req, res);
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'bad id' });
  await reply(res, who, await tx((db) => puff(db, who, id)));
});

// "I am building this": a name against an idea, one per visitor per idea.
app.post('/api/ideas/:id/build', ours, async (req, res) => {
  const who = visitor(req, res);
  const id = Number(req.params.id);
  const name = clean(req.body?.name);
  const length = [...name].length;
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'bad id' });
  if (!length) return res.status(400).json({ error: 'empty' });
  if (length > RULES.maxName) return res.status(400).json({ error: 'long' });
  const result = await tx(async (db) => {
    const idea = await db.query('SELECT id FROM ideas WHERE id = $1', [id]);
    if (!idea.rows[0]) return { error: 'gone', status: 404 };
    await db.query(`
      INSERT INTO builders (idea_id, visitor, name) VALUES ($1, $2, $3)
      ON CONFLICT (idea_id, visitor) DO UPDATE SET name = EXCLUDED.name`, [id, who, name]);
    // Taking it on plants it: back in view, fresh.
    await db.query('UPDATE ideas SET in_sky = true, last_puff_at = now() WHERE id = $1', [id]);
    return { id, bumped: await makeRoom(db, id) };
  });
  await reply(res, who, result);
});

app.post('/api/ideas/:id/unbuild', ours, async (req, res) => {
  const who = visitor(req, res);
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'bad id' });
  const result = await tx(async (db) => {
    const gone = await db.query('DELETE FROM builders WHERE idea_id = $1 AND visitor = $2', [id, who]);
    const rest = await db.query('SELECT count(*)::int AS n FROM builders WHERE idea_id = $1', [id]);
    if (!gone.rowCount || rest.rows[0].n) return { id };
    // Nobody is building it any more: it goes back up as a fresh cloud, which may need room.
    await db.query('UPDATE ideas SET in_sky = true, last_puff_at = now() WHERE id = $1', [id]);
    return { id, bumped: await makeRoom(db, id) };
  });
  await reply(res, who, result);
});

app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large' || err instanceof SyntaxError) return res.status(400).json({ error: 'bad request' });
  console.error(err);
  res.status(500).json({ error: 'server' });
});

export async function start(port = process.env.PORT || 3000) {
  await migrate();
  await sweep();
  setInterval(sweep, 60000).unref();
  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      console.log(`manifest listening on ${port}`);
      resolve(server);
    });
  });
}

export { pool };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  start().catch((e) => { console.error(e); process.exit(1); });
}
