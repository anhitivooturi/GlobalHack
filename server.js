require("dotenv").config();

// Some local environments inject a dead loopback proxy like 127.0.0.1:9,
// which breaks Twilio, Gemini, OpenAI, and ElevenLabs requests.
for (const proxyKey of [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
]) {
  const proxyValue = process.env[proxyKey];
  if (
    proxyValue &&
    /^http:\/\/(?:127\.0\.0\.1|localhost):9\/?$/i.test(proxyValue)
  ) {
    delete process.env[proxyKey];
  }
}

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const twilio = require("twilio");
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { GoogleGenAI } = require("@google/genai");
const OpenAI = require("openai");

const state = require("./state");
const { mlsListings } = require("./mockData");
const { getDemoProfiles, getProfileContext } = require("./dataLayer");

const app = express();
const port = Number(process.env.PORT) || 3001;
const aiProvider = (process.env.AI_PROVIDER || "gemini").toLowerCase();
const vertexProjectId =
  process.env.VERTEX_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || "";
const vertexLocation =
  process.env.VERTEX_LOCATION || process.env.GOOGLE_CLOUD_LOCATION || "global";
const aiModel =
  process.env.VERTEX_MODEL ||
  process.env.GEMINI_MODEL ||
  "gemini-2.5-flash";

const featureLogs = {
  openhouse: [],
  voicelisting: [],
  driving: [],
  pocketcard: [],
  listener: [],
};

const synthRequiredEnvVars = [
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_VOICE_ID",
  "CLOUDFLARE_R2_BUCKET",
  "CLOUDFLARE_R2_ACCESS_KEY",
  "CLOUDFLARE_R2_SECRET",
  "CLOUDFLARE_R2_ENDPOINT",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_NUMBER",
  "DEMO_PHONE_NUMBER",
];

const twilioClient =
  process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN
    ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
    : null;

const genAiConfig =
  aiProvider === "vertex"
    ? vertexProjectId
      ? {
          vertexai: true,
          project: vertexProjectId,
          location: vertexLocation,
        }
      : null
    : process.env.GEMINI_API_KEY
      ? { apiKey: process.env.GEMINI_API_KEY }
      : null;

const gemini = genAiConfig ? new GoogleGenAI(genAiConfig) : null;

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

const r2Client = new S3Client({
  endpoint: process.env.CLOUDFLARE_R2_ENDPOINT,
  region: "auto",
  credentials: {
    accessKeyId: process.env.CLOUDFLARE_R2_ACCESS_KEY || "",
    secretAccessKey: process.env.CLOUDFLARE_R2_SECRET || "",
  },
});

app.use(cors());
app.use(
  express.urlencoded({
    extended: true,
  })
);
app.use(express.json({ limit: "2mb" }));

function requireEnv(name) {
  if (!process.env[name]) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
}

function ensureAiClientsConfigured() {
  requireEnv("TWILIO_ACCOUNT_SID");
  requireEnv("TWILIO_AUTH_TOKEN");
  requireEnv("TWILIO_WHATSAPP_NUMBER");
  if (aiProvider === "vertex") {
    if (!vertexProjectId) {
      throw new Error(
        "Vertex AI mode requires VERTEX_PROJECT_ID or GOOGLE_CLOUD_PROJECT."
      );
    }
  } else {
    requireEnv("GEMINI_API_KEY");
  }
  requireEnv("OPENAI_API_KEY");
}

function getMissingSynthesisEnvVars() {
  return synthRequiredEnvVars.filter((name) => !process.env[name]);
}

function normalizePhoneNumber(phone) {
  if (!phone) {
    return null;
  }

  return phone.startsWith("whatsapp:") ? phone : `whatsapp:${phone}`;
}

function toCurrency(value) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(value);
}

function addFeatureLog(feature, message, audioUrl) {
  const entry = {
    time: new Date().toISOString(),
    message,
    audioUrl: audioUrl || null,
  };

  featureLogs[feature] = [entry, ...(featureLogs[feature] || [])].slice(0, 20);
  return entry;
}

function isR2StorageApiHost(hostname) {
  return /(^|\.)r2\.cloudflarestorage\.com$/i.test(hostname || "");
}

