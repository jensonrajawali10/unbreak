// Unbreak server: serves the phone UI, mints Live API ephemeral tokens,
// runs snapshot-mode coaching and the background "manual" + "part" agents.
import express from 'express';
import { GoogleGenAI } from '@google/genai';
import { readFileSync } from 'node:fs';
import QRCode from 'qrcode';

const PORT = process.env.PORT || 8080;
const LIVE_MODEL = process.env.LIVE_MODEL || 'gemini-4-live';
// Vertex (CTO, 5 Dec): gemini-4-hydrogen 429s in ~250ms; gemini-3.8-flash hangs >25s; gemini-3.5-flash is the
// healthy model (~12s with search on location=global). 3.8 is dropped. Hydrogen is last and skipped while in 429 cooldown.
const FALLBACK_MODELS = (process.env.FALLBACK_MODELS || 'gemini-3.5-flash,gemini-4-hydrogen').split(',').map((m) => m.trim()).filter(Boolean);
const FLASH_MODEL = process.env.FLASH_MODEL || FALLBACK_MODELS[0];
const MODEL_TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS || 15000);
const MANAGED_AGENT = process.env.MANAGED_AGENT || 'antigravity-preview-09-2026';
const MANAGED_TIMEOUT_MS = Number(process.env.MANAGED_TIMEOUT_MS || 40000);

// Coach prompt is owned in prompts/coach.txt (loaded once at start; used for Live and snapshot mode).
const PROMPT_FILE = new URL('./prompts/coach.txt', import.meta.url);
export const SYSTEM_PROMPT = readFileSync(PROMPT_FILE, 'utf8').trim();


const SNAPSHOT_NOTE = '\nIn this mode there are no tools. Instead fill the JSON fields: object, fault and new_price_sgd once you can name the object; fixed=true and summary when it is fixed.';

