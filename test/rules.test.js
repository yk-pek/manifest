// Run with a throwaway database: DATABASE_URL=postgres://... npm test
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SKY_LIMIT = '5';
process.env.PUFFS_PER_DAY = '3';
const { start, pool, clean, normalise } = await import('../server.js');

await pool.query('DROP TABLE IF EXISTS builders, puff_events, budget, ideas');
const server = await start(0);
const base = `http://127.0.0.1:${server.address().port}`;

function person() {
  let cookie = '';
  return async (path, body) => {
    const r = await fetch(base + path, body === undefined ? { headers: { cookie } } : {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'X-Manifest': '1' }, body: JSON.stringify(body),
    });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: r.status, data: await r.json() };
  };
}
const inSky = (d) => d.ideas.filter((i) => i.sky).map((i) => i.text);
const find = (d, text) => d.ideas.find((i) => i.text === text);

test('text rules', () => {
  assert.equal(clean('  hello \n  world​ '), 'hello world');
  assert.equal(normalise('ZK email'), normalise('zk-email!'));
  assert.equal(normalise('!!!'), '!!!');
});

test('add, length limit, duplicates puff', async () => {
  const a = person(), b = person();
  let r = await a('/api/ideas', { text: '  Poker   night ' });
  assert.equal(r.status, 200); assert.equal(r.data.created, true);
  assert.equal(find(r.data, 'Poker night').puffs, 0);
  assert.equal(r.data.me.left, 3, 'adding is free');
  assert.equal((await a('/api/ideas', { text: 'x'.repeat(31) })).status, 400);
  assert.equal((await a('/api/ideas', { text: '   ' })).status, 400);
  assert.equal((await a('/api/ideas', { text: '😀'.repeat(30) })).status, 200, '30 emoji are 30 characters');
  r = await b('/api/ideas', { text: 'poker-night!' });
  assert.equal(r.data.duplicate, true);
  assert.equal(find(r.data, 'Poker night').puffs, 1);
  assert.equal(r.data.me.left, 2);
});

test('writes need our header', async () => {
  const r = await fetch(base + '/api/ideas', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"sneaky"}' });
  assert.equal(r.status, 403);
});

test('daily budget is kept by the server', async () => {
  const a = person();
  const id = find((await a('/api/state')).data, 'Poker night').id;
  for (let n = 0; n < 3; n++) assert.equal((await a(`/api/ideas/${id}/puff`, {})).status, 200);
  const r = await a(`/api/ideas/${id}/puff`, {});
  assert.equal(r.status, 429); assert.equal(r.data.me.left, 0);
  assert.equal(find(r.data, 'Poker night').puffs, 4);
  assert.equal((await person()(`/api/ideas/${id}/puff`, {})).status, 200, 'someone else still can');
});

test('a full sky bumps the earliest unpuffed cloud, then the one left alone longest', async () => {
  await pool.query('TRUNCATE ideas RESTART IDENTITY CASCADE');
  const a = person(), b = person(), c = person();
  for (const t of ['one', 'two', 'three', 'four', 'five']) await a('/api/ideas', { text: t });
  let s = (await a('/api/state')).data;
  await a(`/api/ideas/${find(s, 'one').id}/puff`, {});
  let r = await a('/api/ideas', { text: 'six' });
  assert.deepEqual(r.data.bumped, ['two'], 'one was puffed, so two is the earliest unpuffed');
  assert.equal(inSky(r.data).length, 5);
  assert.equal(find(r.data, 'two').sky, false);
  // puff everything left, oldest activity on "three"
  s = r.data;
  await pool.query(`UPDATE ideas SET puffs = 1, last_puff_at = now() - interval '1 hour' WHERE in_sky`);
  await pool.query(`UPDATE ideas SET last_puff_at = now() - interval '5 hours' WHERE text = 'three'`);
  r = await b('/api/ideas', { text: 'seven' });
  assert.deepEqual(r.data.bumped, ['three']);
  // a click on a drifted idea brings it back, and something else makes room
  r = await c(`/api/ideas/${find(s, 'two').id}/puff`, {});
  assert.equal(find(r.data, 'two').sky, true);
  assert.equal(inSky(r.data).length, 5);
  assert.deepEqual(r.data.bumped, ['seven'], 'seven is the only unpuffed cloud');
});

