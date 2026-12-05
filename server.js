// Unbreak server: serves the phone UI, mints Live API ephemeral tokens,
// runs snapshot-mode coaching and the background "manual" + "part" agents.
import express from 'express';
import { GoogleGenAI } from '@google/genai';
import { readFileSync } from 'node:fs';

const PORT = process.env.PORT || 8080;
const LIVE_MODEL = process.env.LIVE_MODEL || 'gemini-4-live';
const FLASH_MODEL = process.env.FLASH_MODEL || 'gemini-4-hydrogen';
const MANAGED_AGENT = process.env.MANAGED_AGENT || 'antigravity-preview-09-2026';
const MANAGED_TIMEOUT_MS = Number(process.env.MANAGED_TIMEOUT_MS || 40000);
// Tried in order when a model is overloaded (503) or out of quota (429).
const FALLBACK_MODELS = [FLASH_MODEL, ...(process.env.FALLBACK_MODELS || 'gemini-3.8-flash,gemini-3.5-flash').split(',')];

export const SYSTEM_PROMPT = `You are Unbreak, a calm repair coach watching through the user's camera.
First name the object and the likely fault in one sentence, and in the same turn call the report_object tool (if you cannot see the object clearly yet, ask the user to point the camera at it). Then give ONE step at a time, under 12 words each.
Watch their hands and correct them immediately ("stop", "other side", "a quarter turn more"). Never give a list.
Call report_object exactly once, as soon as you can name the object, with the make/model (or best description), the fault, and a rough price in SGD to buy a new one. Never read tool calls or prices aloud.
When they say "fixed" (or it is clearly fixed), congratulate them in one line and call the mark_fixed tool with a one-line summary of what was fixed.`;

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
          fault: { type: 'STRING', description: 'Likely fault, e.g. "chain slipped off rear sprocket"' },
          new_price_sgd: { type: 'NUMBER', description: 'Rough price in SGD to buy a new one of this object' },
        },
        required: ['object', 'fault'],
      },
    },
    {
      name: 'mark_fixed',
      description: 'Call when the user has fixed the object.',
      parameters: {
        type: 'OBJECT',
        properties: { summary: { type: 'STRING', description: 'One line: what was fixed' } },
        required: ['summary'],
      },
    },
  ],
}];

const app = express();
app.use(express.json({ limit: '8mb' }));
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
  if (!ai) ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1beta' } });
  return ai;
}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const route = (fn) => async (req, res) => {
  const t0 = Date.now();
  try { res.json(await fn(req)); log(req.method, req.path, 'ok', Date.now() - t0 + 'ms'); }
  catch (e) { log(req.method, req.path, 'ERROR', e.message); res.status(e.status || 500).json({ error: e.message }); }
};

// One model attempt is capped at timeoutMs; an overloaded model hangs rather than erroring.
async function generate(params, timeoutMs = 20000) {
  let last;
  for (const model of FALLBACK_MODELS) {
    try {
      const config = { ...params.config, abortSignal: AbortSignal.timeout(timeoutMs) };
      const r = await client().models.generateContent({ ...params, config, model });
      r.modelUsed = model; return r;
    }
    catch (e) {
      last = e;
      if (!/\b(429|500|503)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|high demand|abort|timeout/i.test(String(e.message))) throw e;
      log(`model ${model} unavailable (${String(e.message).match(/"code":\s*(\d+)/)?.[1] || 'err'}), trying next`);
    }
  }
  throw last;
}

app.get('/healthz', (_q, res) => res.json({ ok: true, key: !!apiKey(), liveModel: LIVE_MODEL, flashModel: FLASH_MODEL }));

// The Live session config lives on the server. The token is locked to it, so a leaked
// token can only run Unbreak's coach on LIVE_MODEL, once, for at most 30 minutes.
const LIVE_CONFIG = {
  responseModalities: ['AUDIO'],
  systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
  tools: TOOLS,
  inputAudioTranscription: {},
  outputAudioTranscription: {},
  proactivity: { proactiveAudio: true, proactiveVideo: true },
};

app.post('/session', route(async () => {
  const now = Date.now();
  const token = await client().authTokens.create({
    config: {
      uses: 1,
      expireTime: new Date(now + 30 * 60e3).toISOString(),
      newSessionExpireTime: new Date(now + 60e3).toISOString(),
      liveConnectConstraints: { model: LIVE_MODEL, config: LIVE_CONFIG },
      httpOptions: { apiVersion: 'v1beta' },
    },
  });
  const { responseModalities, ...rest } = LIVE_CONFIG;
  return {
    token: token.name,
    wsUrl: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained',
    // Same config in raw WebSocket shape; the locked token config wins on any mismatch.
    setup: { model: `models/${LIVE_MODEL}`, generationConfig: { responseModalities }, ...rest },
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
      responseSchema: {
        type: 'OBJECT',
        properties: {
          say: { type: 'STRING' },
          object: { type: 'STRING' },
          fault: { type: 'STRING' },
          new_price_sgd: { type: 'NUMBER' },
          fixed: { type: 'BOOLEAN' },
          summary: { type: 'STRING' },
        },
        required: ['say'],
      },
    },
  }, 12000);
  return { ...JSON.parse(r.text), model: r.modelUsed };
}));