function buildPublicObjectUrl(baseUrlOrHost, key) {
  const normalizedBase = /^https?:\/\//i.test(baseUrlOrHost)
    ? baseUrlOrHost
    : `https://${baseUrlOrHost}`;
  const url = new URL(normalizedBase);

  if (isR2StorageApiHost(url.hostname)) {
    return null;
  }

  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/${key}`.replace(/\/{2,}/g, "/");
  url.search = "";
  url.hash = "";
  return url.toString();
}

function getAiRuntimeInfo() {
  const runtimeMode = aiProvider === "vertex" ? "vertex" : "gemini-api";
  const authStatus =
    aiProvider === "vertex"
      ? vertexProjectId
        ? "configured"
        : "missing-project"
      : process.env.GEMINI_API_KEY
        ? "configured"
        : "missing-api-key";

  return {
    runtimeMode,
    aiProvider,
    model: aiModel,
    authStatus,
    ...(aiProvider === "vertex"
      ? {
          vertexProjectId,
          vertexLocation,
        }
      : {}),
  };
}

async function sendWhatsAppMessage(to, body) {
  if (!twilioClient) {
    throw new Error("Twilio client is not configured.");
  }

  return twilioClient.messages.create({
    body,
    from: normalizePhoneNumber(process.env.TWILIO_WHATSAPP_NUMBER),
    to: normalizePhoneNumber(to),
  });
}

async function sendWhatsAppMedia(to, mediaUrl, body) {
  if (!twilioClient) {
    throw new Error("Twilio client is not configured.");
  }

  const payload = {
    from: normalizePhoneNumber(process.env.TWILIO_WHATSAPP_NUMBER),
    to: normalizePhoneNumber(to),
    mediaUrl: [mediaUrl],
  };

  if (body) {
    payload.body = body;
  }

  return twilioClient.messages.create(payload);
}

async function callGemini(prompt, options = {}) {
  if (!gemini) {
    throw new Error("Gemini client is not configured.");
  }

  const response = await gemini.models.generateContent({
    model: options.model || aiModel,
    contents: prompt,
    config: {
      systemInstruction:
        options.system ||
        "You are Lofty AI, a sharp, friendly real estate field assistant helping agents over WhatsApp.",
      temperature: options.temperature ?? 0.4,
      maxOutputTokens: options.maxTokens || 500,
      ...(options.responseMimeType
        ? { responseMimeType: options.responseMimeType }
        : {}),
    },
  });

  return (response.text || "").trim();
}

async function transcribeAudioFromUrl(mediaUrl, options = {}) {
  if (!openai) {
    throw new Error("OpenAI client is not configured.");
  }

  const headers = {};

  if (options.twilioAuth) {
    headers.Authorization =
      "Basic " +
      Buffer.from(
        `${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`
      ).toString("base64");
  }

  const audioResponse = await fetch(mediaUrl, {
    headers,
  });

  if (!audioResponse.ok) {
    throw new Error(
      `Failed to download audio from Twilio: ${audioResponse.status} ${audioResponse.statusText}`
    );
  }

  const arrayBuffer = await audioResponse.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const file = await OpenAI.toFile(buffer, "twilio-audio.ogg", {
    type: "audio/ogg",
  });

  const transcription = await openai.audio.transcriptions.create({
    file,
    model: "whisper-1",
  });

  return transcription.text;
}

async function transcribeAudioFromTwilio(mediaUrl) {
  return transcribeAudioFromUrl(mediaUrl, { twilioAuth: true });
}

async function fetchT1DrivingBriefing(payload) {
  if (payload.t1BriefingText && typeof payload.t1BriefingText === "string") {
    return payload.t1BriefingText;
  }

  if (!process.env.T1_BRIEFING_ENDPOINT) {
    return null;
  }

  try {
    const response = await axios.post(
      process.env.T1_BRIEFING_ENDPOINT,
      {
        feature: "driving",
        context: payload,
      },
      {
        timeout: 15000,
        headers: { "Content-Type": "application/json" },
      }
    );

    return (
      response.data?.briefingText ||
      response.data?.text ||
      response.data?.message ||
      null
    );
  } catch (_error) {
    return null;
  }
}

async function buildTwilioAccessibleAudioUrl(key) {
  const configuredPublicDomain =
    process.env.CLOUDFLARE_R2_PUBLIC_DOMAIN?.trim() || "";

  if (configuredPublicDomain) {
    const publicUrl = buildPublicObjectUrl(configuredPublicDomain, key);

    if (publicUrl) {
      return publicUrl;
    }
  }

  return getSignedUrl(
    r2Client,
    new GetObjectCommand({
      Bucket: process.env.CLOUDFLARE_R2_BUCKET,
      Key: key,
      ResponseContentType: "audio/mpeg",
      ResponseContentDisposition: "inline",
    }),
    { expiresIn: 3600 }
  );
}

async function synthesizeAndSend({ text, feature, to }) {
  const missingEnvVars = getMissingSynthesisEnvVars();

  if (missingEnvVars.length > 0) {
    return {
      simulated: true,
      reason: "Missing required environment variables",
      missingEnvVars,
      audioUrl: null,
    };
  }

  const timestamp = Date.now();
  const normalizedFeature = String(feature || "general")
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .slice(0, 40);
  const key = `audio/${timestamp}-${normalizedFeature}.mp3`;

  const elevenLabsUrl = `https://api.elevenlabs.io/v1/text-to-speech/${process.env.ELEVENLABS_VOICE_ID}`;
  let ttsResponse;
  try {
    ttsResponse = await axios.post(
      elevenLabsUrl,
      {
        text,
        model_id: "eleven_multilingual_v2",
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.75,
        },
      },
      {
        headers: {
          "xi-api-key": process.env.ELEVENLABS_API_KEY,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        responseType: "arraybuffer",
        timeout: 45000,
      }
    );
  } catch (error) {
    throw new Error(`ElevenLabs synthesis failed: ${error.message}`);
  }

  try {
    await r2Client.send(
      new PutObjectCommand({
        Bucket: process.env.CLOUDFLARE_R2_BUCKET,
        Key: key,
        Body: Buffer.from(ttsResponse.data),
        ContentType: "audio/mpeg",
      })
    );
  } catch (error) {
    throw new Error(`Cloudflare R2 upload failed: ${error.message}`);
  }

  let audioUrl;
  try {
    audioUrl = await buildTwilioAccessibleAudioUrl(key);
  } catch (error) {
    throw new Error(`R2 audio URL generation failed: ${error.message}`);
  }

  try {
    await sendWhatsAppMedia(to || process.env.DEMO_PHONE_NUMBER, audioUrl);
  } catch (error) {
    throw new Error(
      `Twilio media send failed for ${audioUrl}: ${error.message}`
    );
  }

  return {
    simulated: false,
    audioUrl,
    reason: null,
    missingEnvVars: [],
  };
}

function getDistanceMiles(lat1, lng1, lat2, lng2) {
  const toRadians = (value) => (value * Math.PI) / 180;
  const earthRadiusMiles = 3958.8;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) ** 2;

  return 2 * earthRadiusMiles * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseIntentJson(rawText) {
  const match = rawText.match(/\{[\s\S]*\}/);
  if (!match) {
    return { intents: [] };
  }

  try {
    const parsed = JSON.parse(match[0]);
    return {
      intents: Array.isArray(parsed.intents) ? parsed.intents : [],
    };
  } catch (error) {
    console.error("Intent JSON parse error:", error.message);
    return { intents: [] };
  }
}

function formatTasksForPrompt(tasks) {
  return tasks.map((task) => ({
    title: task.title,
    transactionName: task.transactionName,
    dueDate: task.dueDate,
    type: task.type,
  }));
}

function getLeadForPrompt(lead) {
  if (!lead) {
    return null;
  }

  return {
    name: lead.name,
    score: lead.score,
    lastAction: lead.lastAction,
    buyerPreferences: lead.buyerPreferences,
    address: lead.address,
    phone: lead.phone,
  };
}

function parseIncomingMessageType(body) {
  const numMedia = Number(body.NumMedia || 0);
  const mediaType = body.MediaContentType0 || "";
  const hasLocation =
    body.Latitude ||
    body.Longitude ||
    body.LocationLatitude ||
    body.LocationLongitude;

  if (numMedia > 0 && mediaType.startsWith("audio/")) {
    return "audio";
  }

  if (hasLocation) {
    return "location";
  }

  return "text";
}

function getIncomingLocation(body) {
  const lat = Number(body.Latitude || body.LocationLatitude);
  const lng = Number(body.Longitude || body.LocationLongitude);

  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    return null;
  }

  return { lat, lng };
}

