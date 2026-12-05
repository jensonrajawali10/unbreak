# Unbreak

**▶ Try it live (open on your phone):** https://unbreak-802161411368.asia-southeast1.run.app

**🎬 Demo video (65s):** https://github.com/jensonrajawali10/unbreak/releases/download/demo-v9/unbreak-demo-v10.mp4

Point your phone camera at something broken (or something you're setting up) and a live Gemini voice coach walks you through it, one step at a time, correcting your hands as you go. While you work, two Gemini Managed Agents find the repair manual and the replacement part with a price in SGD.

Built for Google's **Just Build Lah! Gemini 4** hackathon, Singapore, 5 Dec 2026.


## How it works

```mermaid
flowchart LR
  P[Phone browser<br/>camera + mic] -- POST /session --> S[Express on Cloud Run]
  S -- ephemeral token, 1 use, locked to model + prompt --> P
  P <-- audio + video frames / voice --> L[Gemini 4 Live]
  L -- report_object tool call --> P
  P -- POST /agents --> S
  S --> M1[Managed Agent: manual finder]
  S --> M2[Managed Agent: part + SGD price]
  M1 & M2 -. timeout/fail .-> F[Gemini 4 Hydrogen + Search grounding]
  S -- cards --> P
  L -- mark_fixed --> P
```

- **Gemini 4 Live** (`gemini-4-live`) sees the camera and talks. It calls `report_object` once it knows what it's looking at and `mark_fixed` when you're done.
- **Gemini Managed Agents** (`antigravity-preview-09-2026`) run the manual and part searches in the background, so the voice coach is never interrupted. If an agent fails or times out, the server falls back to `gemini-4-hydrogen` with Google Search grounding, and each card says which path produced it.
- **Snapshot mode** (`/snapshot`): if live streaming isn't available, the page sends one frame every few seconds instead.
- **Security:** the API key lives only in a Cloud Run env var. The browser gets a single-use, short-lived token locked to the Live model and the system prompt.

## How we checked it works

`./smoke.sh [URL]` hits the deployed service and checks the page, that the server has its key, that `/session` mints a token without leaking the key, and that `/agents` returns a manual and a part in both fast and managed modes.

## Run locally

```bash
npm ci
GEMINI_API_KEY=... npm start   # http://localhost:8080
```

## Deploy

```bash
./deploy.sh   # gcloud run deploy --source . to asia-southeast1
```

MIT licensed.
