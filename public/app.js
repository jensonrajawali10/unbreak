// Unbreak client. One session, two coaching transports:
//  live     : Gemini Live API WebSocket (mic 16 kHz PCM + JPEG ~1 fps in, 24 kHz PCM voice out)
//  snapshot : frame every ~2.5 s + browser speech recognition -> /snapshot -> speechSynthesis
// UI state is one value (S.ui) rendered by setUi(); everything else is plain session data.
const $ = (id) => document.getElementById(id);
const log = (...a) => console.log('[unbreak]', ...a);
const UI_TEXT = { connecting: 'Connecting…', listening: 'Listening', speaking: 'Coach speaking', reconnecting: 'Reconnecting…', snapshot: 'Snapshot mode', thinking: 'Looking…', error: 'Error' };

const S = {
  mode: 'live', running: false, startedAt: 0, muted: false, ui: 'connecting',
  facing: 'environment', voice: localStorage.getItem('unbreak.voice') || '',
  object: null, agentsAsked: false, cards: {}, fixedSummary: '',
  stream: null, ws: null, audioCtx: null, micCtx: null, analyser: null,
  playHead: 0, playing: [], timers: [], recog: null, heard: '', history: [], busy: false, lastSay: '',
  resumeHandle: null, reconnects: 0, wakeLock: null, finishing: null,
};
window.__unbreak = S; // debug handle for the audit

