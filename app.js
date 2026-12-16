'use strict';
/* ---------- helpers & storage ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const load = (k, d) => { try { return JSON.parse(localStorage.getItem('fr_' + k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem('fr_' + k, JSON.stringify(v));
const mins = s => Math.max(1, Math.round(s / 60));
const dur = s => { const m = mins(s); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const km = m => `${(m / 1000).toFixed(m < 9950 ? 1 : 0)} km`;
const clock = d => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
let toastT;
function toast(t) { const e = $('#toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => e.classList.remove('on'), 4500); }
function dist(a, b) {
  const r = Math.PI / 180, x = (b.lng - a.lng) * r * Math.cos((a.lat + b.lat) / 2 * r), y = (b.lat - a.lat) * r;
  return Math.hypot(x, y) * 6371000;
}
/* Accepts "24.6, 46.8" or a full Google Maps link. Short maps.app.goo.gl links hold no coordinates. */
function parseLoc(t) {
  let s = String(t); try { s = decodeURIComponent(s); } catch { /* keep the raw text */ }
  const m = s.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || s.match(/(-?\d{1,2}\.\d+)\s*[, ]\s*(-?\d{1,3}\.\d+)/);
  if (!m) return null;
  const lat = +m[1], lng = +m[2];
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

const S = {
  home: load('home', null), key: load('key', ''), atms: load('atms', []), custom: load('custom', []),
  recent: load('recent', []), theme: load('theme', 'auto'),
  start: null,        // manual start point, used when GPS is not available
  trip: null          // { to, from, routes, sel }
};
const sites = () => { const m = new Map(S.atms.map(a => [a.id, a])); S.custom.forEach(a => m.set(a.id, a)); return m; };

/* ---------- position ---------- */
function gps() {
  return new Promise((ok, no) => {
    if (!navigator.geolocation || !window.isSecureContext) return no(new Error('Your phone only shares location when the app is opened from a secure (https) address.'));
    navigator.geolocation.getCurrentPosition(
      p => ok({ lat: p.coords.latitude, lng: p.coords.longitude, label: 'My location' }),
      e => no(new Error(e.code === 1 ? 'Location is blocked. Allow it for this app in your browser settings.' : 'Could not get your location. Check that GPS is on.')),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  });
}
const origin = () => S.start ? Promise.resolve(S.start) : gps();

/* ---------- routing ---------- */
async function getJSON(url) {
  let r;
  try { r = await fetch(url, { signal: AbortSignal.timeout(15000) }); }
  catch { throw new Error('No answer from the route service. Check your internet connection.'); }
  if (r.status === 401 || r.status === 403) throw new Error('TomTom did not accept the API key. Check it in Settings.');
  if (r.status === 429) throw new Error('Too many route requests. Wait a minute and try again.');
  if (!r.ok) throw new Error('No driving route found between these two points.');
  return r.json();
}
/* A guess at weekday rush hour in Riyadh. Used only without a TomTom key, and always labelled "Estimate". */
function rushGuess(d) {
  const h = d.getHours() + d.getMinutes() / 60, weekend = d.getDay() === 5 || d.getDay() === 6;
  const pts = weekend ? [[0, 1.1], [9, 1], [16, 1.15], [19, 1.35], [22, 1.25], [24, 1.1]]
    : [[0, 1], [5.5, 1], [7.5, 1.6], [10, 1.2], [13, 1.35], [15, 1.4], [17, 1.75], [19, 1.45], [21, 1.25], [24, 1]];
  for (let i = 1; i < pts.length; i++) if (h <= pts[i][0]) {
    const [a, u] = pts[i - 1], [b, v] = pts[i]; return u + (v - u) * (h - a) / (b - a);
  }
  return 1;
}
function tomtomName(r) {
  const ins = r.guidance?.instructions || [], len = {};
  ins.forEach((s, i) => {
    const n = s.street || s.roadNumbers?.[0]; if (!n) return;
    const end = ins[i + 1]?.routeOffsetInMeters ?? r.summary.lengthInMeters;
    len[n] = (len[n] || 0) + end - s.routeOffsetInMeters;
  });
  return Object.entries(len).sort((a, b) => b[1] - a[1]).filter((e, i) => !i || e[1] > r.summary.lengthInMeters * .15).slice(0, 2).map(e => e[0]).join(', ');
}
async function tomtom(from, to, { at, alts = 0 } = {}) {
  const q = new URLSearchParams({ key: S.key, traffic: 'true', travelMode: 'car', routeType: 'fastest', computeTravelTimeFor: 'all', maxAlternatives: alts });
  if (at) q.set('departAt', at.toISOString().slice(0, 19) + 'Z');
  if (alts) { q.set('instructionsType', 'text'); q.set('language', 'en-GB'); } else q.set('routeRepresentation', 'summaryOnly');
  const d = await getJSON(`https://api.tomtom.com/routing/1/calculateRoute/${from.lat},${from.lng}:${to.lat},${to.lng}/json?${q}`);
  return d.routes.map(r => ({
    secs: r.summary.travelTimeInSeconds, free: r.summary.noTrafficTravelTimeInSeconds || r.summary.travelTimeInSeconds,
    meters: r.summary.lengthInMeters, name: alts ? tomtomName(r) : '',
    pts: alts ? r.legs.flatMap(l => l.points.map(p => [p.latitude, p.longitude])) : []
  }));
}
async function osm(from, to) {
  const d = await getJSON(`https://routing.openstreetmap.de/routed-car/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?alternatives=3&overview=full&geometries=geojson&steps=true`);
  if (d.code !== 'Ok') throw new Error('No driving route found between these two points.');
  const f = rushGuess(new Date());
  return d.routes.map(r => ({
    secs: r.duration * f, free: r.duration, meters: r.distance, name: r.legs[0].summary.replace(/طريق /g, '').split(', ').filter((n, i, a) => a.indexOf(n) === i).join(', '),
    pts: r.geometry.coordinates.map(c => [c[1], c[0]])
  }));
}
const getRoutes = async (a, b) => (S.key ? await tomtom(a, b, { alts: 3 }) : await osm(a, b)).sort((x, y) => x.secs - y.secs);
function level(r) {
  const x = r.secs / r.free;
  return x < 1.2 ? ['good', 'Light traffic'] : x < 1.5 ? ['warn', 'Moderate traffic'] : ['bad', 'Heavy traffic'];
}

/* ---------- home dashboard ---------- */
let homeRun = 0, homeAt = 0;
function renderMode() {
  const m = $('#mode'); m.className = 'mode ' + (S.key ? 'live' : 'est'); m.textContent = S.key ? 'Live traffic' : 'Estimate, not live';
}
function renderSetup() {
  const todo = [];
  if (!S.atms.length) todo.push('<label class="btn" for="atmFile">Import ATM list</label>');
  if (!S.home) todo.push('<button type="button" data-set="home">Set my home</button>');
  $('#setup').hidden = !todo.length;
  $('#setup').innerHTML = todo.length ? `<h2>Finish setting up</h2><div class="btns">${todo.join('')}</div>` : '';
  $('#goHome').disabled = !S.home;
}
function renderRecent() {
  const all = sites();
  $('#recent').innerHTML = S.recent.filter(i => all.has(i)).map(i => `<button type="button" data-site="${esc(i)}">${esc(i)}</button>`).join('');
}
async function refreshHome() {
  const run = ++homeRun, box = $('#homeInfo');
  $('#leaveCard').hidden = true;
  if (!S.home) { box.innerHTML = '<p class="muted">Set your home to see how long the drive will take.</p>'; return; }
  box.innerHTML = '<p class="muted">Checking the roads…</p>';
  try {
    const from = await origin(); if (run !== homeRun) return;
    if (dist(from, S.home) < 400) { box.innerHTML = '<p class="lead">You are home.</p>'; homeAt = Date.now(); return; }
    const best = (await getRoutes(from, S.home))[0]; if (run !== homeRun) return;
    homeAt = Date.now();
    const [c, t] = level(best);
    box.innerHTML = `<div class="hero"><strong>${dur(best.secs)}</strong><span class="lvl ${c}">${t}${S.key ? '' : ' (estimate)'}</span></div>
      <p class="muted">Arrive ${clock(new Date(Date.now() + best.secs * 1000))}, ${km(best.meters)}${best.name ? ' by <bdi>' + esc(best.name) + '</bdi>' : ''}</p>
      ${S.start ? `<p class="muted small">Starting from ${esc(S.start.label)}. <button type="button" class="link" data-act="clearStart">Use my location</button></p>` : ''}`;
    await leaveTimes(from, best, run);
  } catch (e) {
    if (run !== homeRun) return;
    box.innerHTML = `<p class="err">${esc(e.message)}</p><div class="btns"><button type="button" data-act="pickStart">Pick my start on the map</button></div>`;
  }
}
async function leaveTimes(from, now, run) {
  const t0 = Date.now(), slots = [{ at: new Date(t0), secs: now.secs }];
  const times = Array.from({ length: 8 }, (_, i) => new Date(t0 + (i + 1) * 15 * 60000));
  if (S.key) {
    // Two at a time keeps us under TomTom's per-second limit.
    for (let i = 0; i < times.length; i += 2) {
      const part = await Promise.all(times.slice(i, i + 2).map(at => tomtom(from, S.home, { at }).then(r => ({ at, secs: r[0].secs }), () => null)));
      if (run !== homeRun) return;
      slots.push(...part.filter(Boolean));
    }
  } else times.forEach(at => slots.push({ at, secs: now.free * rushGuess(at) }));
  if (slots.length < 3) return;
  const min = Math.min(...slots.map(s => mins(s.secs))), max = Math.max(...slots.map(s => mins(s.secs)));
  const bi = slots.findIndex(s => mins(s.secs) === min), gain = mins(slots[0].secs) - min, b = slots[bi];
  $('#leaveBest').textContent = gain < 3 ? 'Leave now. Waiting will not save much.' : `Leave at ${clock(b.at)} and save ${gain} min of driving.`;
  $('#bars').innerHTML = slots.map((s, i) => `<button type="button" class="${i === bi ? 'best' : ''}" aria-pressed="${i === bi}" aria-label="Leave ${clock(s.at)}, ${dur(s.secs)}">${mins(s.secs)}<i style="height:${Math.round(mins(s.secs) / max * 84)}px"></i><em>${i ? (i % 2 ? '&nbsp;' : clock(s.at)) : 'Now'}</em></button>`).join('');
  const pick = i => {
    const s = slots[i];
    [...$('#bars').children].forEach((el, j) => el.setAttribute('aria-pressed', i === j));
    $('#leavePick').textContent = `Leave ${clock(s.at)}, drive ${dur(s.secs)}, home at ${clock(new Date(+s.at + s.secs * 1000))}.${S.key ? '' : ' Based on usual rush hours, not live traffic.'}`;
  };
  [...$('#bars').children].forEach((el, i) => el.onclick = () => pick(i));
  pick(bi); $('#leaveCard').hidden = false;
}

/* ---------- ATM lookup ---------- */
const norm = s => String(s).toUpperCase().replace(/[^A-Z0-9؀-ۿ]/g, '');
function search(text) {
  const q = norm(text); if (!q) return [];
  // Some machine labels add an N after the number (1158N) that the list does not have.
  const q2 = /\dN$/.test(q) ? q.slice(0, -1) : q, out = [];
  for (const a of sites().values()) {
    const id = norm(a.id), num = id.replace(/^[A-Z]+/, '');
    const s = id === q ? 0 : num === q ? 1 : id === q2 || num === q2 ? 2 : id.endsWith(q) ? 3 : id.startsWith(q) || num.startsWith(q) ? 4 : id.includes(q) ? 5 : norm(a.name + a.area).includes(q) && q.length > 2 ? 6 : 9;
    if (s < 9) out.push([s, a]);
  }
  return out.sort((x, y) => x[0] - y[0] || x[1].id.localeCompare(y[1].id));
}
function renderMatches() {
  const t = $('#atm').value.trim(), box = $('#matches');
  $('#recent').hidden = !!t;
  if (!t) { box.innerHTML = ''; return; }
  const r = search(t);
  box.innerHTML = r.slice(0, 6).map(([, a]) => `<button type="button" data-site="${esc(a.id)}"><span><b>${esc(a.id)}</b><small><bdi>${esc(a.name || a.bank)}</bdi>${a.area ? ', ' + esc(a.area) : ''}</small></span></button>`).join('')
    + (r.length > 6 ? `<p class="muted small">${r.length - 6} more. Type more of the ID.</p>` : '')
    + (r.length ? '' : `<p class="muted">${S.atms.length ? 'No site matches “' + esc(t) + '”.' : 'Import your ATM list first, or add this site yourself.'}</p><button type="button" data-act="addSite">Add this site</button>`);
}
function openSite(id) {
  const a = sites().get(id); if (!a) return;
  S.recent = [id, ...S.recent.filter(x => x !== id)].slice(0, 8); save('recent', S.recent);
  $('#atm').value = ''; renderMatches(); renderRecent();
  routeTo({ lat: a.lat, lng: a.lng, label: a.id, sub: [a.name || a.bank, a.area].filter(Boolean).join(', ') });
}

/* ---------- map ---------- */
let map, flow, siteLayer, routeLayer, picking = null, tripRun = 0;
function initMap() {
  if (map) { map.invalidateSize(); return; }
  map = L.map('map', { preferCanvas: true }).setView([24.74, 46.78], 11);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, className: 'base-tiles', attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
  siteLayer = L.layerGroup().addTo(map); routeLayer = L.featureGroup().addTo(map);
  map.on('click', e => { if (picking) { const p = picking; endPick(); p({ lat: +e.latlng.lat.toFixed(6), lng: +e.latlng.lng.toFixed(6) }); } });
  setFlow(); drawSites();
}
function setFlow() {
  if (!map) return; flow?.remove(); flow = null;
  if (S.key) flow = L.tileLayer(`https://api.tomtom.com/traffic/map/4/tile/flow/${document.documentElement.dataset.theme === 'dark' ? 'relative0-dark' : 'relative0'}/{z}/{x}/{y}.png?key=${encodeURIComponent(S.key)}`, { maxZoom: 19, opacity: .8, attribution: '&copy; TomTom' }).addTo(map);
}
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
function drawSites() {
  if (!map) return; siteLayer.clearLayers(); if (S.trip) return;
  for (const a of sites().values()) L.circleMarker([a.lat, a.lng], { radius: 6, weight: 2, color: css('--card'), fillColor: css('--accent'), fillOpacity: 1 })
    .on('click', e => { if (picking) return; L.DomEvent.stop(e); openSite(a.id); }).addTo(siteLayer);
}
function startPick(text, cb) { show('map'); picking = cb; $('#pickBar span').textContent = text; $('#pickBar').hidden = false; $('#sheet').hidden = true; map.invalidateSize(); }
function endPick() { picking = null; $('#pickBar').hidden = true; $('#sheet').hidden = false; map.invalidateSize(); }

async function routeTo(to) {
  const run = ++tripRun; S.trip = { to, routes: null, sel: 0 };
  show('map'); drawSites(); routeLayer.clearLayers(); renderSheet('<p class="muted">Finding the fastest route…</p>');
  L.marker([to.lat, to.lng], { icon: pin() }).addTo(routeLayer); map.setView([to.lat, to.lng], 14, { animate: false });
  try {
    const from = await origin(); if (run !== tripRun) return;
    const routes = await getRoutes(from, to); if (run !== tripRun) return;
    Object.assign(S.trip, { from, routes }); drawTrip(true);
  } catch (e) {
    if (run === tripRun) renderSheet(`<p class="err">${esc(e.message)}</p><div class="btns"><button type="button" data-act="pickStart">Pick my start</button><button type="button" data-act="retry">Try again</button></div>${navButtons()}`);
  }
}
const pin = () => L.divIcon({ className: '', iconSize: [30, 38], iconAnchor: [15, 37], html: `<svg width="30" height="38" viewBox="0 0 30 38"><path d="M15 1C7 1 1 7 1 15c0 9 14 22 14 22s14-13 14-22C29 7 23 1 15 1z" fill="#c62222" stroke="#fff" stroke-width="2"/><circle cx="15" cy="15" r="5" fill="#fff"/></svg>` });
function drawTrip(fit) {
  const { from, to, routes, sel } = S.trip; routeLayer.clearLayers();
  routes.map((r, i) => i).sort((a, b) => (a === sel) - (b === sel)).forEach(i => {
    const on = i === sel;
    L.polyline(routes[i].pts, { color: css('--card'), weight: on ? 10 : 7 }).addTo(routeLayer);
    L.polyline(routes[i].pts, { color: css(on ? '--route' : '--alt'), weight: on ? 6 : 4 }).on('click', () => pickRoute(i)).addTo(routeLayer);
  });
  L.circleMarker([from.lat, from.lng], { radius: 8, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1 }).addTo(routeLayer);
  L.marker([to.lat, to.lng], { icon: pin() }).addTo(routeLayer);
  renderSheet(`<div class="routes">${routes.map((r, i) => {
    const [c, t] = level(r);
    return `<button type="button" data-route="${i}" aria-pressed="${i === sel}"><span>${i ? '+' + Math.max(0, mins(r.secs) - mins(routes[0].secs)) + ' min' : 'Fastest'}<small><bdi>${esc(r.name || 'Route ' + (i + 1))}</bdi>, ${km(r.meters)}</small><small class="lvl ${c}">${t}${S.key ? '' : ' (estimate)'}</small></span><b>${dur(r.secs)}</b></button>`;
  }).join('')}</div>${navButtons()}${S.start ? `<p class="muted small">Starting from ${esc(S.start.label)}. <button type="button" class="link" data-act="clearStart">Use my location</button></p>` : ''}`);
  if (fit) { map.invalidateSize(); map.fitBounds(routeLayer.getBounds(), { padding: [30, 30], animate: false }); }
}
function pickRoute(i) { S.trip.sel = i; drawTrip(false); }
/* For a slower route, pass Google the point where it differs most from the fastest one. */
function viaPoint() {
  const { routes, sel } = S.trip || {}; if (!routes || !sel) return null;
  const base = routes[0].pts, pts = routes[sel].pts, step = Math.ceil(pts.length / 80), bs = Math.ceil(base.length / 300);
  let best = null, far = 0;
  for (let i = 0; i < pts.length; i += step) {
    const p = { lat: pts[i][0], lng: pts[i][1] }; let d = Infinity;
    for (let j = 0; j < base.length; j += bs) d = Math.min(d, dist(p, { lat: base[j][0], lng: base[j][1] }));
    if (d > far) { far = d; best = p; }
  }
  return far > 300 ? best : null;
}
function navButtons() {
  const { to } = S.trip, v = viaPoint();
  const g = `https://www.google.com/maps/dir/?api=1&destination=${to.lat},${to.lng}&travelmode=driving&dir_action=navigate${v ? `&waypoints=${v.lat},${v.lng}` : ''}`;
  return `<div class="btns"><a class="btn primary" target="_blank" rel="noopener" href="${g}">Start in Google Maps</a>${v ? '' : `<a class="btn" target="_blank" rel="noopener" href="https://waze.com/ul?ll=${to.lat}%2C${to.lng}&navigate=yes">Waze</a>`}</div>${v ? '<p class="muted small">Google Maps will show one stop on the way, to keep you on this route.</p>' : ''}`;
}
function renderSheet(body) {
  const t = S.trip?.to;
  $('#sheet').innerHTML = t ? `<div class="row"><div><h2>${esc(t.label)}</h2>${t.sub ? `<small class="muted"><bdi>${esc(t.sub)}</bdi></small>` : ''}</div><button type="button" class="link" data-act="closeTrip">Close</button></div>${body}`
    : `<p class="muted">${sites().size ? 'Tap a site to get the fastest route.' : 'Import your ATM list in Settings to see your sites here.'}</p>`;
  map?.invalidateSize();
}
const goHome = () => S.home ? routeTo({ ...S.home, label: 'Home', sub: '' }) : show('settings');

/* ---------- settings ---------- */
function renderSettings() {
  $('#homeNow').textContent = S.home ? `Saved at ${S.home.lat.toFixed(5)}, ${S.home.lng.toFixed(5)}.` : 'Not set yet.';
  $('#atmNow').textContent = S.atms.length || S.custom.length ? `${S.atms.length} imported, ${S.custom.length} added by you.` : 'No sites yet.';
  $('#keyNow').textContent = S.key ? 'A key is saved. Save an empty box to remove it.' : 'Off. Times are estimates until you add a key.';
  document.querySelectorAll('#theme button').forEach(b => b.setAttribute('aria-pressed', b.dataset.t === S.theme));
}
function changed() { renderMode(); renderSetup(); renderRecent(); renderSettings(); drawSites(); if (!S.trip) renderSheet(''); }
function setHome(p) { S.home = { lat: p.lat, lng: p.lng }; save('home', S.home); homeAt = 0; changed(); show('home'); toast('Home saved.'); }
async function importFile(f) {
  try {
    const d = JSON.parse(await f.text()), ok = [];
    for (const a of d) { const lat = +a.lat, lng = +a.lng; if (a.id && lat && lng && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) ok.push({ id: String(a.id).toUpperCase(), bank: String(a.bank || ''), name: String(a.name || ''), area: String(a.area || ''), lat, lng }); }
    if (!ok.length) throw 0;
    save('atms', ok); S.atms = ok; changed(); toast(`${ok.length} sites imported.`);
  } catch { toast('That file is not an ATM list. Choose atm_locations.json.'); }
}
function siteDialog(id = '') { const f = $('#siteForm'); f.reset(); f.id.value = ''; f.elements.id.value = id; $('#siteErr').textContent = ''; $('#siteDlg').showModal(); }
function applyTheme() {
  document.documentElement.dataset.theme = S.theme === 'auto' ? (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light') : S.theme;
  setFlow(); drawSites(); if (S.trip?.routes) drawTrip(false);
}

/* ---------- navigation & events ---------- */
function show(v) {
  if (picking && v !== 'map') endPick();
  ['home', 'map', 'settings'].forEach(x => $('#view-' + x).hidden = x !== v);
  document.querySelectorAll('nav button').forEach(b => b.dataset.view === v ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  if (v === 'map') { initMap(); if (!S.trip) renderSheet(''); }
  if (v === 'settings') renderSettings();
  if (v === 'home' && Date.now() - homeAt > 5 * 60000) refreshHome();
}
const acts = {
  addSite: () => siteDialog($('#atm').value.trim().toUpperCase()),
  retry: () => routeTo(S.trip.to),
  closeTrip: () => { tripRun++; S.trip = null; routeLayer.clearLayers(); drawSites(); renderSheet(''); },
  clearStart: () => { S.start = null; homeAt = 0; S.trip && !$('#view-map').hidden ? routeTo(S.trip.to) : refreshHome(); },
  pickStart: () => {
    const onMap = !$('#view-map').hidden;
    startPick('Tap where you are starting', p => { S.start = { ...p, label: 'the point you picked' }; homeAt = 0; onMap && S.trip ? routeTo(S.trip.to) : show('home'); });
  }
};
document.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return; const d = b.dataset;
  if (d.view) show(d.view); else if (d.site) openSite(d.site); else if (d.act) acts[d.act]();
  else if (d.route) pickRoute(+d.route); else if (d.set === 'home') show('settings');
});
$('#atm').oninput = renderMatches;
$('#find').onsubmit = e => {
  e.preventDefault(); const r = search($('#atm').value);
  // Go straight to the route only when the ID points to one site.
  const top = r.filter(x => x[0] === r[0][0]);
  if (r.length && (r.length === 1 || (r[0][0] <= 2 && top.length === 1))) { $('#atm').blur(); openSite(r[0][1].id); }
  else if (r.length) toast('More than one site matches. Choose yours from the list.');
};
$('#goHome').onclick = goHome; $('#refresh').onclick = refreshHome; $('#mode').onclick = () => show('settings');
$('#pickCancel').onclick = endPick;
$('#homeGps').onclick = () => gps().then(setHome, e => toast(e.message));
$('#homeTap').onclick = () => startPick('Tap your home', setHome);
$('#homePaste').onsubmit = e => { e.preventDefault(); const i = e.target.querySelector('input'), p = parseLoc(i.value); if (p) { i.value = ''; setHome(p); } else toast('Enter coordinates like 24.65123, 46.84567.'); };
$('#atmFile').onchange = e => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ''; };
$('#addSite').onclick = () => siteDialog();
$('#keyForm').onsubmit = e => { e.preventDefault(); const i = e.target.querySelector('input'); S.key = i.value.trim(); i.value = ''; save('key', S.key); homeAt = 0; setFlow(); changed(); toast(S.key ? 'Key saved. Live traffic is on.' : 'Key removed.'); };
$('#theme').onclick = e => { const t = e.target.dataset.t; if (t) { S.theme = t; save('theme', t); applyTheme(); renderSettings(); } };
$('#siteCancel').onclick = () => $('#siteDlg').close();
$('#siteGps').onclick = () => gps().then(p => { $('#siteForm').elements.loc.value = `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`; }, e => { $('#siteErr').textContent = e.message; });
$('#siteForm').onsubmit = e => {
  e.preventDefault(); const f = e.target.elements, p = parseLoc(f.loc.value), id = f.id.value.trim().toUpperCase();
  if (!p) { $('#siteErr').textContent = 'No coordinates found. Short Google links do not work: press and hold the place in Google Maps and copy the numbers.'; return; }
  S.custom = [...S.custom.filter(a => a.id !== id), { id, bank: '', name: f.name.value.trim(), area: '', ...p }]; save('custom', S.custom);
  $('#siteDlg').close(); changed(); openSite(id);
};
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', applyTheme);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#view-home').hidden && Date.now() - homeAt > 5 * 60000) refreshHome(); });

applyTheme(); changed();
const go = new URLSearchParams(location.search); history.replaceState(null, '', location.pathname);
if (go.get('go') === 'home' && S.home) goHome(); else show('home');
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js');