async function resolveTranscriptFromPayload(payload, options = {}) {
  if (typeof payload.transcribedText === "string" && payload.transcribedText.trim()) {
    return payload.transcribedText.trim();
  }

  if (typeof payload.transcriptChunk === "string" && payload.transcriptChunk.trim()) {
    return payload.transcriptChunk.trim();
  }

  if (typeof payload.mediaUrl === "string" && payload.mediaUrl.trim()) {
    return transcribeAudioFromUrl(payload.mediaUrl.trim(), {
      twilioAuth: Boolean(options.twilioAuth),
    });
  }

  throw new Error(options.errorMessage || "A transcript or audio URL is required.");
}

async function runOpenHouseFlow(payload, targetPhone) {
  const { address, lat, lng } = payload;
  const agentName = payload.agentName || "the agent";
  const dwellMinutes = Number(payload.dwellMinutes || 0);

  state.liveMode = dwellMinutes >= 30;
  state.dwellStartTime = new Date(
    Date.now() - dwellMinutes * 60 * 1000
  ).toISOString();
  state.currentAddress = address || null;
  state.currentLat = lat ?? null;
  state.currentLng = lng ?? null;

  if (!state.liveMode) {
    const message = `Live Mode stayed off because dwell time is only ${dwellMinutes} minutes at ${address}.`;
    await sendWhatsAppMessage(targetPhone, message);
    const logEntry = addFeatureLog("openhouse", message, null);
    return { liveMode: state.liveMode, message, logEntry };
  }

  const geminiText = await callGemini(
    `You are Lofty AI, a polished field assistant for a top real estate agent. Write a WhatsApp message to ${agentName}. Context: they have been at ${address} for ${dwellMinutes} minutes, so Live Mode is now on. Tell them you are auto-responding to local inquiries while they stay focused on the showing. Keep it warm, confident, and premium. Use 2 short paragraphs max, under 70 words, and avoid sounding robotic.`
  );

  const autoReplyTemplate = `Auto-reply now active: ${agentName} is on-site right now at ${address}. Want to swing by while they're there?`;
  await sendWhatsAppMessage(targetPhone, geminiText);
  await sendWhatsAppMessage(targetPhone, autoReplyTemplate);

  const synthResult = await synthesizeAndSend({
    text: geminiText,
    feature: "openhouse",
    to: targetPhone,
  });
  const logEntry = addFeatureLog(
    "openhouse",
    geminiText,
    synthResult.audioUrl
  );

  return {
    liveMode: state.liveMode,
    message: geminiText,
    geminiText,
    autoReplyTemplate,
    audioUrl: synthResult.audioUrl,
    simulated: synthResult.simulated,
    missingEnvVars: synthResult.missingEnvVars,
    logEntry,
  };
}

