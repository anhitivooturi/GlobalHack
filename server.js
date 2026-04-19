require("dotenv").config();

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");
const twilio = require("twilio");

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: "2mb" }));

const featureLogs = {
  openhouse: [],
  voicelisting: [],
  driving: [],
  pocketcard: [],
  listener: []
};

const runtimeState = {
  liveMode: false,
  isListening: false,
  listenerChunks: []
};

const REQUIRED_ENV_VARS = [
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_VOICE_ID",
  "CLOUDFLARE_R2_BUCKET",
  "CLOUDFLARE_R2_ACCESS_KEY",
  "CLOUDFLARE_R2_SECRET",
  "CLOUDFLARE_R2_ENDPOINT",
  "CLOUDFLARE_R2_PUBLIC_DOMAIN",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_NUMBER",
  "DEMO_PHONE_NUMBER"
];

function getMissingEnvVars() {
  return REQUIRED_ENV_VARS.filter((name) => !process.env[name]);
}

const r2Client = new S3Client({
  endpoint: process.env.CLOUDFLARE_R2_ENDPOINT,
  region: "auto",
  credentials: {
    accessKeyId: process.env.CLOUDFLARE_R2_ACCESS_KEY || "",
    secretAccessKey: process.env.CLOUDFLARE_R2_SECRET || ""
  }
});

const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID || "",
  process.env.TWILIO_AUTH_TOKEN || ""
);

function addFeatureLog(feature, message, audioUrl) {
  const entry = {
    time: new Date().toISOString(),
    message,
    audioUrl: audioUrl || null
  };
  featureLogs[feature] = [entry, ...(featureLogs[feature] || [])].slice(0, 20);
  return entry;
}

function buildOpenHouseText(payload) {
  const agentName = payload.agentName || "James";
  const leadName = payload.leadName || "your buyer";
  const address = payload.address || "the property";
  const price = payload.propertyPrice || "";
  const dwellMinutes = payload.dwellMinutes || 0;

  return `Hey ${agentName}, I've switched you to Live Mode for ${address}${price ? ` listed at ${price}` : ""}. ${leadName} has been on site for ${dwellMinutes} minutes. I'm watching activity and will surface key follow-up prompts.`;
}

function buildVoiceListingText(payload) {
  return `Voice Listing for ${payload.address || "listing"}: ${payload.transcribedText || "No transcript provided."}`;
}

async function fetchT1DrivingBriefing(payload) {
  if (payload.t1BriefingText && typeof payload.t1BriefingText === "string") {
    return payload.t1BriefingText;
  }

  if (!process.env.T1_BRIEFING_ENDPOINT) {
    return null;
  }

  try {
    const t1Response = await axios.post(
      process.env.T1_BRIEFING_ENDPOINT,
      {
        feature: "driving",
        context: payload
      },
      {
        timeout: 15000,
        headers: { "Content-Type": "application/json" }
      }
    );

    return (
      t1Response.data?.briefingText ||
      t1Response.data?.text ||
      t1Response.data?.message ||
      null
    );
  } catch (_error) {
    return null;
  }
}

async function buildDrivingText(payload) {
  const t1Text = await fetchT1DrivingBriefing(payload);
  if (t1Text) {
    return t1Text;
  }

  const agentName = payload.agentName || "James";
  const leadName = payload.leadName || "your buyer";
  const address = payload.address || "847 Elm Drive, Austin";
  const price = payload.propertyPrice || "$689,000";
  return `Drive Briefing for ${agentName}. Next stop is ${address}, listed at ${price}. ${leadName} asked about school ratings, utility averages, and renovation timeline. Keep first talking points focused on neighborhood comps and monthly payment scenarios.`;
}

function buildPocketCardText(payload) {
  return `Pocket Card pin sent at latitude ${payload.lat}, longitude ${payload.lng}.`;
}

function buildListenerFollowupDraft(payload) {
  const agentName = payload.agentName || "James";
  const leadName = payload.leadName || "the buyer";
  const address = payload.address || "the property";
  const price = payload.propertyPrice || "";
  const chunkSummary = payload.listenerTranscriptSummary || "During the showing, the buyer asked about school district quality and typical utility costs.";

  return `Hi ${agentName}, here is your post-showing follow-up draft for ${leadName} after ${address}${price ? ` at ${price}` : ""}. Draft: Great touring with you today. I'll send district reports, utility estimates, and comparable homes nearby before tomorrow afternoon. ${chunkSummary}`;
}

async function buildTriggerText(feature, payload) {
  if (feature === "openhouse") {
    return buildOpenHouseText(payload);
  }

  if (feature === "voicelisting") {
    return buildVoiceListingText(payload);
  }

  if (feature === "driving") {
    return buildDrivingText(payload);
  }

  if (feature === "pocketcard") {
    return buildPocketCardText(payload);
  }

  if (feature === "listener") {
    if (payload.action === "start") {
      return "Passive listener started.";
    }
    if (payload.action === "chunk") {
      return `Conversation chunk captured: ${payload.transcriptChunk || "(empty chunk)"}`;
    }
    return buildListenerFollowupDraft(payload);
  }

  return "Feature trigger received.";
}

