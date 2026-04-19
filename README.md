# WhatsApp AI Field Assistant Demo

This repo now combines both teammate tracks:

- A React + Vite simulator UI in `client/`
- A merged Express backend in `server.js`
- Gemini for text generation
- OpenAI Whisper for voice transcription
- ElevenLabs + Cloudflare R2 + Twilio for WhatsApp audio delivery
- Optional Supabase-backed demo CRM profiles, tasks, and leads

## Backend Capabilities

`server.js` exposes:

- `POST /trigger/:feature` for demo simulation flows
- `POST /webhook` for Twilio WhatsApp inbound text, audio, and location
- `POST /synthesize` for ElevenLabs -> R2 -> Twilio audio delivery
- `GET /status` for shared state plus recent per-feature logs
- `GET /health`
- `GET /health/details`
- `GET /demo/profiles` for demo CRM agent profiles
- `POST /demo/profiles/select` to switch the active demo agent

Implemented feature flows:

1. Open House Live Mode
2. Voice Listing Description
3. Driving Briefing
4. Pocket Card
5. Passive Listener

## Required Environment Variables

Create `.env` in the repo root from `.env.example`.

Core AI and WhatsApp:

```bash
PORT=3001
AI_PROVIDER=gemini
GEMINI_API_KEY=
GEMINI_MODEL=gemini-2.5-flash
VERTEX_PROJECT_ID=
VERTEX_LOCATION=global
VERTEX_MODEL=gemini-2.5-flash
OPENAI_API_KEY=
SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_WHATSAPP_NUMBER=
DEMO_PHONE_NUMBER=
T1_BRIEFING_ENDPOINT=
```

AI modes:

- `AI_PROVIDER=gemini` uses the direct Gemini API with `GEMINI_API_KEY`
- `AI_PROVIDER=vertex` uses Vertex AI through Google Cloud ADC with:
  - `VERTEX_PROJECT_ID`
  - `VERTEX_LOCATION`
  - `VERTEX_MODEL`

For Vertex mode, authenticate with Application Default Credentials:

```bash
gcloud config set project YOUR_PROJECT_ID
gcloud services enable aiplatform.googleapis.com
gcloud auth application-default login
gcloud auth application-default set-quota-project YOUR_PROJECT_ID
```

Audio delivery:

```bash
ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID=
CLOUDFLARE_R2_BUCKET=
CLOUDFLARE_R2_ACCESS_KEY=
CLOUDFLARE_R2_SECRET=
CLOUDFLARE_R2_ENDPOINT=
CLOUDFLARE_R2_PUBLIC_DOMAIN=
```

`CLOUDFLARE_R2_PUBLIC_DOMAIN` is optional. If you leave it blank, the backend
now generates a signed R2 download URL for Twilio automatically. If you do set
it, it must be a real public bucket domain such as an `r2.dev` URL or a custom
domain, not the `r2.cloudflarestorage.com` API endpoint.

Supabase demo CRM:

- If `SUPABASE_URL` plus `SUPABASE_SERVICE_ROLE_KEY` or `SUPABASE_ANON_KEY` are set,
  the app reads demo agent profiles, tasks, and leads from Supabase.
- If Supabase is not configured, the app falls back to local mock demo data.
- This is useful for judge demos because you can say the same integration point
  would connect to Lofty CRM in production.

Seed the demo tables with:

```bash
supabase/demo_seed.sql
```

For the client, create `client/.env` from `client/.env.example`:

```bash
VITE_BACKEND_URL=http://localhost:3001
```

## Run The App

Install dependencies:

```bash
npm install
npm run client:install
```

Start backend only:

```bash
npm start
```

Start backend and simulator UI together:

```bash
npm run dev
```

Services:

- Backend: `http://localhost:3001`
- React simulator: default Vite URL, usually `http://localhost:5173`

Health endpoints:

- `GET /health` returns basic service status plus the active AI runtime mode
- `GET /health/details` returns the active AI mode, model, and Vertex settings

Demo CRM endpoints:

- `GET /demo/profiles` returns the available demo agent profiles and the active data source
- `POST /demo/profiles/select` switches the active agent profile used by the driving briefing

## What `/synthesize` Does

Request body:

```json
{
  "text": "Your text to speak",
  "feature": "openhouse"
}
```

Flow:

1. Sends text to ElevenLabs TTS
2. Uploads the MP3 to Cloudflare R2
3. Builds a Twilio-accessible audio URL using either:
   - your public R2 domain, or
   - a signed R2 download URL
4. Sends the audio to WhatsApp through Twilio
5. Returns the audio URL

## React Simulator

The UI in `client/src/App.jsx` includes all five feature cards and polls `GET /status` every 3 seconds for:

- `liveMode`
- `isListening`

It also includes:

- a shared device location control for all location-based features
- a demo agent profile switcher
- a data source badge showing whether the CRM context came from Supabase or local fallback

Each feature also writes a recent activity log in the backend response so the UI can show what happened.
