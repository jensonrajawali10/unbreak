// Unbreak client. Two coaching modes share one session state:
//  - live: Gemini Live API over WebSocket (mic 16kHz PCM + JPEG frames ~1fps in, 24kHz PCM audio out)
//  - snapshot: a frame every ~2.5s + speech-recognition transcript -> /snapshot -> speechSynthesis
const $ = (id) => document.getElementById(id);
const log = (...a) => console.log('[unbreak]', ...a);

const S = {
  mode: 'live', running: false, startedAt: 0, muted: false,
  object: null,          // {object, fault, new_price_sgd}
  agentsAsked: false, cards: {}, fixedSummary: '',
  stream: null, ws: null, audioCtx: null, micCtx: null, micNode: null,
  playHead: 0, playing: [], timers: [], recog: null, heard: '', history: [], busy: false, lastSay: '',
};

function show(id) { for (const s of ['home', 'session', 'results']) $(s).classList.toggle('hidden', s !== id); }
function status(t) { $('status').textContent = t; log('status:', t); }
function caption(t, append = false) { $('caption').textContent = append ? ($('caption').textContent + t).slice(-160) : t; }

// ---------- session lifecycle ----------
$('start').onclick = async () => {
  S.mode = $('snapMode').checked ? 'snapshot' : 'live';
  Object.assign(S, { object: null, agentsAsked: false, cards: {}, fixedSummary: '', history: [], heard: '', lastSay: '', muted: false });
  $('cards').innerHTML = ''; caption(''); $('mute').classList.remove('off');
  show('session'); status('starting camera…');
  try {
    // Create/unlock every audio sink inside the tap (iOS Safari requires a user gesture).
    S.audioCtx = new AudioContext(); S.micCtx = new AudioContext();
    S.audioCtx.resume(); S.micCtx.resume();
    speechSynthesis.speak(new SpeechSynthesisUtterance(' '));
    S.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
    $('cam').srcObject = S.stream;
  } catch (e) { status('camera/mic blocked: ' + e.message); return; }
  S.running = true; S.startedAt = Date.now();
  S.timers.push(setInterval(() => { $('timer').textContent = fmt(Date.now() - S.startedAt); }, 500));
  S.mode === 'live' ? startLive() : startSnapshot();
};

$('stop').onclick = () => { teardown(); show('home'); };
$('again').onclick = () => show('home');
$('mute').onclick = () => {
  S.muted = !S.muted; $('mute').classList.toggle('off', S.muted); $('mute').textContent = S.muted ? '🔇' : '🎙️';
  if (S.muted && S.ws?.readyState === 1) S.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
};
$('fixed').onclick = () => {
  if (S.mode === 'live' && S.ws?.readyState === 1) {
    S.ws.send(JSON.stringify({ realtimeInput: { text: 'I fixed it!' } }));
    setTimeout(() => finish(), 3500); // let Gemini congratulate, then show results
  } else finish();
};

function teardown() {
  S.running = false;
  S.timers.forEach(clearInterval); S.timers = [];
  try { S.ws?.close(); } catch {} S.ws = null;
  try { S.recog?.stop(); } catch {} S.recog = null;
  try { S.micCtx?.close(); } catch {} S.micCtx = null;
  stopPlayback(); speechSynthesis.cancel();
  S.stream?.getTracks().forEach((t) => t.stop()); S.stream = null;
}

function finish(summary) {
  if (!S.running) return;
  const ms = Date.now() - S.startedAt;
  teardown();
  const o = S.object || {};
  $('rWhat').textContent = summary || S.fixedSummary || [o.object, o.fault].filter(Boolean).join(': ') || 'Your thing';
  $('rTime').textContent = fmt(ms);
  $('rSaved').textContent = o.new_price_sgd ? `~S$${Math.round(o.new_price_sgd)} (est.)` : 'estimate unavailable';
  $('rCards').innerHTML = $('cards').innerHTML;
  show('results');
}
const fmt = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