// ---------- small UI helpers ----------
function show(id) { for (const s of ['home', 'session', 'results']) $(s).classList.toggle('hidden', s !== id); }
function setUi(ui) {
  if (S.ui === ui) return; S.ui = ui; log('ui:', ui);
  $('state').className = 'statechip ' + ui; $('stateText').textContent = UI_TEXT[ui]; $('session').dataset.ui = ui;
  $('session').classList.toggle('speaking', ui === 'speaking');
}
let snackTimer;
function snack(t, ms = 4000) { const el = $('snackbar'); el.textContent = t; el.classList.add('show'); clearTimeout(snackTimer); snackTimer = setTimeout(() => el.classList.remove('show'), ms); }
const buzz = (p) => { try { navigator.vibrate?.(p); } catch {} };
const fmt = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const link = (t, u) => (u && /^https?:\/\//.test(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t || u)}</a>` : esc(t || '–'));

// Captions: one line at a time; old line cross-fades out, new line's words fade in one by one.
let capText = '', capTimer;
function caption(t, append = false) {
  capText = append ? (capText + t) : t;
  const box = $('caption');
  let line = box.querySelector('.capline:not(.out)');
  if (!capText.trim()) { if (line) { line.classList.add('out'); setTimeout(() => line.remove(), 320); } return; }
  if (!line || !append) {
    if (line) { line.classList.add('out'); const old = line; setTimeout(() => old.remove(), 320); }
    line = document.createElement('div'); line.className = 'capline'; box.appendChild(line);
  }
  const words = capText.trim().split(/\s+/).slice(-18); // keep it to ~2-3 big lines
  const have = line.children.length;
  if (words.length < have) line.textContent = '';
  for (let i = line.children.length; i < words.length; i++) {
    const w = document.createElement('span'); w.textContent = words[i]; w.style.animationDelay = `${(i - have) * 45}ms`; line.appendChild(w);
  }
  classify(capText);
  clearTimeout(capTimer);
}
// Coaching moments get a banner: red stop/correction, yellow safety, green step done.
let bannerTimer, lastBannerText = '';
function classify(t) {
  const s = t.trim();
  let kind = null;
  if (/^(stop|wait|no[,.!]|hold on|careful|wrong|not that)/i.test(s)) kind = 'stop';
  else if (/\b(unplug|switch (it )?off|turn off the (power|water|mains)|sharp|hot|mains|isolat)/i.test(s)) kind = 'caution';
  else if (/^(nice|good|great|perfect|well done|that's it|exactly)/i.test(s)) kind = 'done';
  if (!kind) return;
  const text = s.split(/(?<=[.!?])\s/).slice(0, 2).join(' ');
  if (text === lastBannerText) return; lastBannerText = text;
  const b = $('banner'); b.className = 'banner ' + kind; b.textContent = text;
  requestAnimationFrame(() => b.classList.add('show'));
  if (kind === 'stop') buzz([120, 60, 120]); if (kind === 'done') buzz(40);
  clearTimeout(bannerTimer); bannerTimer = setTimeout(() => b.classList.remove('show'), kind === 'stop' ? 4500 : 3000);
}

// ripple on filled buttons
document.addEventListener('pointerdown', (e) => {
  const b = e.target.closest('.ripple'); if (!b) return;
  const r = b.getBoundingClientRect(); const d = document.createElement('span'); d.className = 'rip';
  d.style.left = `${e.clientX - r.left - 10}px`; d.style.top = `${e.clientY - r.top - 10}px`; b.appendChild(d); setTimeout(() => d.remove(), 520);
});

// ---------- settings: voice + snapshot toggle ----------
fetch('/voices').then((r) => r.json()).then(({ voices, default: def }) => {
  if (!voices.includes(S.voice)) S.voice = def;
  $('voices').innerHTML = voices.map((v) => `<button aria-pressed="${v === S.voice}" data-v="${v}">${v}</button>`).join('');
  prefetchToken();
}).catch(() => prefetchToken());
$('voices').onclick = (e) => {
  const v = e.target.dataset?.v; if (!v) return;
  S.voice = v; localStorage.setItem('unbreak.voice', v); prefetchToken();
  for (const b of $('voices').children) b.setAttribute('aria-pressed', b.dataset.v === v);
};
$('snapMode').checked = localStorage.getItem('unbreak.snap') === '1';
$('snapMode').onchange = () => localStorage.setItem('unbreak.snap', $('snapMode').checked ? '1' : '0');
const openSheet = (id) => { $(id).classList.add('open'); $('scrim').classList.remove('hidden'); $('scrim').dataset.for = id; };
const closeSheet = () => { const id = $('scrim').dataset.for; if (id) $(id).classList.remove('open'); $('scrim').classList.add('hidden'); };
$('settingsBtn').onclick = () => openSheet('settings');
$('settingsDone').onclick = closeSheet;
$('scrim').onclick = closeSheet;
$('sheetBtn').onclick = () => { $('badge').classList.add('hidden'); $('sheet').classList.contains('open') ? closeSheet() : openSheet('sheet'); };

// ---------- token prefetch: tap -> socket open without waiting on /session ----------
// Tokens can only start a session for ~60 s, so refresh every 45 s while on the landing page.
let pre = null; // { at, voice, promise }
function prefetchToken() {
  const promise = fetch('/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ voice: S.voice }) })
    .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || r.status); return d; });
  promise.catch(() => {});
  pre = { at: Date.now(), voice: S.voice, promise };
}
function takeToken() {
  const p = pre; pre = null;
  if (p && Date.now() - p.at < 45000 && p.voice === S.voice) return p.promise;
  prefetchToken(); const q = pre; pre = null; return q.promise;
}
setInterval(() => { if (!S.running && !$('home').classList.contains('hidden') && document.visibilityState === 'visible') prefetchToken(); }, 45000);
const metric = (event, ms) => { log(`[metric] ${event} ${Math.round(ms)}ms`); try { navigator.sendBeacon('/metrics', new Blob([JSON.stringify({ event, ms, mode: S.mode })], { type: 'application/json' })); } catch {} };

function ensureAudio() {
  if (!S.audioCtx || S.audioCtx.state === 'closed') S.audioCtx = new AudioContext();
  if (!S.micCtx || S.micCtx.state === 'closed') S.micCtx = new AudioContext();
  S.audioCtx.resume(); S.micCtx.resume();
}
// Unlock audio on press; the Live socket still opens on the Start tap with a fresh (or just-refreshed) token.
$('start').addEventListener('pointerdown', () => { ensureAudio(); try { speechSynthesis.speak(new SpeechSynthesisUtterance(' ')); } catch {} });

// ---------- session lifecycle ----------
$('start').onclick = (e) => startSession(e.currentTarget);
$('retry').onclick = () => startSession();
$('errHome').onclick = () => { teardown(); show('home'); };
$('stop').onclick = () => { teardown(); show('home'); };
$('again').onclick = () => show('home');
$('flip').onclick = flipCamera;
$('mute').onclick = () => {
  S.muted = !S.muted; $('mute').classList.toggle('off', S.muted); $('mute').textContent = S.muted ? '🔇' : '🎙';
  $('mute').setAttribute('aria-label', S.muted ? 'Unmute microphone' : 'Mute microphone');
  if (S.muted && S.ws?.readyState === 1) S.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
};
$('fixed').onclick = () => requestFinish();

function expandFrom(btn) { // shared-element feel: the Start pill grows into the camera view
  if (!btn || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const r = btn.getBoundingClientRect(); const el = document.createElement('div'); el.className = 'expand';
  Object.assign(el.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  document.body.appendChild(el);
  const sx = innerWidth / r.width * 2.2, sy = innerHeight / r.height * 2.2;
  requestAnimationFrame(() => { el.style.transform = `translate(${innerWidth / 2 - r.left - r.width / 2}px,${innerHeight / 2 - r.top - r.height / 2}px) scale(${sx},${sy})`; });
  setTimeout(() => { el.style.opacity = '0'; }, 380); setTimeout(() => el.remove(), 850);
}

async function startSession(btn) {
  const tapAt = performance.now();
  teardown();
  S.tapAt = tapAt; S.firstAudioLogged = false; S.lastVoiceAt = 0; S.turnEndAt = 0; S.awaitReply = false; S.lastFrameSig = '';
  S.mode = $('snapMode').checked ? 'snapshot' : 'live';
  Object.assign(S, { object: null, agentsAsked: false, agentsResized: false, agentsGen: 0, cards: {}, fixedSummary: '', history: [], heard: '', lastSay: '', muted: false, resumeHandle: null, reconnects: 0, ui: '', kicked: false });
  resetCards(); caption(''); $('objchip').classList.add('hidden'); $('error').classList.add('hidden'); $('session').classList.remove('has-error'); $('badge').classList.add('hidden');
  $('mute').classList.remove('off'); $('mute').textContent = '🎙';
  expandFrom(btn);
  show('session'); setUi('connecting');
  // Permissions and audio unlock must happen in this gesture (iOS). AudioContext is reused across sessions.
  ensureAudio();
  try { speechSynthesis.speak(new SpeechSynthesisUtterance(' ')); } catch {}
  try { S.stream = await openMedia(); }
  catch (e) { return permissionError(e); }
  $('cam').srcObject = S.stream;
  listCameras();
  S.running = true; S.startedAt = Date.now();
  S.timers.push(setInterval(() => { $('timer').textContent = fmt(Date.now() - S.startedAt); }, 500));
  startMeter(); keepAwake();
  S.mode === 'live' ? connectLive() : startSnapshot();
}

function permissionError(e) {
  log('getUserMedia failed:', e.name, e.message);
  setUi('error');
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  const how = ios ? 'Open Settings › Safari › Camera and Microphone, choose Allow, then come back.'
    : 'Tap the lock or tune icon next to the address, allow Camera and Microphone, then try again.';
  $('errTitle').textContent = e.name === 'NotFoundError' ? 'No camera or mic found' : 'Camera or mic blocked';
  $('errBody').textContent = e.name === 'NotFoundError' ? 'Unbreak needs a camera and a microphone. Try on your phone.' : `Unbreak needs your camera to see the problem and your mic to hear you. ${how}`;
  $('error').classList.remove('hidden'); $('session').classList.add('has-error');
}

async function keepAwake() {
  try { S.wakeLock = await navigator.wakeLock?.request('screen'); log('wake lock', S.wakeLock ? 'on' : 'unsupported'); } catch (e) { log('wake lock failed', e.message); }
}
document.addEventListener('visibilitychange', () => { if (S.running && document.visibilityState === 'visible') keepAwake(); });

const VIDEO_SIZE = { width: { ideal: 1280 }, height: { ideal: 720 } };
const audioConstraints = () => ({ echoCancellation: true, noiseSuppression: true, channelCount: 1 });
function videoConstraints(deviceId) {
  return deviceId ? { deviceId: { exact: deviceId }, ...VIDEO_SIZE } : { facingMode: { ideal: S.facing }, ...VIDEO_SIZE };
}
async function openMedia() {
  const saved = localStorage.getItem('unbreak.camera');
  try {
    if (saved) return await navigator.mediaDevices.getUserMedia({ video: videoConstraints(saved), audio: audioConstraints() });
  } catch (e) { log('saved camera failed, using default', e.message); localStorage.removeItem('unbreak.camera'); }
  return navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio: audioConstraints() });
}
async function listCameras() {
  const sel = $('camera'); if (!sel) return;
  let cams = [];
  try { cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'); } catch (e) { log('enumerateDevices', e); }
  sel.innerHTML = cams.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || 'Camera ' + (i + 1))}</option>`).join('');
  const cur = S.stream?.getVideoTracks()[0]?.getSettings()?.deviceId;
  if (cur) sel.value = cur;
  sel.classList.toggle('hidden', cams.length <= 1);
}
async function switchCamera(deviceId) {
  if (!S.stream || !deviceId) return;
  try {
    const v = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(deviceId) });
    S.stream.getVideoTracks().forEach((t) => { t.stop(); S.stream.removeTrack(t); });
    const track = v.getVideoTracks()[0]; S.stream.addTrack(track); $('cam').srcObject = S.stream;
    const facing = track.getSettings()?.facingMode;
    if (facing) S.facing = facing;
    $('cam').style.transform = S.facing === 'user' ? 'scaleX(-1)' : '';
    localStorage.setItem('unbreak.camera', deviceId);
    if ($('camera')) $('camera').value = deviceId;
  } catch (e) { snack('Could not switch camera'); log('switch camera failed', e); }
}
$('camera').onchange = (e) => switchCamera(e.target.value);

async function flipCamera() {
  if (!S.stream) return;
  S.facing = S.facing === 'environment' ? 'user' : 'environment';
  try {
    const v = await navigator.mediaDevices.getUserMedia({ video: videoConstraints() });
    S.stream.getVideoTracks().forEach((t) => { t.stop(); S.stream.removeTrack(t); });
    S.stream.addTrack(v.getVideoTracks()[0]); $('cam').srcObject = S.stream;
    $('cam').style.transform = S.facing === 'user' ? 'scaleX(-1)' : '';
    const id = v.getVideoTracks()[0].getSettings()?.deviceId;
    if (id) { localStorage.setItem('unbreak.camera', id); if ($('camera')) $('camera').value = id; }
  } catch (e) { snack('Could not switch camera'); log('flip failed', e); }
}

function teardown() {
  S.running = false; clearTimeout(S.finishing); S.finishing = null;
  clearTimeout(S.reconnectTimer); S.reconnectTimer = null; S.openingLive = false;
  const camSel = $('camera'); if (camSel) { camSel.classList.add('hidden'); camSel.innerHTML = ''; }
  S.timers.forEach(clearInterval); S.timers = [];
  const ws = S.ws; S.ws = null; try { ws?.close(); } catch {}
  try { S.recog?.stop(); } catch {} S.recog = null;
  S.analyser = null; // keep AudioContexts open so the worklet and unlock survive the next Start
  stopPlayback(); try { speechSynthesis.cancel(); } catch {}
  S.stream?.getTracks().forEach((t) => t.stop()); S.stream = null;
  try { S.wakeLock?.release(); } catch {} S.wakeLock = null;
  closeSheet();
}

function requestFinish(summary) {
  if (!S.running || S.finishing) return;
  if (summary) S.fixedSummary = summary;
  if (S.mode === 'live' && S.ws?.readyState === 1 && !summary) S.ws.send(JSON.stringify({ realtimeInput: { text: 'I fixed it!' } }));
  S.finishing = setTimeout(finish, 3200); // let the coach congratulate, then show results
}
function finish() {
  const ms = Date.now() - S.startedAt;
  const o = S.object || {};
  const part = S.cards.part;
  teardown();
  $('rWhat').textContent = o.object || S.fixedSummary || 'Your thing';
  $('rTime').textContent = fmt(ms);
  // Savings only from real numbers: a verified part price and a verified buy-new price. Never invented.
  const p = Number(part?.price_sgd), n = Number(part?.new_price_sgd);
  const real = part?.verified && p > 0 && n > p;
  $('rSavedRow').classList.toggle('hidden', !real);
  if (real) $('rSaved').textContent = `S$${Math.round(n - p)} (new S$${Math.round(n)} vs part S$${Math.round(p)})`;
  $('rCards').innerHTML = ['manual', 'part'].map((k) => S.cards[k] ? cardHtml(k, S.cards[k]) : '').join('');
  show('results'); buzz([60, 40, 60]);
}

// ---------- object -> background agents -> cards (in the bottom sheet, never over the camera) ----------
function resetCards() {
  $('cards').innerHTML = ['manual', 'part'].map((k) => `<div class="card skel" data-card="${k}"><h3>${k === 'manual' ? '📘 Repair guide' : '🔩 Replacement part'}</h3><p class="sk"></p><p class="sk short"></p></div>`).join('');
}
function cardHtml(kind, c) {
  // Hide unverified part guesses (e.g. "Apple Siri Remote") unless the part or object is a battery.
  if (kind === 'part' && c.verified !== true && !/batter/i.test(`${c.part || ''} ${S.object?.object || ''} ${S.object?.fault || ''}`)) return '';
  const via = `<span class="via ${c.path === 'managed' ? 'managed' : ''}">${esc(c.path === 'managed' ? 'Verified by Managed Agent' : (c.verified ? 'Google Search grounded' : 'Estimate, unverified'))}</span>`;
  const body = kind === 'manual'
    ? `${link(c.title, c.url)}${c.note ? `<small>${esc(c.note)}</small>` : ''}`
    : `${link(c.part, c.url)}${c.price_sgd ? ` <span class="price">S$${esc(c.price_sgd)}</span>` : ''}${c.note ? `<small>${esc(c.note)}</small>` : ''}`;
  return `<div class="card" data-card="${kind}"><h3>${kind === 'manual' ? '📘 Repair guide' : '🔩 Replacement part'}</h3>${body}${via}</div>`;
}
function onObject(o) {
  if (!o?.object) return;
  const sizeJustArrived = !S.object?.part_size && !!o.part_size;
  const requery = sizeJustArrived && S.agentsAsked && !S.agentsResized;
  S.object = { ...S.object, ...o };
  $('objchip').textContent = [o.object, o.fault].filter(Boolean).join(' · ');
  $('objchip').classList.remove('hidden');
  if (S.agentsAsked && !requery) return;
  if (requery) S.agentsResized = true;
  S.agentsAsked = true;
  log('object:', o, requery ? '(re-query with part_size)' : '');
  const object = `${o.object} — ${o.fault || ''}${o.part_size ? ` (part size read off the object: ${o.part_size})` : ' (part size not read yet)'}`;
  S.agentsGen = (S.agentsGen || 0) + 1;
  const gen = S.agentsGen;
  const render = (d, final) => {
    log('agents', final ? 'managed' : 'fast', d);
    for (const kind of ['manual', 'part']) {
      const c = d[kind];
      if (!c || c.error) { log(`agent ${kind} error`, c?.error || d.error); continue; }
      if (kind === 'part' && gen !== S.agentsGen) continue; // stale: a newer part_size query has already started
      // On a part_size re-query, the new part card may replace the old one even if neither is verified.
      if (!(requery && kind === 'part')) {
        if (!final && S.cards[kind]?.verified) continue; // never downgrade a verified card
        if (final && !c.verified && S.cards[kind]) continue; // managed fell back to an estimate: keep what we have
      }
      S.cards[kind] = c;
      let html = cardHtml(kind, c);
      if (!html && kind === 'part') html = '<div class="card quiet" data-card="part"><h3>🔩 Replacement part</h3><p>No confirmed part yet</p></div>';
      if (!html) continue;
      const oldEl = $('cards').querySelector(`[data-card="${kind}"]`);
      const tmp = document.createElement('div'); tmp.innerHTML = html;
      oldEl ? oldEl.replaceWith(tmp.firstChild) : $('cards').appendChild(tmp.firstChild);
      if (!$('sheet').classList.contains('open')) $('badge').classList.remove('hidden');
    }
  };
  const call = (mode) => fetch('/agents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ object, mode }) }).then((r) => r.json());
  call('fast').then((d) => render(d, false)).catch((e) => log('fast agents failed', e));
  call('managed').then((d) => render(d, true)).catch((e) => log('managed agents failed', e));
}
S.onObject = onObject; // audit/debug handle, same as window.__unbreak
S.caption = caption;

function frameIsDark(v) {
  if (!v.videoWidth) return true;
  const c = frameIsDark.c || (frameIsDark.c = document.createElement('canvas')); c.width = 32; c.height = 18;
  const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(v, 0, 0, 32, 18);
  const d = g.getImageData(0, 0, 32, 18).data; let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
  return sum / (d.length / 4) / 3 < 12; // average brightness under ~5%: still black
}

function grabFrame(maxW = 512, q = 0.65, force = false) {
  const v = $('cam'); if (!v.videoWidth) return null;
  const c = $('frame'); const scale = Math.min(1, maxW / v.videoWidth);
  c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const data = c.toDataURL('image/jpeg', q).split(',')[1];
  const sig = `${data.length}:${data.slice(100, 130)}${data.slice(-24)}`;
  if (!force && sig === S.lastFrameSig) return null; // unchanged frame: don't spend the uplink
  S.lastFrameSig = sig;
  return data;
}

// ---------- mic level meter (both modes) ----------
function startMeter() {
  try {
    const src = S.micCtx.createMediaStreamSource(new MediaStream(S.stream.getAudioTracks()));
    S.analyser = S.micCtx.createAnalyser(); S.analyser.fftSize = 256; src.connect(S.analyser);
  } catch (e) { log('meter unavailable', e); return; }
  const data = new Uint8Array(S.analyser.fftSize); const bars = [...document.querySelectorAll('.meter i')];
  const shape = [0.55, 0.85, 1, 0.85, 0.55];
  let last = 0;
  const loop = (t) => {
    if (!S.analyser) return;
    if (t - last > 66) { // ~15 fps is plenty for a level meter and cheap on mid-range phones
      last = t; S.analyser.getByteTimeDomainData(data);
      let sum = 0; for (const v of data) { const x = (v - 128) / 128; sum += x * x; }
      const lvl = S.muted ? 0 : Math.min(1, Math.sqrt(sum / data.length) * 6);
      if (lvl > 0.18 && S.ui === 'listening') S.lastVoiceAt = performance.now(); // last moment we heard the user
      bars.forEach((b, i) => b.style.setProperty('--l', Math.max(0.12, lvl * shape[i]).toFixed(2)));
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

// ---------- LIVE mode ----------
async function connectLive() {
  if (S.openingLive) return;
  S.openingLive = true;
  setUi(S.reconnects ? 'reconnecting' : 'connecting');
  if (S.reconnects) caption('');
  let sess;
  try { sess = await takeToken(); }
  catch (e) { S.openingLive = false; return liveFailed('token failed: ' + e.message); }
  S.openingLive = false;
  if (!S.running) return;
  const ws = new WebSocket(`${sess.wsUrl}?access_token=${encodeURIComponent(sess.token)}`);
  bindLive(ws, sess, { alreadySetup: false });
}

function bindLive(ws, sess, { alreadySetup }) {
  S.ws = ws;
  let ready = alreadySetup;
  const setupTimer = alreadySetup ? null : setTimeout(() => { if (!ready) { log('setup timeout'); try { ws.close(); } catch {} } }, 12000);
  if (!alreadySetup) {
    if (ws.readyState === 1) {
      const setup = { ...sess.setup };
      if (S.resumeHandle) setup.sessionResumption = { handle: S.resumeHandle };
      ws.send(JSON.stringify({ setup }));
    } else {
      ws.onopen = () => {
        const setup = { ...sess.setup };
        if (S.resumeHandle) setup.sessionResumption = { handle: S.resumeHandle };
        ws.send(JSON.stringify({ setup }));
      };
    }
  }
  ws.onerror = () => log('ws error');
  ws.onclose = (e) => {
    if (setupTimer) clearTimeout(setupTimer);
    log('ws closed', e.code, e.reason);
    if (!S.running || S.ws !== ws) return;
    S.ws = null;
    liveFailed(`closed ${e.code} ${e.reason || ''}`.trim(), ready);
  };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : await ev.data.text());
    if (msg.setupComplete) {
      ready = true; if (setupTimer) clearTimeout(setupTimer);
      if (S.running) onLiveReady(ws);
      return;
    }
    if (!S.running) return;
    if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) S.resumeHandle = msg.sessionResumptionUpdate.newHandle;
    const sc = msg.serverContent;
    if (sc || msg.toolCall) S.gotReply = true;
    if (sc) {
      for (const p of sc.modelTurn?.parts || []) {
        if (p.inlineData?.data && p.inlineData.mimeType?.startsWith('audio')) {
          const now = performance.now();
          if (!S.firstAudioLogged && S.tapAt) { S.firstAudioLogged = true; metric('tap_to_first_audio', now - S.tapAt); }
          if (S.awaitReply && S.lastVoiceAt > S.turnEndAt) metric('end_of_speech_to_first_audio', now - S.lastVoiceAt);
          S.awaitReply = false;
          playPcm(p.inlineData.data, rateOf(p.inlineData.mimeType)); setUi('speaking');
        }
      }
      if (sc.outputTranscription?.text) { caption(sc.outputTranscription.text, !S.newTurn); S.newTurn = false; }
      if (sc.inputTranscription?.text) { log('heard:', sc.inputTranscription.text); if (/\bfixed\b/i.test(sc.inputTranscription.text)) requestFinish(); }
      if (sc.interrupted) { stopPlayback(); caption(''); setUi('listening'); S.turnEndAt = performance.now(); S.awaitReply = true; }
      if (sc.turnComplete) { S.newTurn = true; afterPlayback(() => { if (S.ui === 'speaking') setUi('listening'); S.turnEndAt = performance.now(); S.awaitReply = true; }); }
    }
    if (msg.toolCall) {
      const functionResponses = (msg.toolCall.functionCalls || []).map((fc) => {
        log('tool:', fc.name, JSON.stringify(fc.args));
        if (fc.name === 'report_object') onObject(fc.args);
        if (fc.name === 'mark_fixed') requestFinish(fc.args?.summary || 'Fixed');
        return { id: fc.id, name: fc.name, response: { result: 'ok' } };
      });
      ws.send(JSON.stringify({ toolResponse: { functionResponses } }));
    }
    if (msg.goAway) log('goAway', JSON.stringify(msg.goAway));
  };
  if (alreadySetup && S.running) onLiveReady(ws);
}

async function onLiveReady(ws) {
  // Don't say Listening until the coach's first audio; the socket is ready ~1s earlier.
  setUi(S.firstAudioLogged ? 'listening' : 'thinking');
  if (S.reconnects) snack('Reconnected'); S.reconnects = 0;
  await startMicStream(ws);
  const sendFrame = (force) => { const f = grabFrame(512, 0.65, force); if (f && ws.readyState === 1) ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: 'image/jpeg', data: f } } })); };
  S.timers.push(setInterval(() => sendFrame(false), 1000));
  if (!S.kicked) {
    S.kicked = true;
    const t0 = performance.now(); let camAt = 0;
    const kick = () => {
      if (ws.readyState !== 1) return;
      const waited = performance.now() - t0; const v = $('cam');
      if (v.videoWidth && !camAt) camAt = performance.now();
      // wait for the camera to settle (>=300ms of picture, not black) so the first words name the object; give up after 3s
      if (waited < 3000 && (!camAt || performance.now() - camAt < 300 || frameIsDark(v))) return setTimeout(kick, 100);
      // first look = one turn with image + question together, so the model must look before it answers
      const img = grabFrame(768, 0.85, true);
      const parts = img ? [{ inlineData: { mimeType: 'image/jpeg', data: img } }, { text: "What is this and what's wrong?" }] : [{ text: "I'm pointing my camera at something. What is it and what's wrong?" }];
      const firstLook = JSON.stringify({ clientContent: { turns: [{ role: 'user', parts }], turnComplete: true } });
      S.gotReply = false; ws.send(firstLook);
      // watchdog: a silent coach is the worst failure. resend once at 5s, reconnect fresh at 10s.
      setTimeout(() => { if (!S.gotReply && S.running && S.ws === ws && ws.readyState === 1) { log('watchdog: no reply in 5s, resending first look'); ws.send(firstLook); } }, 5000);
      setTimeout(() => {
        if (S.gotReply || !S.running || S.ws !== ws) return;
        log('watchdog: still silent at 10s, reconnecting');
        S.kicked = false; S.resumeHandle = null; S.ws = null;
        try { ws.close(); } catch {}
        liveFailed('silent first turn', true);
      }, 10000);
    };
    kick();
  }
}

function liveFailed(reason, wasReady = false) {
  if (!S.running || S.mode !== 'live') return;
  log('live failed:', reason);
  S.timers.splice(1).forEach(clearInterval); // keep the session timer (index 0)
  stopPlayback(); caption('');
  // 5 tries, 1+2+4+8+10s = 25s. Token fetches fail instantly while offline, so the old 3×600ms budget burned in 3.6s.
  if (S.reconnects < 5 && (wasReady || S.reconnects > 0)) {
    const delay = [1000, 2000, 4000, 8000, 10000][S.reconnects];
    S.reconnects++; setUi('reconnecting');
    if (S.reconnects === 2) S.resumeHandle = null; // a stale handle may be the problem; start fresh
    clearTimeout(S.reconnectTimer);
    S.reconnectTimer = setTimeout(() => S.running && S.mode === 'live' && connectLive(), delay);
    return;
  }
  snack('Live voice unavailable, switched to snapshot mode');
  S.mode = 'snapshot'; startSnapshot();
}
window.addEventListener('online', () => {
  if (!S.running || S.mode !== 'live' || !S.reconnects) return;
  if (S.ws?.readyState === 1) return;
  log('online: retrying live');
  clearTimeout(S.reconnectTimer);
  const old = S.ws; S.ws = null; try { old?.close(); } catch {}
  setUi('reconnecting');
  connectLive();
});

const WORKLET = `class P extends AudioWorkletProcessor{constructor(){super();this.buf=[];this.ratio=sampleRate/16000;this.pos=0}
process(i){const ch=i[0]&&i[0][0];if(!ch)return true;
for(;this.pos<ch.length;this.pos+=this.ratio){this.buf.push(ch[Math.floor(this.pos)])}this.pos-=ch.length;
if(this.buf.length>=640){const o=new Int16Array(this.buf.length);for(let k=0;k<o.length;k++){const s=Math.max(-1,Math.min(1,this.buf[k]));o[k]=s<0?s*32768:s*32767}this.port.postMessage(o.buffer,[o.buffer]);this.buf=[]}return true}}
registerProcessor('pcm16',P)`;
let workletUrl;
async function startMicStream(ws) {
  const ctx = S.micCtx; await ctx.resume();
  if (!ctx.__pcm) { workletUrl ||= URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })); await ctx.audioWorklet.addModule(workletUrl); ctx.__pcm = true; }
  const src = ctx.createMediaStreamSource(new MediaStream(S.stream.getAudioTracks()));
  const node = new AudioWorkletNode(ctx, 'pcm16');
  node.port.onmessage = (e) => {
    if (S.muted || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: b64(e.data) } } }));
  };
  src.connect(node);
  ws.addEventListener('close', () => { try { src.disconnect(); node.disconnect(); } catch {} });
  log('mic streaming', ctx.sampleRate, '-> 16000');
}
function b64(buf) { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
const rateOf = (mime) => Number((mime.match(/rate=(\d+)/) || [])[1] || 24000);

function playPcm(data, rate) {
  const bin = atob(data); const n = bin.length >> 1; const ctx = S.audioCtx;
  const buf = ctx.createBuffer(1, n, rate); const ch = buf.getChannelData(0);
  for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v >= 32768) v -= 65536; ch[i] = v / 32768; }
  const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination);
  S.playHead = Math.max(S.playHead, ctx.currentTime + 0.04); // ~40 ms jitter buffer; chunks play as they arrive
  src.start(S.playHead); S.playHead += buf.duration;
  S.playing.push(src); src.onended = () => { S.playing = S.playing.filter((x) => x !== src); };
}
function afterPlayback(fn) { const ms = Math.max(0, (S.playHead - (S.audioCtx?.currentTime || 0)) * 1000); setTimeout(fn, ms + 150); }
function stopPlayback() { S.playing.forEach((s) => { try { s.stop(); } catch {} }); S.playing = []; S.playHead = 0; }

// ---------- SNAPSHOT mode (safety net) ----------
function startSnapshot() {
  caption('');
  setUi('snapshot');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SR) {
    const r = new SR(); r.continuous = true; r.interimResults = false; r.lang = 'en-SG';
    r.onresult = (e) => { for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) S.heard += ' ' + e.results[i][0].transcript; log('heard:', S.heard); };
    r.onend = () => { if (S.running && S.recog === r) try { r.start(); } catch {} };
    try { r.start(); S.recog = r; } catch (e) { log('speech recognition unavailable', e); }
  } else log('no SpeechRecognition here; snapshot mode is vision-only');
  let lastReply = 0;
  const tick = async () => {
    if (!S.running || S.mode !== 'snapshot' || S.busy || speechSynthesis.speaking) return;
    const said = S.muted ? '' : S.heard.trim();
    if (!said && Date.now() - lastReply < 4000) return;
    const image = grabFrame(768, 0.6); if (!image) return;
    S.heard = ''; S.busy = true;
    const thinkAt = Date.now();
    setUi('thinking');
    const tickUi = setInterval(() => { if (S.ui === 'thinking') $('stateText').textContent = `Looking… ${Math.ceil((Date.now() - thinkAt) / 1000)}s`; }, 250);
    try {
      const r = await fetch('/snapshot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image, transcript: said, history: S.history }) });
      const d = await r.json(); if (!r.ok) throw new Error(d.error);
      lastReply = Date.now();
      if (said) S.history.push({ role: 'user', text: said });
      if (d.object) onObject({ object: d.object, fault: d.fault, new_price_sgd: d.new_price_sgd, part_size: d.part_size });
      if (d.say && d.say !== S.lastSay) { S.lastSay = d.say; S.history.push({ role: 'coach', text: d.say }); speak(d.say); }
      else setUi('snapshot');
      if (d.fixed || /\bfixed\b/i.test(said)) requestFinish(d.summary || undefined);
    } catch (e) { log('snapshot error', e.message); snack('Coach is busy, retrying…', 2500); setUi('snapshot'); }
    finally { clearInterval(tickUi); S.busy = false; }
  };
  S.timers.push(setInterval(tick, 2500));
  tick();
}
function speak(t) {
  caption(t);
  const u = new SpeechSynthesisUtterance(t); u.rate = 1.05; u.lang = 'en-GB';
  u.onstart = () => setUi('speaking'); u.onend = () => setUi('snapshot');
  speechSynthesis.cancel(); speechSynthesis.speak(u);
}