test('untouched clouds drift off after the fade, and one puff restores them', async () => {
  await pool.query('TRUNCATE ideas RESTART IDENTITY CASCADE');
  const a = person();
  let r = await a('/api/ideas', { text: 'old idea' });
  const id = r.data.id;
  await pool.query(`UPDATE ideas SET last_puff_at = now() - interval '200 hours' WHERE id = $1`, [id]);
  r = await a('/api/state');
  const i = find(r.data, 'old idea');
  assert.equal(i.sky, true);
  assert.ok(r.data.now - i.last > 199 * 3600000, 'client can see it is fading');
  r = await a(`/api/ideas/${id}/puff`, {});
  assert.ok(r.data.now - find(r.data, 'old idea').last < 5000, 'fresh again');
});

test('I am building this', async () => {
  await pool.query('TRUNCATE ideas RESTART IDENTITY CASCADE');
  const a = person(), b = person();
  for (const t of ['one', 'two', 'three', 'four', 'five']) await a('/api/ideas', { text: t });
  let s = (await a('/api/state')).data;
  const one = find(s, 'one').id;
  assert.equal((await a(`/api/ideas/${one}/build`, { name: '' })).status, 400);
  assert.equal((await a(`/api/ideas/${one}/build`, { name: 'x'.repeat(21) })).status, 400);
  let r = await a(`/api/ideas/${one}/build`, { name: ' Ada ' });
  assert.deepEqual(find(r.data, 'one').builders, ['Ada']);
  assert.deepEqual(r.data.me.building, [one]);
  assert.equal(r.data.me.left, 3, 'free');
  r = await a(`/api/ideas/${one}/build`, { name: 'Ada L' });
  assert.deepEqual(find(r.data, 'one').builders, ['Ada L'], 'same person, new name, still one entry');
  r = await b(`/api/ideas/${one}/build`, { name: 'Bo' });
  assert.deepEqual(find(r.data, 'one').builders, ['Ada L', 'Bo']);
  assert.deepEqual((await b('/api/state')).data.me.building, [one]);
  // "one" is a tree now and takes no room in the sky: four clouds, so "six" fits
  r = await a('/api/ideas', { text: 'six' });
  assert.deepEqual(r.data.bumped, []);
  r = await a('/api/ideas', { text: 'seven' });
  assert.deepEqual(r.data.bumped, ['two'], 'the tree is never the one bumped');
  // and it does not drift off with age
  await pool.query(`UPDATE ideas SET last_puff_at = now() - interval '900 hours' WHERE id = $1`, [one]);
  await pool.query(`UPDATE ideas SET in_sky = false WHERE in_sky AND last_puff_at < now() - interval '336 hours'
    AND NOT EXISTS (SELECT 1 FROM builders b WHERE b.idea_id = ideas.id)`);
  assert.equal(find((await a('/api/state')).data, 'one').sky, true);
  // stopping
  r = await a(`/api/ideas/${one}/unbuild`, {});
  assert.deepEqual(find(r.data, 'one').builders, ['Bo']);
  assert.deepEqual(r.data.me.building, []);
  assert.deepEqual(r.data.bumped ?? [], [], 'still a tree while Bo is on it');
  // taking on a drifted idea plants it without bumping anything
  const two = find(r.data, 'two').id;
  r = await b(`/api/ideas/${two}/build`, { name: 'Bo' });
  assert.equal(find(r.data, 'two').sky, true);
  assert.deepEqual(r.data.bumped, []);
  // the last builder leaving sends it back up as a cloud, and the full sky makes room
  r = await b(`/api/ideas/${one}/unbuild`, {});
  assert.deepEqual(find(r.data, 'one').builders, []);
  assert.deepEqual(r.data.bumped, ['three']);
  const clouds = r.data.ideas.filter((i) => i.sky && !i.builders.length);
  assert.equal(clouds.length, 5);
  assert.ok(clouds.some((i) => i.text === 'one'));
});

test.after(async () => { server.close(); server.closeAllConnections(); await pool.end(); });
