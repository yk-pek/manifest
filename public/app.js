(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const world = $('#world'), grove = $('#grove'), sky = $('#sky'), cloudBox = $('#clouds'), list = $('#list'), form = $('#add'), input = $('#idea');
  const hint = $('#hint'), chip = $('#left'), counter = $('#count'), cap = $('#cap'), toast = $('#toast');
  const empty = $('#empty'), tabnote = $('#tabnote');

  const COLORS = ['#ffffff', '#ffb3d1', '#fff3a6', '#c9b8ff', '#b8f5d0', '#ffd0a8'];
  const GREY = [195, 204, 216];
  const TREES = ['#6fd58f', '#a5e06c', '#4fc9a4', '#c7e86a'];
  const trees = new Map();
  const raining = new Set(); // ideas whose cloud is raining itself into a tree right now
  const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let S = { ideas: [], rules: { skyLimit: 50, puffsPerDay: 10, fadeStartHours: 72, fadeEndHours: 336, maxLength: 30 } };
  let left = null, skew = 0, tab = 'biggest', busy = false, building = new Set(), openId = null, claiming = false;
  const claimBtn = $('#claim'), claimBar = $('#claimbar');
  const dlg = $('#build'), bTitle = $('#b-title'), bNames = $('#b-names'), bForm = $('#b-form'), bName = $('#b-name'), bGo = $('#b-go'), bStop = $('#b-stop');
  const els = new Map();

  // ---------- helpers ----------
  const now = () => Date.now() + skew;
  const normalise = (t) => {
    const lower = t.toLowerCase();
    return lower.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '') || lower;
  };
  const clean = (t) => t.normalize('NFC').replace(/\s+/g, ' ').trim();
  const flagIcon = () => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', '16'); svg.setAttribute('height', '16'); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M3.5 15V1.5M3.5 2.5h9l-2.2 3 2.2 3h-9');
    p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2');
    p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(p); return svg;
  };
  const fresh = (i) => {
    if (i.builders && i.builders.length) return 1; // being built: does not fade
    const age = (now() - i.last) / 3600000, a = S.rules.fadeStartHours, b = S.rules.fadeEndHours;
    return age <= a ? 1 : Math.max(0, 1 - (age - a) / (b - a));
  };
  const colour = (i, f) => {
    const hex = COLORS[i.id % COLORS.length];
    const rgb = [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));
    return 'rgb(' + rgb.map((c, k) => Math.round(GREY[k] + (c - GREY[k]) * f)).join(',') + ')';
  };
  const rand = (seed) => { // small deterministic hash -> 0..1
    let x = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  };
  let toastTimer;
  const say = (msg) => {
    toast.textContent = msg; toast.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove('show'), 3600);
  };

  // ---------- talking to the server ----------
  async function api(path, body) {
    const r = await fetch(path, body === undefined ? { cache: 'no-store' } : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Manifest': '1' }, body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  }
  function take(data) {
    if (data.ideas) { S = { ideas: data.ideas, rules: data.rules }; skew = data.now - Date.now(); }
    if (data.me) { left = data.me.left; building = new Set(data.me.building || []); }
    render();
  }
  async function refresh() {
    try { const r = await api('/api/state'); if (r.ok) take(r.data); } catch (e) { /* offline: try again later */ }
  }

  // ---------- the sky ----------
  const ctx = document.createElement('canvas').getContext('2d');
  const textWidth = (text, f) => { ctx.font = '700 ' + f + 'px "Baloo 2", system-ui, sans-serif'; return ctx.measureText(text).width; };

  function layout(items, HILL) {
    const W = sky.clientWidth;
    const wide = W > 700;
    const max = Math.max(1, ...items.map((i) => i.puffs));
    const fMin = wide ? 14 : 12, fMax = wide ? 46 : 30;
    let boxes = items.map((i) => {
      const f = fresh(i);
      const base = fMin + (fMax - fMin) * Math.sqrt(i.puffs / max);
      return { i, f, font: Math.max(11, base * (0.62 + 0.38 * f)) };
    });
    const size = (b, s) => {
      b.fs = Math.max(11, b.font * s);
      b.w = Math.min(W - 8, textWidth(b.i.text, b.fs) + 2.2 * b.fs);
      b.h = 2.8 * b.fs; // body 2em + 0.8em of bumps on top
    };
    boxes.forEach((b) => size(b, 1));
    // Room: grow the sky first, then shrink the type if it still will not fit.
    const base = wide ? 620 : 560;
    const need = boxes.reduce((a, b) => a + b.w * b.h, 0) * 1.55;
    let H = Math.max(base, Math.min(need / W + HILL, base * (wide ? 1.5 : 2.6)));
    const room = W * (H - HILL);
    if (need > room) { const s = Math.sqrt(room / need); boxes.forEach((b) => size(b, s)); }

    boxes.sort((a, b) => b.w * b.h - a.w * a.h);
    const placed = [];
    const overlap = (x, y, b) => {
      let total = 0;
      for (const p of placed) {
        const ox = Math.min(x + b.w, p.x + p.w) - Math.max(x, p.x) - 0.1 * Math.min(b.w, p.w);
        const oy = Math.min(y + b.h, p.y + p.h) - Math.max(y, p.y) - 0.12 * Math.min(b.h, p.h);
        if (ox > 0 && oy > 0) total += ox * oy;
      }
      return total;
    };
    for (const b of boxes) {
      const maxX = Math.max(0, W - b.w - 4), maxY = Math.max(0, H - HILL - b.h - 6);
      const hx = rand(b.i.id * 7 + 1) * maxX, hy = rand(b.i.id * 13 + 5) * maxY;
      let best = null;
      for (let t = 0; t < 420; t++) {
        const r = 9 * Math.sqrt(t) * (wide ? 1.6 : 1), a = t * 2.39996;
        const x = Math.min(maxX, Math.max(4, hx + r * Math.cos(a)));
        const y = Math.min(maxY, Math.max(4, hy + r * Math.sin(a) * 0.75));
        const o = overlap(x, y, b);
        if (!best || o < best.o) best = { x, y, o };
        if (o === 0) break;
      }
      b.x = best.x; b.y = best.y; placed.push(b);
    }
    return { H, boxes };
  }

  function renderSky() {
    const items = S.ideas.filter((i) => i.sky && fresh(i) > 0 && !i.builders.length);
    const planted = S.ideas.filter((i) => i.builders.length).sort((a, b) => a.id - b.id);
    empty.hidden = items.length + planted.length > 0;
    cap.textContent = items.length + ' / ' + S.rules.skyLimit + ' clouds' + (planted.length ? ' · ' + planted.length + (planted.length === 1 ? ' tree' : ' trees') : '');
    renderGrove(planted);
    const { H, boxes } = layout(items, planted.length ? 74 : 10); // keep the horizon clear for treetops
    sky.style.height = Math.round(H) + 'px';
    const seen = new Set();
    boxes.forEach((b, order) => {
      seen.add(b.i.id);
      let el = els.get(b.i.id);
      if (!el) {
        el = document.createElement('button');
        el.type = 'button'; el.className = 'cloud in';
        const label = document.createElement('span'); label.className = 'label'; label.textContent = b.i.text;
        el.appendChild(label);
        el.style.animationDelay = (-rand(b.i.id) * 7).toFixed(2) + 's';
        el.style.animationDuration = (6 + rand(b.i.id * 3) * 4).toFixed(2) + 's';
        el.addEventListener('click', (e) => puff(b.i.id, e));
        cloudBox.appendChild(el); els.set(b.i.id, el);
        requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('in')));
      }
      el.style.left = b.x.toFixed(1) + 'px';
      el.style.top = (b.y + 0.8 * b.fs).toFixed(1) + 'px';
      el.style.fontSize = b.fs.toFixed(1) + 'px';
      el.style.background = colour(b.i, b.f);
      el.style.zIndex = String(order + 1); // small clouds sit in front so they stay clickable
      el.setAttribute('aria-label', b.i.text + ', ' + b.i.puffs + (b.i.puffs === 1 ? ' puff' : ' puffs') + (b.f < 1 ? ', fading' : ''));
    });
    for (const [id, el] of els) {
      if (seen.has(id)) continue;
      els.delete(id);
      if (trees.has(id) && !calm) { rainDown(id, el, H); continue; }
      el.classList.add('gone'); setTimeout(() => el.remove(), 900);
    }
  }

  // A claimed cloud drifts over its spot on the ground, turns grey, rains, and the tree grows where the rain lands.
  function rainDown(id, el, H) {
    const tree = trees.get(id);
    raining.add(id);
    const spot = tree.getBoundingClientRect(), box = sky.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight;
    const left = Math.min(Math.max(4, spot.left + spot.width / 2 - box.left - w / 2), Math.max(4, sky.clientWidth - w - 4));
    const top = Math.max(10, H - h - 120);
    el.classList.add('storm');
    el.style.zIndex = '150';
    el.style.left = left + 'px'; el.style.top = top + 'px';
    el.style.background = '#93a4c0';
    setTimeout(() => {
      const rain = document.createElement('div');
      rain.className = 'rain';
      const fall = Math.max(60, tree.getBoundingClientRect().bottom - sky.getBoundingClientRect().top - top - h - 6);
      rain.style.left = left + 'px'; rain.style.top = (top + h - 4) + 'px';
      rain.style.width = w + 'px'; rain.style.height = fall + 'px';
      rain.style.setProperty('--fall', (fall + 20) + 'px');
      const n = Math.max(16, Math.round(w / 7));
      for (let k = 0; k < n; k++) {
        const d = document.createElement('span'); d.className = 'drop';
        d.style.left = (4 + Math.random() * 92).toFixed(1) + '%';
        d.style.animationDuration = (0.45 + Math.random() * 0.3).toFixed(2) + 's';
        d.style.animationDelay = (-Math.random() * 0.7).toFixed(2) + 's';
        rain.appendChild(d);
      }
      world.appendChild(rain);
      setTimeout(() => { el.classList.add('gone'); }, 1300);
      setTimeout(() => { rain.remove(); el.remove(); raining.delete(id); }, 2000);
    }, 1000);
  }

  // Ideas someone is building stand on the ground as trees. Puffs make them taller.
  function renderGrove(planted) {
    const wide = sky.clientWidth > 700;
    const max = Math.max(1, ...S.ideas.map((i) => i.puffs));
    const seen = new Set();
    planted.forEach((i) => {
      seen.add(i.id);
      let el = trees.get(i.id);
      if (!el) {
        el = document.createElement('button');
        el.type = 'button'; el.className = 'tree';
        const canopy = document.createElement('span'); canopy.className = 'canopy'; canopy.textContent = i.text;
        canopy.style.background = TREES[i.id % TREES.length];
        const trunk = document.createElement('span'); trunk.className = 'trunk';
        const sign = document.createElement('span'); sign.className = 'sign';
        el.append(canopy, trunk, sign);
        el.addEventListener('click', (e) => puff(i.id, e));
        if (els.has(i.id) && !calm) el.style.animationDelay = '1.9s'; // its cloud rains first
        trees.set(i.id, el);
      }
      el.style.fontSize = ((wide ? 14 : 12) + (wide ? 14 : 7) * Math.sqrt(i.puffs / max)).toFixed(1) + 'px';
      el.lastChild.textContent = i.builders.join(', ');
      el.setAttribute('aria-label', i.text + ', ' + i.puffs + (i.puffs === 1 ? ' puff' : ' puffs') + ', being built by ' + i.builders.join(', '));
    });
    for (const [id, el] of trees) {
      if (seen.has(id)) continue;
      trees.delete(id); el.classList.add('gone'); setTimeout(() => el.remove(), 650);
    }
    // keep the grove in planting order without disturbing trees already standing
    let prev = null;
    planted.forEach((i) => {
      const el = trees.get(i.id);
      const want = prev ? prev.nextSibling : grove.firstChild;
      if (el !== want) grove.insertBefore(el, want);
      prev = el;
    });
  }

  function skyTime() {
    const h = new Date().getHours();
    world.className = (h >= 5 && h < 8 ? 'dawn' : h >= 8 && h < 17 ? 'day' : h >= 17 && h < 20 ? 'dusk' : 'night') + (claiming ? ' claiming' : '');
  }

  // ---------- the ranking ----------
  const NOTES = {
    biggest: 'Clouds and trees, most puffed first.',
    rising: 'Most puffed in the last 24 hours.',
    new: 'Newest ideas first.',
    built: 'Ideas someone has put their name to. Use the flag on any idea to add yours.',
    all: 'Everything ever sent up, including ideas that have drifted off. Click one to bring it back.',
  };
  function renderList() {
    let rows = S.ideas.map((i) => ({ i, f: fresh(i), up: i.builders.length > 0 || (i.sky && fresh(i) > 0) }));
    if (tab === 'biggest') rows = rows.filter((r) => r.up).sort((a, b) => b.i.puffs - a.i.puffs || a.i.id - b.i.id);
    if (tab === 'rising') rows = rows.filter((r) => r.i.recent > 0).sort((a, b) => b.i.recent - a.i.recent || b.i.puffs - a.i.puffs);
    if (tab === 'new') rows = rows.filter((r) => r.up).sort((a, b) => b.i.created - a.i.created);
    if (tab === 'built') rows = rows.filter((r) => r.i.builders.length).sort((a, b) => b.i.builders.length - a.i.builders.length || b.i.puffs - a.i.puffs);
    if (tab === 'all') rows = rows.sort((a, b) => b.i.puffs - a.i.puffs || a.i.id - b.i.id);
    rows = rows.slice(0, 100);
    const value = (r) => (tab === 'rising' ? r.i.recent : r.i.puffs);
    const max = Math.max(1, ...rows.map(value));
    tabnote.textContent = NOTES[tab];
    list.replaceChildren(...rows.map((r, n) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'row' + (r.up ? '' : ' off');
      const num = document.createElement('span'); num.className = 'n'; num.textContent = n + 1;
      const t = document.createElement('span'); t.className = 't'; t.textContent = r.i.text;
      const notes = [];
      if (r.i.builders.length) notes.push('A tree. Building: ' + r.i.builders.join(', '));
      if (!r.up) notes.push('drifted off'); else if (r.f < 1) notes.push('fading');
      if (notes.length) { const s = document.createElement('small'); s.textContent = notes.join(' · '); t.appendChild(s); }
      const bar = document.createElement('span'); bar.className = 'bar'; bar.setAttribute('aria-hidden', 'true');
      const fill = document.createElement('i');
      fill.style.width = Math.round(value(r) / max * 100) + '%';
      fill.style.background = r.i.id % COLORS.length === 0 ? '#8fd6ff' : colour(r.i, r.up ? r.f : 0);
      bar.appendChild(fill);
      const p = document.createElement('span'); p.className = 'p';
      p.textContent = (tab === 'rising' ? '+' : '') + value(r);
      b.append(num, t, bar, p);
      b.addEventListener('click', (e) => puff(r.i.id, e));
      const fb = document.createElement('button');
      fb.type = 'button';
      fb.className = 'flagbtn' + (building.has(r.i.id) ? ' me' : r.i.builders.length ? ' on' : '');
      fb.setAttribute('aria-label', (building.has(r.i.id) ? 'You are building ' : 'Claim and build ') + r.i.text + '. ' + (r.i.builders.length || 'Nobody') + ' building so far');
      const nb = r.i.builders.length;
      fb.append(flagIcon(), building.has(r.i.id) ? 'You are in' : nb ? nb + ' building' : 'Build it');
      fb.addEventListener('click', () => openBuild(r.i.id));
      li.className = 'rw';
      li.append(b, fb);
      return li;
    }));
    if (!rows.length) {
      const li = document.createElement('li'); li.className = 'none';
      li.textContent = tab === 'rising' ? 'Nothing puffed in the last 24 hours.' : tab === 'built' ? 'Nobody has put their name to anything yet. Use the flag next to an idea.' : 'Nothing here yet.';
      list.appendChild(li);
    }
  }

  function renderChip() {
    if (left === null) return;
    chip.classList.toggle('out', left === 0);
    if (left > 0) { chip.textContent = left + (left === 1 ? ' puff' : ' puffs') + ' left today'; return; }
    const d = new Date(now()); const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    const mins = Math.max(1, Math.round((next - now()) / 60000));
    chip.textContent = 'Out of puffs. More in ' + (mins >= 60 ? Math.round(mins / 60) + 'h' : mins + 'm');
  }

  // ---------- "I am building this" ----------
  const store = { get() { try { return localStorage.getItem('manifest-name') || ''; } catch (e) { return ''; } },
    set(v) { try { localStorage.setItem('manifest-name', v); } catch (e) { /* private mode */ } } };
  function renderBuild() {
    if (openId === null) return;
    const i = S.ideas.find((x) => x.id === openId);
    if (!i) { dlg.close(); return; }
    const isMine = building.has(i.id);
    bTitle.textContent = i.text;
    bNames.replaceChildren(...(i.builders.length ? i.builders : [null]).map((n) => {
      const li = document.createElement('li');
      if (n === null) { li.className = 'nobody'; li.textContent = 'Nobody yet. Be the first.'; } else li.textContent = n;
      return li;
    }));
    bGo.textContent = isMine ? 'Change my name' : 'I am building this';
    bStop.hidden = !isMine;
  }
  function openBuild(id) {
    openId = id; bName.value = store.get(); renderBuild();
    if (!dlg.open) dlg.showModal();
  }
  dlg.addEventListener('close', () => { openId = null; });

  // Claiming: press Claim, then click a cloud, and it becomes a tree.
  function setClaiming(on) {
    claiming = on;
    claimBar.hidden = !on;
    claimBtn.textContent = on ? 'Cancel' : 'Claim an idea';
    skyTime();
    if (on) world.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  claimBtn.addEventListener('click', () => {
    if (!claiming && !S.ideas.some((i) => i.builders.length || (i.sky && fresh(i) > 0))) { say('Send an idea up first, then claim it.'); input.focus(); return; }
    setClaiming(!claiming);
  });
  $('#claim-cancel').addEventListener('click', () => setClaiming(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && claiming) setClaiming(false); });
  async function plant(id, name) {
    if (busy) return;
    busy = true;
    try {
      const r = await api('/api/ideas/' + id + '/build', { name });
      if (r.ok) {
        store.set(name); take(r.data); wiggle(id, 'pop'); say('Planted as ' + name + '. Good luck.'); bumpedNote(r.data);
        const t = trees.get(id); // bring the spot where it lands into view
        if (t) t.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
      }
      else say(r.data.error === 'long' ? 'Keep your name to 20 characters.' : 'That did not work. Try again.');
    } catch (err) { say('Could not reach the sky. Try again.'); }
    busy = false;
  }
  function claim(id) {
    setClaiming(false);
    const name = store.get();
    if (name && !building.has(id)) plant(id, name); // we know who you are: straight to a tree
    else openBuild(id); // first time (or already yours): ask for or show the name
  }
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  $('#b-close').addEventListener('click', () => dlg.close());
  bForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = clean(bName.value);
    if (!name) { bName.focus(); return; }
    if (busy || openId === null) return;
    const id = openId;
    dlg.close();
    await plant(id, name);
  });
  bStop.addEventListener('click', async () => {
    if (busy || openId === null) return;
    busy = true;
    try {
      const r = await api('/api/ideas/' + openId + '/unbuild', {});
      if (r.ok) { dlg.close(); take(r.data); say('Your name is off it.'); } else say('That did not work. Try again.');
    } catch (err) { say('Could not reach the sky. Try again.'); }
    busy = false;
  });

  function render() { skyTime(); renderSky(); renderList(); renderChip(); renderBuild(); }

  // ---------- actions ----------
  function plusOne(e) {
    const box = world.getBoundingClientRect();
    if (!e || !e.clientX || e.clientY < box.top || e.clientY > box.bottom) return;
    const s = document.createElement('span');
    s.className = 'plus'; s.textContent = '+1';
    s.style.left = (e.clientX - box.left - 10) + 'px'; s.style.top = (e.clientY - box.top - 30) + 'px';
    world.appendChild(s); setTimeout(() => s.remove(), 850);
  }
  function wiggle(id, cls) {
    if (raining.has(id)) return; // let the rain finish
    const el = els.get(id) || trees.get(id); if (!el) return;
    el.classList.remove('pop', 'no'); void el.offsetWidth; el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), 500);
  }
  function bumpedNote(data) {
    if (data.bumped && data.bumped.length) say('"' + data.bumped[0] + '" drifted off to make room.');
  }

  async function puff(id, e) {
    if (claiming) { claim(id); return; }
    if (busy) return;
    if (left === 0) { wiggle(id, 'no'); say('You are out of puffs for today.'); return; }
    busy = true;
    try {
      const r = await api('/api/ideas/' + id + '/puff', {});
      if (r.ok) { plusOne(e); take(r.data); wiggle(id, 'pop'); bumpedNote(r.data); }
      else if (r.status === 429) { take(r.data); wiggle(id, 'no'); say('You are out of puffs for today.'); }
      else { say('That did not work. Try again.'); refresh(); }
    } catch (err) { say('Could not reach the sky. Try again.'); }
    busy = false;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = clean(input.value);
    if (!text || busy) return;
    busy = true;
    try {
      const r = await api('/api/ideas', { text });
      if (r.ok || r.status === 429) {
        take(r.data); input.value = ''; typing();
        if (r.data.created) say('Up it goes.');
        else if (r.status === 429) say('That one is already up there, and you are out of puffs.');
        else say('Already up there, so you puffed it.');
        if (r.data.id) wiggle(r.data.id, 'pop');
        bumpedNote(r.data);
      } else say(r.data.error === 'long' ? 'Keep it to 30 characters.' : 'That did not work. Try again.');
    } catch (err) { say('Could not reach the sky. Try again.'); }
    busy = false;
  });

  function typing() {
    const text = clean(input.value);
    counter.textContent = [...input.value].length + '/' + S.rules.maxLength;
    const key = text && normalise(text);
    const twin = key && S.ideas.find((i) => normalise(i.text) === key);
    hint.textContent = twin ? '"' + twin.text + '" is already ' + (twin.sky ? 'up there' : 'on the list') + '. Sending it will puff it.' : '';
  }
  input.addEventListener('input', typing);

  document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
    tab = b.dataset.tab;
    document.querySelectorAll('[data-tab]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    renderList();
  }));

  // ---------- live ----------
  function live() {
    if (!window.EventSource) return;
    const es = new EventSource('/events');
    es.onmessage = (m) => { try { take(JSON.parse(m.data)); } catch (e) { /* ignore a bad frame */ } };
  }
  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderSky, 150); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(refresh, 30000); // also covers proxies that hold back live updates
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(renderSky);

  refresh().then(live);
})();