async function runVoiceListingFlow(payload, targetPhone) {
  const address = payload.address || state.currentAddress || "the property";
  const agentName = payload.agentName || "the agent";
  const transcript = await resolveTranscriptFromPayload(payload, {
    twilioAuth: Boolean(payload.twilioMedia),
    errorMessage:
      "Voice listing requires either transcribedText or a mediaUrl to transcribe.",
  });

  const geminiText = await callGemini(
    `You are Lofty AI helping ${agentName}. An agent recorded this voice note about ${address}: "${transcript}". Create a polished listing-ready description under 100 words that sounds compelling but credible. Then add a short WhatsApp follow-up to ${agentName} asking whether to SMS blast it to matched buyers. Format exactly like this:
Listing Description:
<description>

Agent Message:
<message>`
  );

  await sendWhatsAppMessage(targetPhone, geminiText);
  await sendWhatsAppMessage(
    targetPhone,
    "I found 12 matched buyers for this property. Send blast now? Reply YES or NO."
  );

  const logEntry = addFeatureLog("voicelisting", geminiText, null);
  return {
    message: geminiText,
    geminiText,
    transcript,
    logEntry,
  };
}

async function runDrivingFlow(payload, targetPhone) {
  const requestedProfileId = payload.profileId || state.selectedProfileId;
  const profileContext = await getProfileContext(requestedProfileId);
  const activeProfile = profileContext.profile;
  const agentName = payload.agentName || activeProfile?.name || "James Rivera";
  if (!(Number(payload.speed) >= 20 && payload.bluetoothConnected === true)) {
    const message =
      "Driving briefing skipped because the car context was not active enough yet.";
    await sendWhatsAppMessage(targetPhone, message);
    const logEntry = addFeatureLog("driving", message, null);
    return { triggered: false, message, logEntry };
  }

  const t1BriefingText = await fetchT1DrivingBriefing(payload);
  const overdueTasks = profileContext.tasks.filter((task) => task.overdue);
  const openedLead = profileContext.leads.find((lead) => lead.emailOpened);

  const geminiText =
    t1BriefingText ||
    (await callGemini(
      `You are Lofty AI riding shotgun for ${agentName}. Generate a 3-sentence driving briefing. The tone should sound like a sharp human assistant speaking out loud while the agent is driving. Start with the most urgent task, then mention the hottest lead, then end with one clear suggested next move. Overdue tasks: ${JSON.stringify(
        formatTasksForPrompt(overdueTasks)
      )}. This lead just opened his email: ${JSON.stringify(
        getLeadForPrompt(openedLead)
      )}. Keep it concise, natural, and not overly salesy.`
    ));

  await sendWhatsAppMessage(targetPhone, geminiText);
  const synthResult = await synthesizeAndSend({
    text: geminiText,
    feature: "driving",
    to: targetPhone,
  });
  const logEntry = addFeatureLog("driving", geminiText, synthResult.audioUrl);

  return {
    triggered: true,
    message: geminiText,
    geminiText,
    profile: activeProfile,
    dataSource: profileContext.source,
    audioUrl: synthResult.audioUrl,
    simulated: synthResult.simulated,
    missingEnvVars: synthResult.missingEnvVars,
    logEntry,
  };
}