// ---------- shared: object detected -> background agents -> cards ----------
function onObject(o) {
  if (!o?.object) return;
  S.object = { ...S.object, ...o };
  if (S.agentsAsked) return;
  S.agentsAsked = true;
  log('object:', o);
  addCard('found', '🔎 Spotted', `<b>${esc(o.object)}</b><br>${esc(o.fault || '')}`, 'Agents are finding the manual and the part…');
  const object = `${o.object} — ${o.fault || ''}`;
  const render = (d, final) => {
    log('agents', final ? 'managed' : 'fast', d);
    for (const kind of ['manual', 'part']) {
      const c = d[kind];
      if (!c || c.error) { log(`agent ${kind} error`, c?.error || d.error); continue; }
      if (!final && S.cards[kind]?.verified) continue; // never downgrade a verified card
      S.cards[kind] = c;
      if (kind === 'manual') addCard('manual', '📘 Repair guide', link(c.title, c.url) + note(c.note), c.via);
      else addCard('part', '🔩 Replacement part', `${link(c.part, c.url)}${c.price_sgd ? ` · <b>S$${c.price_sgd}</b>` : ''}${note(c.note)}`, c.via);
    }
  };
  const call = (mode) => fetch('/agents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ object, mode }) }).then((r) => r.json());
  call('fast').then((d) => render(d, false)).catch((e) => log('fast agents failed', e));
  call('managed').then((d) => render(d, true)).catch((e) => log('managed agents failed', e));
}
function addCard(key, title, html, via) {
  document.querySelector(`[data-card="${key}"]`)?.remove();
  const el = document.createElement('div'); el.className = 'card'; el.dataset.card = key;
  el.innerHTML = `<h3>${title}</h3><div>${html}</div>${via ? `<div class="via">${esc(via)}</div>` : ''}`;
  $('cards').appendChild(el);
  const all = $('cards').querySelectorAll('.card'); if (all.length > 3) all[0].remove();
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const link = (t, u) => (u && /^https?:\/\//.test(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t || u)}</a>` : esc(t || '–'));
const note = (n) => (n ? `<br><small>${esc(n)}</small>` : '');

function grabFrame(maxW = 768, q = 0.6) {
  const v = $('cam'); if (!v.videoWidth) return null;
  const c = $('frame'); const scale = Math.min(1, maxW / v.videoWidth);
  c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', q).split(',')[1];
}

// ---------- LIVE mode ----------
async function startLive() {
  status('connecting to Gemini Live…');
  let sess;
  try {
    const r = await fetch('/session', { method: 'POST' });
    sess = await r.json();
    if (!r.ok) throw new Error(sess.error || r.status);
  } catch (e) { return fallback('token failed: ' + e.message); }

  let ready = false;
  const ws = new WebSocket(`${sess.wsUrl}?access_token=${encodeURIComponent(sess.token)}`);
  S.ws = ws;
  const setupTimer = setTimeout(() => { if (!ready) fallback('Live setup timed out'); }, 12000);
  ws.onopen = () => { log('ws open'); ws.send(JSON.stringify({ setup: sess.setup })); };
  ws.onerror = (e) => log('ws error', e);
  ws.onclose = (e) => {
    log('ws closed', e.code, e.reason);
    clearTimeout(setupTimer);
    if (S.running && S.ws === ws) fallback(`Live closed (${e.code} ${e.reason || ''})`);
  };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : await ev.data.text());
    if (msg.setupComplete) {
      ready = true; clearTimeout(setupTimer); status('live · watching');
      await startMic(ws);
      S.timers.push(setInterval(() => {
        const f = grabFrame(640, 0.55);
        if (f && ws.readyState === 1) ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: 'image/jpeg', data: f } } }));
      }, 1000));
      setTimeout(() => {
        const f = grabFrame(640, 0.6);
        if (ws.readyState !== 1) return;
        if (f) ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: 'image/jpeg', data: f } } }));
        ws.send(JSON.stringify({ realtimeInput: { text: "I'm pointing my camera at something broken. What is it and what's wrong?" } }));
      }, 1500);
      return;
    }
    const sc = msg.serverContent;
    if (sc) {
      for (const p of sc.modelTurn?.parts || []) {
        if (p.inlineData?.data && p.inlineData.mimeType?.startsWith('audio')) playPcm(p.inlineData.data, rateOf(p.inlineData.mimeType));
        if (p.text) maybeObjectLine(p.text);
      }
      if (sc.outputTranscription?.text) { caption(sc.outputTranscription.text, true); maybeObjectLine(sc.outputTranscription.text); }
      if (sc.inputTranscription?.text) { log('heard:', sc.inputTranscription.text); if (/\bfixed\b/i.test(sc.inputTranscription.text)) setTimeout(() => finish(), 4000); }
      if (sc.interrupted) stopPlayback();
      if (sc.turnComplete) setTimeout(() => caption(''), 2500);
    }
    if (msg.toolCall) {
      const functionResponses = (msg.toolCall.functionCalls || []).map((fc) => {
        log('tool:', fc.name, fc.args);
        if (fc.name === 'report_object') onObject(fc.args);
        if (fc.name === 'mark_fixed') { S.fixedSummary = fc.args?.summary || ''; setTimeout(() => finish(S.fixedSummary), 3000); }
        return { id: fc.id, name: fc.name, response: { result: 'ok' } };
      });
      ws.send(JSON.stringify({ toolResponse: { functionResponses } }));
    }
    if (msg.goAway) log('goAway', msg.goAway);
    if (msg.error) log('server error', msg.error);
  };
}
// Backup path if the model speaks/prints an "OBJECT: ..." line instead of calling the tool.
function maybeObjectLine(t) { const m = t.match(/OBJECT:\s*([^\n]+)/i); if (m) onObject({ object: m[1].trim(), fault: '' }); }
const rateOf = (mime) => Number((mime.match(/rate=(\d+)/) || [])[1] || 24000);