const TOOLS = [{
  functionDeclarations: [
    {
      name: 'report_object',
      description: 'Report the identified broken object so background agents can find the manual and replacement part.',
      parameters: {
        type: 'OBJECT',
        properties: {
          object: { type: 'STRING', description: 'Make and model, or best description, e.g. "Brompton folding bike chain"' },
          fault: { type: 'STRING', description: 'Likely fault or setup/assembly job, e.g. "chain slipped off rear sprocket" or "first-time router setup"' },
          new_price_sgd: { type: 'NUMBER', description: 'Rough price in SGD to buy a new one of this object' },
          part_size: { type: 'STRING', description: 'Exact size/spec of the replacement part as read off the object, e.g. "AA" or "CR2032". Leave out if you have not read it; never guess.' },
        },
        required: ['object', 'fault'],
      },
    },
    {
      name: 'mark_fixed',
      description: 'Call when the user has fixed, assembled or set up the object.',
      parameters: {
        type: 'OBJECT',
        properties: { summary: { type: 'STRING', description: 'One line: what was fixed' } },
        required: ['summary'],
      },
    },
  ],
}];

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '8mb' }));
// Dynamic QR for the current origin, registered before static so it wins over public/qr.svg.
app.get('/qr.svg', async (req, res) => {
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  const url = `${proto}://${host}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#111111', light: '#ffffff' } });
  res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
});
app.use(express.static('public'));


// Key: env var first (Cloud Run), then a local secrets file (dev box). Never logged.
const KEY_FILE = process.env.GEMINI_API_KEY_FILE || '/home/box/secrets/gemini_api_key';
function apiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  try { return readFileSync(KEY_FILE, 'utf8').trim() || null; } catch { return null; }
}
let ai = null;
function client() {
  const key = apiKey();
  if (!key) throw Object.assign(new Error('GEMINI_API_KEY is not set on the server'), { status: 503 });
  if (!ai) ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta', retryOptions: { attempts: 1 } } }); // no hidden SDK retry loops
  return ai;
}
// generateContent traffic (snapshot + card fallbacks) goes through Vertex AI (project billing, ADC auth).
// The AI Studio key client is kept only for Live ephemeral tokens and Managed Agents.
const USE_VERTEX = process.env.USE_VERTEX !== '0';
let vai = null;
function gen() {
  if (!USE_VERTEX) return client();
  if (!vai) vai = new GoogleGenAI({ vertexai: true, project: process.env.GOOGLE_CLOUD_PROJECT || 'gdp-event-cirrkg', location: process.env.GOOGLE_CLOUD_LOCATION || 'global', httpOptions: { retryOptions: { attempts: 1 } } });
  return vai;
}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const callLog = (api, model, status, ms) => log(`[gemini-call] api=${api} model=${model} status=${status} ${ms}ms`);
const route = (fn) => async (req, res) => {
  const t0 = Date.now();
  try { res.json(await fn(req)); log(req.method, req.path, 'ok', Date.now() - t0 + 'ms'); }
  catch (e) { log(req.method, req.path, 'ERROR', e.message); res.status(e.status || 500).json({ error: e.message }); }
};

// One model attempt is capped at timeoutMs; an overloaded model hangs rather than erroring.
const cooldown = new Map(); // model -> time until which we skip it after a 429
async function generate(params, timeoutMs = MODEL_TIMEOUT_MS) {
  let last;
  for (const model of FALLBACK_MODELS) {
    if ((cooldown.get(model) || 0) > Date.now()) { log(`model ${model} skipped (429 cooldown)`); continue; }
    try {
      const config = { ...params.config, abortSignal: AbortSignal.timeout(timeoutMs) };
      const t0 = Date.now();
      const r = await gen().models.generateContent({ ...params, config, model }).catch((e) => { callLog(USE_VERTEX ? 'vertex' : 'studio', model, String(e.message).match(/"code":\s*(\d+)/)?.[1] || e.name || 'err', Date.now() - t0); throw e; });
      callLog(USE_VERTEX ? 'vertex' : 'studio', model, 200, Date.now() - t0);
      r.modelUsed = model; return r;
    }
    catch (e) {
      last = e;
      if (/429|RESOURCE_EXHAUSTED/.test(String(e.message))) cooldown.set(model, Date.now() + 5 * 60e3);
      if (!/\b(429|500|503)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|high demand|abort|timeout/i.test(String(e.message))) throw e;
      log(`model ${model} unavailable (${String(e.message).match(/"code":\s*(\d+)/)?.[1] || 'err'}), trying next`);
    }
  }
  throw last || new Error('all models cooling down after 429s; try again in a few minutes');
}

app.get('/health', (_q, res) => res.json({ ok: true, key: !!apiKey(), liveModel: LIVE_MODEL, flashModel: FLASH_MODEL, fallbackModels: FALLBACK_MODELS }));

// The Live session config lives on the server. The token is locked to it, so a leaked
// token can only run Unbreak's coach on LIVE_MODEL, once, for at most 30 minutes.
const LIVE_CONFIG = {
  responseModalities: ['AUDIO'],
  systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
  tools: TOOLS,
  inputAudioTranscription: {},
  outputAudioTranscription: {},
  proactivity: { proactiveAudio: true, proactiveVideo: true },
  sessionResumption: {},
  // Fast turn-taking: end the user's turn after ~300 ms of silence.
  realtimeInputConfig: { automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH', silenceDurationMs: 300, prefixPaddingMs: 100 } },
  ...(process.env.LIVE_THINKING_OFF === '0' ? {} : { thinkingConfig: { thinkingLevel: process.env.LIVE_THINKING_LEVEL || 'MINIMAL' } }),
  maxOutputTokens: Number(process.env.LIVE_MAX_OUTPUT_TOKENS || 512),
};


// Voices offered in the picker. Validated here so the token can only lock an allowed voice.
export const VOICES = ['Kore', 'Puck', 'Charon', 'Aoede'];
const DEFAULT_VOICE = VOICES.includes(process.env.VOICE) ? process.env.VOICE : 'Kore';
// Client timing (tap -> first audio, end of speech -> first reply audio). Logged for Cloud Run logs.
app.post('/metrics', (req, res) => {
  const m = req.body || {}; const num = (v) => (Number.isFinite(+v) ? Math.round(+v) : undefined);
  log('[metrics]', JSON.stringify({ event: String(m.event || '').slice(0, 40), ms: num(m.ms), mode: String(m.mode || '').slice(0, 12), ua: String(req.get('user-agent') || '').slice(0, 60) }));
  res.status(204).end();
});

app.get('/voices', (_q, res) => res.json({ voices: VOICES, default: DEFAULT_VOICE }));

app.post('/session', route(async (req) => {
  const now = Date.now();
  const voice = VOICES.includes(req.body?.voice) ? req.body.voice : DEFAULT_VOICE;
  const config = { ...LIVE_CONFIG, speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } };
  const tt = Date.now();
  const token = await client().authTokens.create({
    config: {
      uses: 1,
      expireTime: new Date(now + 30 * 60e3).toISOString(),
      newSessionExpireTime: new Date(now + 60e3).toISOString(),
      liveConnectConstraints: { model: LIVE_MODEL, config },
      httpOptions: { apiVersion: 'v1beta' },
    },
  });
  callLog('studio-auth_tokens', LIVE_MODEL, 200, Date.now() - tt);
  const { responseModalities, speechConfig, thinkingConfig, maxOutputTokens, ...rest } = config;
  return {
    token: token.name,
    voice,
    wsUrl: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained',
    // Same config in raw WebSocket shape; the locked token config wins on any mismatch.
    setup: { model: `models/${LIVE_MODEL}`, generationConfig: { responseModalities, speechConfig, ...(thinkingConfig ? { thinkingConfig } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}) }, ...rest },
  };
}));

// Fallback coaching: one camera frame (+ what the user said) -> one short spoken step.
app.post('/snapshot', route(async (req) => {
  const { image, transcript = '', history = [] } = req.body || {};
  if (!image) throw Object.assign(new Error('image (base64 jpeg) required'), { status: 400 });
  const recent = history.slice(-6).map((h) => `${h.role}: ${h.text}`).join('\n');
  const r = await generate({
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: 'image/jpeg', data: image.replace(/^data:image\/\w+;base64,/, '') } },
        { text: `Conversation so far:\n${recent || '(none)'}\n\nUser just said: "${transcript}"\nThis is the latest camera frame. Reply with the next thing to say out loud. If nothing changed and the user said nothing, set say to "".` },
      ],
    }],
    config: {
      systemInstruction: SYSTEM_PROMPT + SNAPSHOT_NOTE,
      responseMimeType: 'application/json',
      maxOutputTokens: 2048, // includes thinking tokens on some models; caps runaway output
      responseSchema: {
        type: 'OBJECT',
        properties: {
          say: { type: 'STRING' },
          object: { type: 'STRING' },
          fault: { type: 'STRING' },
          new_price_sgd: { type: 'NUMBER' },
          part_size: { type: 'STRING', description: 'Replacement part size as read off the object (e.g. "AA"); omit if not read. Never guess.' },
          fixed: { type: 'BOOLEAN' },
          summary: { type: 'STRING', description: 'Max 12 words. Only when fixed.' },
        },
        required: ['say'],
      },
    },
  }, MODEL_TIMEOUT_MS);
  const raw = (() => { try { return r.text || ''; } catch { return r.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || ''; } })();
  const out = parseJson(raw);
  if (!out || (out.say == null && out.say !== '')) {
    log('snapshot parse fail', r.modelUsed, 'finish=', r.candidates?.[0]?.finishReason, 'chars=', raw.length);
    throw new Error('snapshot reply was not valid JSON');
  }
  return { ...out, model: r.modelUsed };
}));

const JSON_SHAPES = {
  manual: '{"title": string, "url": string, "note": string}',
  part: '{"part": string, "price_sgd": number, "url": string, "new_price_sgd": number, "new_url": string, "note": string}',
};
const TASKS = {
  manual: (o) => `Find the official manual or the best step-by-step repair guide for: ${o}. Prefer the manufacturer or iFixit. Return ONLY JSON ${JSON_SHAPES.manual} with a real working URL you found.`,
  part: (o) => `Find the replacement part needed to fix: ${o}. Prefer a seller that ships to Singapore (Lazada, Shopee, Amazon SG, or the brand store). Also find what it costs to buy the whole item new (new_price_sgd, new_url). Only use a part size or spec if it is stated above as read off the object; never infer it from the model name. If the fault involves batteries and no size is stated as read off the object, the part is the batteries: set part to exactly "AA or AAA battery, check the label", and never name one battery size anywhere, including note. Return ONLY JSON ${JSON_SHAPES.part} with prices in SGD and real URLs you found; use null for anything you could not find.`,
};
const parseJson = (t) => JSON.parse((t || '').match(/\{[\s\S]*\}/)?.[0] || 'null');

// Search links that always work, used when no verified URL came back.
const SEARCH_URL = {
  manual: (q) => `https://www.ifixit.com/Search?query=${encodeURIComponent(q)}`,
  part: (q) => `https://www.lazada.sg/catalog/?q=${encodeURIComponent(q)}`,
};
let groundingBlockedUntil = 0; // this key has hit Search-grounding quota (429); skip it for a while

// Fast card (~seconds): Google Search grounding if the key allows it, else the model's own knowledge
// plus a store/iFixit search link. Labelled so the UI never passes an estimate off as verified.
async function fast(kind, object) {
  if (Date.now() > groundingBlockedUntil) {
    try {
      const r = await generate({ contents: TASKS[kind](object), config: { tools: [{ googleSearch: {} }] } }, 8000); // grounded-only cap; ungrounded fallback keeps MODEL_TIMEOUT_MS
      const out = parseJson(r.text) || {};
      const src = r.candidates?.[0]?.groundingMetadata?.groundingChunks?.find((c) => c.web?.uri)?.web;
      if (!out.url && src) out.url = src.uri;
      return { ...out, via: `${r.modelUsed} + Google Search grounding`, path: 'fallback', verified: true };
    } catch (e) {
      if (/429|RESOURCE_EXHAUSTED/.test(String(e.message))) {
        groundingBlockedUntil = Date.now() + 10 * 60e3;
        log('search grounding quota exhausted on this key; using ungrounded fast cards for 10 min');
      } else log(`grounded ${kind} card failed (${e.message}); using ungrounded estimate for this call`); // e.g. 15s timeout: grounded 3.5-flash takes 12-15s
    }
  }
  const r = await generate({
    contents: `${TASKS[kind](object)} You cannot browse right now: give your best-known answer, a search phrase in "query", and leave url empty if unsure. Return ONLY JSON.`,
    config: { responseMimeType: 'application/json' },
  }, MODEL_TIMEOUT_MS);
  const out = parseJson(r.text) || {};
  const query = out.query || out.part || out.title || object;
  if (!/^https?:\/\//.test(out.url || '')) out.url = SEARCH_URL[kind](query);
  return { ...out, via: `${r.modelUsed} estimate (no live search)`, path: 'fallback', verified: false };
}

// Managed Agent (Antigravity, Interactions API) browses the web in a sandbox. Any error field,
// non-completed status, or missing/unparseable JSON counts as a failure. One retry with backoff on 429.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function managedOnce(kind, object, budgetMs) {
  if (process.env.FORCE_MANAGED_ERROR) throw new Error('forced managed error (test)');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), budgetMs);
  try {
    const tc = Date.now();
    const it = await client().interactions.create(
      { agent: MANAGED_AGENT, environment: 'remote', input: TASKS[kind](object) + ' Use web search. Do not write files.' },
      { signal: ctl.signal },
    ).catch((e) => { callLog('studio-interactions', MANAGED_AGENT, String(e.status || e.message).match(/\d{3}/)?.[0] || e.name, Date.now() - tc); throw e; });
    callLog('studio-interactions', MANAGED_AGENT, it.status || 200, Date.now() - tc);
    if (it.error || it.errors?.length) throw new Error(`managed error: ${JSON.stringify(it.error || it.errors).slice(0, 200)}`);
    if (it.status && it.status !== 'completed') throw new Error(`managed status ${it.status}`);
    const out = parseJson(it.output_text);
    if (!out || out.error || !(out.url || out.title || out.part)) throw new Error('managed output empty or unparseable');
    return { ...out, via: `Gemini Managed Agent (${MANAGED_AGENT})`, path: 'managed', verified: true };
  } catch (e) {
    if (ctl.signal.aborted) throw new Error(`managed timeout after ${budgetMs}ms`);
    throw e;
  } finally { clearTimeout(timer); }
}
async function managed(kind, object, deadline) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline - Date.now();
    if (left < 2000) throw new Error('managed budget exhausted');
    try { return await managedOnce(kind, object, left); }
    catch (e) {
      const is429 = /429|RESOURCE_EXHAUSTED|quota/i.test(String(e.message));
      if (!is429 || attempt === 1) throw e;
      const wait = Math.min(3000, deadline - Date.now() - 2000);
      log(`agent ${kind}: managed 429, retrying in ${wait}ms`);
      if (wait > 0) await sleep(wait);
    }
  }
}