async function runPocketCardFlow(payload, targetPhone) {
  const { lat, lng } = payload;
  const areaLabel = payload.address || "the agent's current location";
  const nearbyListings = mlsListings
    .map((listing) => ({
      ...listing,
      distanceMiles: getDistanceMiles(lat, lng, listing.lat, listing.lng),
    }))
    .filter((listing) => listing.distanceMiles <= 1)
    .sort((a, b) => a.distanceMiles - b.distanceMiles);

  const activeListings = nearbyListings.filter((listing) => listing.type === "active");
  const pocketListings = nearbyListings.filter((listing) => listing.type === "pocket");

  const promptPayload = {
    activeListings,
    pocketListings,
    averageDaysOnMarket: activeListings.length
      ? Math.round(
          activeListings.reduce(
            (sum, listing) => sum + listing.daysOnMarket,
            0
          ) / activeListings.length
        )
      : null,
    hottestActiveListing: activeListings[0]
      ? {
          address: activeListings[0].address,
          price: toCurrency(activeListings[0].price),
          daysOnMarket: activeListings[0].daysOnMarket,
          agentName: activeListings[0].agentName,
        }
      : null,
  };

  const geminiText = await callGemini(
    `You are Lofty AI. The agent is near ${areaLabel} at coordinates ${lat},${lng}. Here is nearby MLS data: ${JSON.stringify(
      promptPayload
    )}. Generate a WhatsApp Pocket Card that feels useful in the field, not generic. Include:
- a one-line market pulse
- average days on market
- the hottest active listing
- any teammate pocket listings
Keep it tight, readable, and formatted cleanly for WhatsApp with short section headers.`
  );

  await sendWhatsAppMessage(targetPhone, geminiText);
  const logEntry = addFeatureLog("pocketcard", geminiText, null);

  return {
    message: geminiText,
    geminiText,
    listingsFound: nearbyListings.length,
    logEntry,
  };
}