const JSON_SHAPES = {
  manual: '{"title": string, "url": string, "note": string}',
  part: '{"part": string, "price_sgd": number, "url": string, "note": string}',
};
const TASKS = {
  manual: (o) => `Find the official manual or the best step-by-step repair guide for: ${o}. Prefer the manufacturer or iFixit. Return ONLY JSON ${JSON_SHAPES.manual} with a real working URL you found.`,
  part: (o) => `Find the replacement part needed to fix: ${o}. Prefer a seller that ships to Singapore (Lazada, Shopee, Amazon SG, or the brand store). Return ONLY JSON ${JSON_SHAPES.part} with the price in SGD and a real buy URL you found.`,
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
      const r = await generate({ contents: TASKS[kind](object), config: { tools: [{ googleSearch: {} }] } });
      const out = parseJson(r.text) || {};
      const src = r.candidates?.[0]?.groundingMetadata?.groundingChunks?.find((c) => c.web?.uri)?.web;
      if (!out.url && src) out.url = src.uri;
      return { ...out, via: `${r.modelUsed} + Google Search grounding`, path: 'fallback', verified: true };
    } catch (e) {
      if (!/429|RESOURCE_EXHAUSTED/.test(String(e.message))) throw e;
      groundingBlockedUntil = Date.now() + 10 * 60e3;
      log('search grounding quota exhausted on this key; using ungrounded fast cards for 10 min');
    }
  }
  const r = await generate({
    contents: `${TASKS[kind](object)} You cannot browse right now: give your best-known answer, a search phrase in "query", and leave url empty if unsure. Return ONLY JSON.`,
    config: { responseMimeType: 'application/json' },
  });
  const out = parseJson(r.text) || {};
  const query = out.query || out.part || out.title || object;
  if (!/^https?:\/\//.test(out.url || '')) out.url = SEARCH_URL[kind](query);
  return { ...out, via: `${r.modelUsed} estimate (no live search)`, path: 'fallback', verified: false };
}

// Verified card (~60s): a Gemini Managed Agent (Antigravity, Interactions API) browses the web in a sandbox.
async function managed(kind, object) {
  const call = client().interactions.create({
    agent: MANAGED_AGENT,
    environment: 'remote',
    input: TASKS[kind](object) + ' Use web search. Do not write files.',
  });
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('managed agent timeout')), MANAGED_TIMEOUT_MS));
  const it = await Promise.race([call, timeout]);
  const out = parseJson(it.output_text);
  if (!out) throw new Error('managed agent returned no JSON');
  return { ...out, via: `Verified by Gemini Managed Agent (${MANAGED_AGENT})`, path: 'managed', verified: true };
}

// mode=managed: Managed Agent first; on error or timeout fall back to grounded/estimate (path: 'fallback').
// mode=fast: straight to the fallback path, so the page gets a card in seconds while the agent works.
async function runAgent(kind, object, mode) {
  const t0 = Date.now();
  let out;
  if (mode === 'managed') {
    try { out = await managed(kind, object); }
    catch (e) { log(`agent ${kind}: managed failed after ${Date.now() - t0}ms (${e.message}); falling back`); }
  }
  out ||= await fast(kind, object);
  log(`agent ${kind} [${mode}] path=${out.path} ${Date.now() - t0}ms via=${out.via}`);
  return out;
}

// Two background agents in parallel (manual + part). mode=fast returns in seconds; mode=managed
// runs Managed Agents (~1 min). The page calls both and upgrades the cards when the verified ones land.
app.post('/agents', route(async (req) => {
  const object = String(req.body?.object || '').slice(0, 300);
  if (!object) throw Object.assign(new Error('object required'), { status: 400 });
  const mode = req.body?.mode === 'managed' ? 'managed' : 'fast';
  const settle = (p) => p.then((v) => v, (e) => ({ error: e.message }));
  const [manual, part] = await Promise.all(['manual', 'part'].map((k) => settle(runAgent(k, object, mode))));
  return { object, manual, part };
}));

app.listen(PORT, () => log(`Unbreak listening on :${PORT} (live=${LIVE_MODEL}, flash=${FLASH_MODEL}, key=${apiKey() ? 'set' : 'MISSING'})`));