const settle = (p) => p.then((v) => v, (e) => ({ error: e.message, path: 'fallback' }));

// Two background agents (manual + part).
//  mode=fast: grounded/estimate cards in seconds, both in parallel (path: 'fallback').
//  mode=managed: Managed Agents one after the other inside one MANAGED_TIMEOUT_MS budget; each card that
//  fails or runs out of budget falls back to the fast path. The page calls both and upgrades the cards.
app.post('/agents', route(async (req) => {
  const object = String(req.body?.object || '').slice(0, 300);
  if (!object) throw Object.assign(new Error('object required'), { status: 400 });
  const mode = req.body?.mode === 'managed' ? 'managed' : 'fast';
  // One lookup per object per day: identical/in-flight requests share the same promise.
  const key = `${mode}:${object.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
  const hit = agentCache.get(key);
  if (hit && hit.until > Date.now()) { log(`agents [${mode}] cache hit "${key}"`); return hit.promise; }
  const promise = runAgents(object, mode);
  agentCache.set(key, { promise, until: Date.now() + 24 * 3600e3 });
  promise.then((r) => { if (['manual', 'part'].every((k) => r[k]?.error)) agentCache.delete(key); }, () => agentCache.delete(key));
  return promise;
}));

const agentCache = new Map();
async function runAgents(object, mode) {
  const t0 = Date.now();
  const result = { object };
  if (mode === 'fast') {
    [result.manual, result.part] = await Promise.all(['manual', 'part'].map((k) => settle(fast(k, object))));
  } else {
    const deadline = t0 + MANAGED_TIMEOUT_MS;
    for (const k of ['manual', 'part']) {
      try { result[k] = await managed(k, object, deadline); }
      catch (e) { log(`agent ${k}: managed failed (${e.message}); falling back`); result[k] = await settle(fast(k, object)); }
    }
  }
  for (const k of ['manual', 'part']) log(`agent ${k} [${mode}] path=${result[k].path} ${result[k].error ? 'ERROR ' + result[k].error : 'via=' + result[k].via}`);
  log(`agents [${mode}] total ${Date.now() - t0}ms`);
  return result;
}

app.listen(PORT, () => log(`Unbreak listening on :${PORT} (prompt=${SYSTEM_PROMPT.length} chars, voice=${DEFAULT_VOICE}, live=${LIVE_MODEL}, flash=${FLASH_MODEL}, key=${apiKey() ? 'set' : 'MISSING'})`));