async function runListenerFlow(payload, targetPhone) {
  const action = payload.action;

  if (action === "start") {
    state.isListening = true;
    state.showingIntents = [];
    const confirmation =
      "Passive Listener is on. I'll listen for promises, buyer questions, and follow-up items from the showing.";
    await sendWhatsAppMessage(targetPhone, confirmation);
    const logEntry = addFeatureLog("listener", confirmation, null);
    return { action, message: confirmation, confirmation, logEntry };
  }

  if (action === "chunk") {
    if (!state.isListening) {
      const message = "Passive Listener is off. Send a start action first.";
      await sendWhatsAppMessage(targetPhone, message);
      const logEntry = addFeatureLog("listener", message, null);
      return { action, message, intents: state.showingIntents, logEntry };
    }

    const transcriptChunk = await resolveTranscriptFromPayload(payload, {
      twilioAuth: Boolean(payload.twilioMedia),
      errorMessage:
        "Listener chunk requires either transcriptChunk or a mediaUrl to transcribe.",
    });

    const rawIntentResponse = await callGemini(
      `You are Lofty AI. Analyze this real estate showing snippet: "${transcriptChunk}". Find actionable follow-up intents, especially promises the agent made, buyer questions that still need answers, pricing concerns, school/utilities/HOA questions, and any request for comps or next steps. Return strict JSON only in this shape: {"intents":[{"quote":"string","action":"string","category":"string"}]}`,
      {
        temperature: 0.1,
        maxTokens: 300,
        responseMimeType: "application/json",
      }
    );

    const parsed = parseIntentJson(rawIntentResponse);
    state.showingIntents = state.showingIntents.concat(parsed.intents);
    const message = `Captured ${parsed.intents.length} showing intent(s).`;
    const logEntry = addFeatureLog("listener", message, null);

    return {
      action,
      message,
      transcriptChunk,
      addedIntents: parsed.intents,
      totalIntents: state.showingIntents.length,
      logEntry,
    };
  }

  if (action === "stop") {
    state.isListening = false;
    const intents = state.showingIntents.slice();
    const followUpText = await callGemini(
      `You are Lofty AI helping the agent send a same-day buyer follow-up. Based on these captured intents ${JSON.stringify(
        intents
      )}, draft a warm WhatsApp message to the buyer that feels personal and specific. Reference the questions they asked, confirm what the agent will send next, and keep it concise enough to send as a real message.`
    );

    await sendWhatsAppMessage(targetPhone, followUpText);
    const synthResult = await synthesizeAndSend({
      text: followUpText,
      feature: "listener",
      to: targetPhone,
    });
    const logEntry = addFeatureLog(
      "listener",
      followUpText,
      synthResult.audioUrl
    );

    return {
      action,
      message: followUpText,
      intents,
      followUpText,
      audioUrl: synthResult.audioUrl,
      simulated: synthResult.simulated,
      missingEnvVars: synthResult.missingEnvVars,
      logEntry,
    };
  }

  throw new Error(`Unsupported listener action: ${action}`);
}

async function handleFeatureTrigger(feature, payload, targetPhone) {
  switch (feature) {
    case "openhouse":
      return runOpenHouseFlow(payload, targetPhone);
    case "voicelisting":
      return runVoiceListingFlow(payload, targetPhone);
    case "driving":
      return runDrivingFlow(payload, targetPhone);
    case "pocketcard":
      return runPocketCardFlow(payload, targetPhone);
    case "listener":
      return runListenerFlow(payload, targetPhone);
    default:
      throw new Error(`Unsupported feature: ${feature}`);
  }
}

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "whatsapp-ai-field-assistant-demo",
    port,
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "whatsapp-ai-field-assistant-demo",
    runtimeMode: getAiRuntimeInfo().runtimeMode,
  });
});

app.get("/health/details", (_req, res) => {
  res.json({
    ok: true,
    service: "whatsapp-ai-field-assistant-demo",
    ...getAiRuntimeInfo(),
  });
});