async function synthesizeAndSend({ text, feature }) {
  const missingEnvVars = getMissingEnvVars();

  if (missingEnvVars.length > 0) {
    return {
      simulated: true,
      reason: "Missing required environment variables",
      missingEnvVars,
      audioUrl: null
    };
  }

  const timestamp = Date.now();
  const normalizedFeature = String(feature)
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .slice(0, 40);
  const key = `audio/${timestamp}-${normalizedFeature || "general"}.mp3`;

  const elevenLabsUrl = `https://api.elevenlabs.io/v1/text-to-speech/${process.env.ELEVENLABS_VOICE_ID}`;

  const ttsResponse = await axios.post(
    elevenLabsUrl,
    {
      text,
      model_id: "eleven_multilingual_v2",
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75
      }
    },
    {
      headers: {
        "xi-api-key": process.env.ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        Accept: "audio/mpeg"
      },
      responseType: "arraybuffer",
      timeout: 45000
    }
  );

  const audioBuffer = Buffer.from(ttsResponse.data);

  await r2Client.send(
    new PutObjectCommand({
      Bucket: process.env.CLOUDFLARE_R2_BUCKET,
      Key: key,
      Body: audioBuffer,
      ContentType: "audio/mpeg",
      ACL: "public-read"
    })
  );

  const publicDomain = process.env.CLOUDFLARE_R2_PUBLIC_DOMAIN.replace(/^https?:\/\//, "");
  const publicUrl = `https://${publicDomain}/${key}`;

  await twilioClient.messages.create({
    from: `whatsapp:${process.env.TWILIO_WHATSAPP_NUMBER}`,
    to: `whatsapp:${process.env.DEMO_PHONE_NUMBER}`,
    mediaUrl: [publicUrl]
  });

  return {
    simulated: false,
    audioUrl: publicUrl,
    reason: null,
    missingEnvVars: []
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "audio-synthesis-server" });
});

app.get("/status", (_req, res) => {
  res.json({
    liveMode: runtimeState.liveMode,
    isListening: runtimeState.isListening,
    logs: featureLogs
  });
});

async function handleFeatureTrigger(req, res, feature, payload) {
  try {
    const text = await buildTriggerText(feature, payload);

    const synthResult = await synthesizeAndSend({ text, feature });

    const entry = addFeatureLog(feature, text, synthResult.audioUrl);

    return res.json({
      success: true,
      feature,
      simulated: synthResult.simulated,
      message: synthResult.simulated
        ? "Trigger accepted in simulation mode (missing provider credentials)."
        : "Trigger accepted and WhatsApp media sent.",
      whatsappMessage: entry.message,
      audioUrl: synthResult.audioUrl,
      missingEnvVars: synthResult.missingEnvVars,
      logEntry: entry
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Failed to process trigger",
      details: error.response?.data || error.message
    });
  }
}

app.post("/trigger/openhouse", async (req, res) => {
  runtimeState.liveMode = true;
  return handleFeatureTrigger(req, res, "openhouse", req.body || {});
});

app.post("/trigger/voicelisting", async (req, res) => {
  return handleFeatureTrigger(req, res, "voicelisting", req.body || {});
});

app.post("/trigger/driving", async (req, res) => {
  return handleFeatureTrigger(req, res, "driving", req.body || {});
});

app.post("/trigger/pocketcard", async (req, res) => {
  return handleFeatureTrigger(req, res, "pocketcard", req.body || {});
});

app.post("/trigger/listener", async (req, res) => {
  const payload = req.body || {};
  const action = payload.action;

  if (!action || !["start", "chunk", "stop"].includes(action)) {
    return res.status(400).json({
      success: false,
      error: "Invalid listener action. Use start, chunk, or stop."
    });
  }

  if (action === "start") {
    runtimeState.isListening = true;
    runtimeState.listenerChunks = [];
  }

  if (action === "chunk") {
    if (payload.transcriptChunk) {
      runtimeState.listenerChunks.push(payload.transcriptChunk);
    }
  }

  if (action === "stop") {
    runtimeState.isListening = false;
    payload.listenerTranscriptSummary = runtimeState.listenerChunks.join(" ");
    runtimeState.listenerChunks = [];
  }

  return handleFeatureTrigger(req, res, "listener", payload);
});

app.post("/synthesize", async (req, res) => {
  const { text, feature = "general" } = req.body || {};

  if (!text || typeof text !== "string") {
    return res.status(400).json({
      success: false,
      error: "'text' is required and must be a string"
    });
  }

  try {
    const synthResult = await synthesizeAndSend({ text, feature });

    if (synthResult.simulated) {
      return res.status(500).json({
        success: false,
        error: "Missing required environment variables",
        missingEnvVars: synthResult.missingEnvVars
      });
    }

    return res.json({ success: true, audioUrl: synthResult.audioUrl });
  } catch (error) {
    const status = error.response?.status;
    const details = error.response?.data
      ? Buffer.isBuffer(error.response.data)
        ? error.response.data.toString("utf-8")
        : error.response.data
      : error.message;

    return res.status(500).json({
      success: false,
      error: "Failed to synthesize and send audio",
      status,
      details
    });
  }
});

app.listen(PORT, () => {
  console.log(`Audio synthesis server listening on http://localhost:${PORT}`);
});
