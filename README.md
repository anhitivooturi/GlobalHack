# WhatsApp AI Field Assistant Demo

This repository contains:

- An Express audio synthesis server in `server.js` (port `3001`)
- A React + Vite demo simulator UI in `client/`

## 1. What The Audio Server Does

`POST /synthesize`

Request body:

```json
{
  "text": "Your text to speak",
  "feature": "openhouse"
}
```

Flow:

1. Sends `text` to ElevenLabs TTS using `eleven_multilingual_v2`
2. Receives MP3 audio buffer
3. Uploads MP3 to Cloudflare R2 via AWS S3-compatible SDK
4. Builds public URL: `https://{CLOUDFLARE_R2_PUBLIC_DOMAIN}/audio/{timestamp}-{feature}.mp3`
5. Sends WhatsApp media message through Twilio to `DEMO_PHONE_NUMBER`
6. Returns:

```json
{
  "success": true,
  "audioUrl": "https://.../audio/...mp3"
}
```

## 2. Required Environment Variables

Create `.env` in repo root using `.env.example`:

```bash
PORT=3001
ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID=
CLOUDFLARE_R2_BUCKET=
CLOUDFLARE_R2_ACCESS_KEY=
CLOUDFLARE_R2_SECRET=
CLOUDFLARE_R2_ENDPOINT=
CLOUDFLARE_R2_PUBLIC_DOMAIN=
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_WHATSAPP_NUMBER=
DEMO_PHONE_NUMBER=
```

For the client, create `client/.env` from `client/.env.example`:

```bash
VITE_BACKEND_URL=http://localhost:3001
```

## 3. How To Get ElevenLabs Voice ID

1. Sign in to ElevenLabs.
2. Go to **Voices**.
3. Pick or create a voice.
4. Open the voice details page.
5. Copy the `voice_id` value and put it into `ELEVENLABS_VOICE_ID`.

You can also find it via ElevenLabs API docs and list voices endpoint if needed.

## 4. Cloudflare R2 Public Bucket Setup

1. In Cloudflare dashboard, open **R2**.
2. Create bucket (set name for `CLOUDFLARE_R2_BUCKET`).
3. Create an API token with read/write bucket access.
4. Set `CLOUDFLARE_R2_ACCESS_KEY` and `CLOUDFLARE_R2_SECRET` from token credentials.
5. Copy S3 endpoint and set `CLOUDFLARE_R2_ENDPOINT` (example: `https://<accountid>.r2.cloudflarestorage.com`).
6. Enable public access for objects in the bucket, or attach a public bucket policy.
7. Set custom public domain (or R2 public domain) and put host in `CLOUDFLARE_R2_PUBLIC_DOMAIN` (without protocol).

## 5. Run Both Servers Together

Install dependencies:

```bash
npm install
npm run client:install
```

Start both Node server and Vite client concurrently:

```bash
npm run dev
```

Services:

- Audio server: `http://localhost:3001`
- React simulator: default Vite URL (usually `http://localhost:5173`)

## 6. React Demo Simulator Features

The UI in `client/src/App.jsx` includes all 5 requested cards:

1. Open House Live Mode
2. Voice Listing
3. Driving Briefing
4. Pocket Card
5. Passive Listener

Each card has trigger controls and a per-card live log. Top header displays:

- Agent: James Rivera
- Phone: Demo: +1 (512) 555-0192
- Status indicators `liveMode` and `isListening`, polled from `GET /status` every 3 seconds using `VITE_BACKEND_URL`.