app.get("/demo/profiles", async (_req, res) => {
  try {
    const profileResult = await getDemoProfiles();

    res.json({
      ok: true,
      source: profileResult.source,
      selectedProfileId: state.selectedProfileId,
      profiles: profileResult.profiles,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.post("/demo/profiles/select", async (req, res) => {
  try {
    const { profileId } = req.body || {};

    if (!profileId) {
      return res.status(400).json({
        ok: false,
        error: "'profileId' is required",
      });
    }

    const profileResult = await getDemoProfiles();
    const profile = profileResult.profiles.find((entry) => entry.id === profileId);

    if (!profile) {
      return res.status(404).json({
        ok: false,
        error: "Profile not found",
      });
    }

    state.selectedProfileId = profile.id;
    state.selectedProfileSource = profileResult.source;

    return res.json({
      ok: true,
      selectedProfileId: state.selectedProfileId,
      selectedProfileSource: state.selectedProfileSource,
      profile,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.get("/status", async (_req, res) => {
  try {
    const profileContext = await getProfileContext(state.selectedProfileId);
    state.selectedProfileId = profileContext.profile.id;
    state.selectedProfileSource = profileContext.source;

    res.json({
      ...state,
      selectedProfile: profileContext.profile,
      selectedProfileSummary: {
        source: profileContext.source,
        overdueTaskCount: profileContext.tasks.filter((task) => task.overdue).length,
        hotLeadCount: profileContext.leads.filter((lead) => lead.emailOpened).length,
      },
      logs: featureLogs,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.post("/trigger/:feature", async (req, res) => {
  try {
    ensureAiClientsConfigured();
    requireEnv("DEMO_PHONE_NUMBER");

    const result = await handleFeatureTrigger(
      req.params.feature,
      req.body || {},
      process.env.DEMO_PHONE_NUMBER
    );

    res.json({
      ok: true,
      success: true,
      feature: req.params.feature,
      message:
        result.message ||
        "Trigger accepted and processed successfully.",
      whatsappMessage: result.message || result.geminiText || null,
      audioUrl: result.audioUrl || null,
      simulated: result.simulated || false,
      missingEnvVars: result.missingEnvVars || [],
      result,
      state,
    });
  } catch (error) {
    console.error(`Trigger ${req.params.feature} failed:`, error);
    res.status(500).json({
      ok: false,
      success: false,
      error: error.message,
    });
  }
});

app.post("/webhook", async (req, res) => {
  const from = req.body.From;
  const responsePayload = {
    ok: true,
  };

  try {
    ensureAiClientsConfigured();
    const messageType = parseIncomingMessageType(req.body);
    let outboundText = "";

    if (messageType === "audio") {
      const transcript = await transcribeAudioFromTwilio(req.body.MediaUrl0);
      responsePayload.transcript = transcript;

      const voiceListingResult = await runVoiceListingFlow(
        {
          address:
            req.body.Address ||
            req.body.Body ||
            state.currentAddress ||
            "the property",
          transcribedText: transcript,
          twilioMedia: true,
        },
        from
      );

      responsePayload.messageType = "audio";
      responsePayload.feature = "voicelisting";
      responsePayload.result = voiceListingResult;
      return res.json(responsePayload);
    }

    if (messageType === "location") {
      const location = getIncomingLocation(req.body);
      if (!location) {
        throw new Error("Twilio location payload did not include valid coordinates.");
      }

      state.currentLat = location.lat;
      state.currentLng = location.lng;
      responsePayload.location = location;
      const pocketCardResult = await runPocketCardFlow(location, from);
      responsePayload.messageType = "location";
      responsePayload.feature = "pocketcard";
      responsePayload.result = pocketCardResult;
      return res.json(responsePayload);
    }

    const incomingText = (req.body.Body || "").trim();
    responsePayload.incomingText = incomingText;

    if (state.liveMode) {
      outboundText = `The agent is on-site right now at ${state.currentAddress}! Want to swing by?`;
    } else {
      outboundText = await callGemini(
        `You are Lofty AI. Respond helpfully to this WhatsApp message from a real estate context: '${incomingText}'. Keep it concise and natural.`
      );
    }

    await sendWhatsAppMessage(from, outboundText);
    responsePayload.messageType = "text";
    responsePayload.outboundText = outboundText;
    res.json(responsePayload);
  } catch (error) {
    console.error("Webhook handling failed:", error);
    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.post("/synthesize", async (req, res) => {
  const { text, feature = "general", to } = req.body || {};

  if (!text || typeof text !== "string") {
    return res.status(400).json({
      success: false,
      error: "'text' is required and must be a string",
    });
  }

  try {
    const synthResult = await synthesizeAndSend({
      text,
      feature,
      to: to || process.env.DEMO_PHONE_NUMBER,
    });

    if (synthResult.simulated) {
      return res.status(500).json({
        success: false,
        error: "Missing required environment variables",
        missingEnvVars: synthResult.missingEnvVars,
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
      details,
    });
  }
});

app.listen(port, () => {
  console.log(`WhatsApp AI field assistant listening on http://localhost:${port}`);
});