function fallback(reason) {
  if (!S.running || S.mode === 'snapshot') return;
  log('FALLBACK to snapshot mode:', reason);
  const ws = S.ws; S.ws = null; try { ws?.close(); } catch {}
  try { S.micCtx?.close(); } catch {} S.micCtx = null;
  S.timers.forEach(clearInterval); S.timers = [];
  S.timers.push(setInterval(() => { $('timer').textContent = fmt(Date.now() - S.startedAt); }, 500));
  S.mode = 'snapshot'; startSnapshot();
}

// mic -> 16kHz 16-bit PCM chunks (~100ms) via an inline AudioWorklet
const WORKLET = `class P extends AudioWorkletProcessor{constructor(){super();this.buf=[];this.ratio=sampleRate/16000;this.pos=0}
process(i){const ch=i[0]&&i[0][0];if(!ch)return true;
for(;this.pos<ch.length;this.pos+=this.ratio){this.buf.push(ch[Math.floor(this.pos)])}this.pos-=ch.length;
if(this.buf.length>=1600){const o=new Int16Array(this.buf.length);for(let k=0;k<o.length;k++){const s=Math.max(-1,Math.min(1,this.buf[k]));o[k]=s<0?s*32768:s*32767}this.port.postMessage(o.buffer,[o.buffer]);this.buf=[]}return true}}
registerProcessor('pcm16',P)`;
async function startMic(ws) {
  const ctx = S.micCtx && S.micCtx.state !== 'closed' ? S.micCtx : (S.micCtx = new AudioContext());
  await ctx.resume();
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
  const src = ctx.createMediaStreamSource(new MediaStream(S.stream.getAudioTracks()));
  const node = new AudioWorkletNode(ctx, 'pcm16');
  node.port.onmessage = (e) => {
    if (S.muted || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: b64(e.data) } } }));
  };
  src.connect(node); // worklet needs no output connection
  log('mic streaming at', ctx.sampleRate, '-> 16000');
}
function b64(buf) { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }

function playPcm(data, rate) {
  const bin = atob(data); const n = bin.length >> 1; const ctx = S.audioCtx;
  const buf = ctx.createBuffer(1, n, rate); const ch = buf.getChannelData(0);
  for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v >= 32768) v -= 65536; ch[i] = v / 32768; }
  const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination);
  S.playHead = Math.max(S.playHead, ctx.currentTime + 0.03); src.start(S.playHead); S.playHead += buf.duration;
  S.playing.push(src); src.onended = () => { S.playing = S.playing.filter((x) => x !== src); };
}
function stopPlayback() { S.playing.forEach((s) => { try { s.stop(); } catch {} }); S.playing = []; S.playHead = 0; }

// ---------- SNAPSHOT mode (safety net) ----------
function startSnapshot() {
  status('snapshot mode · watching');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SR) {
    const r = new SR(); r.continuous = true; r.interimResults = false; r.lang = 'en-SG';
    r.onresult = (e) => { for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) S.heard += ' ' + e.results[i][0].transcript; log('heard:', S.heard); };
    r.onend = () => { if (S.running && S.recog === r) try { r.start(); } catch {} };
    try { r.start(); S.recog = r; } catch (e) { log('speech recognition unavailable', e); }
  } else log('no SpeechRecognition in this browser; snapshot mode is vision-only');
  let lastReply = 0;
  const tick = async () => {
    if (!S.running || S.busy || speechSynthesis.speaking) return;
    const said = S.muted ? '' : S.heard.trim();
    if (!said && Date.now() - lastReply < 4000) return;
    const image = grabFrame(768, 0.6); if (!image) return;
    S.heard = ''; S.busy = true;
    try {
      const r = await fetch('/snapshot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image, transcript: said, history: S.history }) });
      const d = await r.json(); if (!r.ok) throw new Error(d.error);
      lastReply = Date.now();
      if (said) S.history.push({ role: 'user', text: said });
      if (d.object) onObject({ object: d.object, fault: d.fault, new_price_sgd: d.new_price_sgd });
      if (d.say && d.say !== S.lastSay) { S.lastSay = d.say; S.history.push({ role: 'coach', text: d.say }); speak(d.say); }
      if (d.fixed || /\bfixed\b/i.test(said)) setTimeout(() => finish(d.summary), 3000);
    } catch (e) { log('snapshot error', e.message); status('snapshot error: ' + e.message); }
    finally { S.busy = false; }
  };
  S.timers.push(setInterval(tick, 2500));
  tick();
}
function speak(t) {
  caption(t);
  const u = new SpeechSynthesisUtterance(t); u.rate = 1.05; u.lang = 'en-GB';
  speechSynthesis.cancel(); speechSynthesis.speak(u);
}
