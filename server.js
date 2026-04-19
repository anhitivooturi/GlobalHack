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
const { GoogleGenAI, createPartFromBase64 } = require("@google/genai");

const state = require("./state");
const {
  getDemoMlsListings,
  getDemoProfiles,
  getProfileContext,
  normalizePhone,
  resolveProfileIdForSender,
  saveProfileLocation,
  saveSenderProfileRoute,
} = require("./dataLayer");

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

function resolveAgentDisplayName(profile, fallbackName) {
  return (
    fallbackName ||
    profile?.name ||
    "the agent"
  );
}

function isMeaningfulAddress(address) {
  if (!address || typeof address !== "string") {
    return false;
  }

  const normalized = address.trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  return !["current location", "my location", "the property"].includes(normalized);
}

function buildPropertyContext(payload = {}, savedLocationContext = null) {
  const address = isMeaningfulAddress(payload.address)
    ? payload.address.trim()
    : isMeaningfulAddress(savedLocationContext?.address)
      ? savedLocationContext.address.trim()
      : isMeaningfulAddress(state.currentAddress)
      ? state.currentAddress.trim()
      : null;
  const lat =
    typeof payload.lat === "number" && Number.isFinite(payload.lat)
      ? payload.lat
      : typeof savedLocationContext?.lat === "number" && Number.isFinite(savedLocationContext.lat)
        ? savedLocationContext.lat
      : typeof state.currentLat === "number" && Number.isFinite(state.currentLat)
        ? state.currentLat
        : null;
  const lng =
    typeof payload.lng === "number" && Number.isFinite(payload.lng)
      ? payload.lng
      : typeof savedLocationContext?.lng === "number" && Number.isFinite(savedLocationContext.lng)
        ? savedLocationContext.lng
      : typeof state.currentLng === "number" && Number.isFinite(state.currentLng)
        ? state.currentLng
        : null;

  if (address) {
    return {
      address,
      lat,
      lng,
      promptText:
        lat !== null && lng !== null
          ? `${address} (current coordinates ${lat.toFixed(5)}, ${lng.toFixed(5)})`
          : address,
    };
  }

  if (lat !== null && lng !== null) {
    return {
      address: null,
      lat,
      lng,
      promptText: `the property near coordinates ${lat.toFixed(5)}, ${lng.toFixed(5)}. Infer the city/state only if you can do so confidently from the coordinates; otherwise avoid inventing a location.`,
    };
  }

  return {
    address: null,
    lat: null,
    lng: null,
    promptText: "the property",
  };
}

function countMatchedBuyersForListing(profileLeads, transcript, address) {
  const haystack = `${address || ""} ${transcript || ""}`.toLowerCase();
  const tokens = haystack
    .split(/[^a-z0-9]+/i)
    .filter((token) => token.length >= 4);

  const scored = profileLeads.filter((lead) => {
    const preferences = `${lead.buyerPreferences || ""} ${lead.address || ""}`.toLowerCase();
    const overlap = tokens.filter((token) => preferences.includes(token)).length;

    return lead.score >= 75 || lead.emailOpened || overlap >= 2;
  });

  return Math.max(scored.length, profileLeads.length ? 1 : 0);
}

function extractGeminiText(response) {
  const candidateText = response.candidates?.[0]?.content?.parts
    ?.map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");

  return (
    (typeof candidateText === "string" && candidateText.trim()
      ? candidateText
      : response.text || ""
    ).trim()
  );
}

function isGenericLocationLabel(address) {
  if (!address || typeof address !== "string") {
    return true;
  }

  return ["current location", "my location", "the property"].includes(
    address.trim().toLowerCase()
  );
}

function pickAddressLabel(address, lat, lng) {
  if (address && !isGenericLocationLabel(address)) {
    return address.trim();
  }

  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  }

  return "the property";
}

function buildAddressFromGeocodePayload(data) {
  const address = data?.address || {};
  const locality =
    address.city ||
    address.town ||
    address.village ||
    address.hamlet ||
    address.suburb ||
    address.county ||
    "";
  const road = address.road || address.neighbourhood || address.suburb || "";
  const stateName = address.state || "";

  if (road && locality && stateName) {
    return `${road}, ${locality}, ${stateName}`;
  }

  if (locality && stateName) {
    return `${locality}, ${stateName}`;
  }

  if (road && locality) {
    return `${road}, ${locality}`;
  }

  if (locality) {
    return locality;
  }

  if (stateName) {
    return stateName;
  }

  const displayName =
    typeof data?.display_name === "string" ? data.display_name.trim() : "";
  return displayName || null;
}

const usStateAbbreviations = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
  "district of columbia": "DC",
};

function normalizeStateForZillow(value) {
  const cleaned = String(value || "").trim();
  if (!cleaned) {
    return "";
  }

  if (/^[A-Z]{2}$/.test(cleaned)) {
    return cleaned;
  }

  return usStateAbbreviations[cleaned.toLowerCase()] || cleaned;
}

function buildZillowLocationQuery(addressLabel, lat, lng) {
  const cleanedAddress = String(addressLabel || "").trim();
  if (cleanedAddress) {
    const parts = cleanedAddress
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);

    if (parts.length >= 2) {
      const cityLike = parts[parts.length - 2];
      const stateLike = normalizeStateForZillow(parts[parts.length - 1]);
      return stateLike ? `${cityLike}, ${stateLike}` : cityLike;
    }

    return cleanedAddress;
  }

  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    return `${lat},${lng}`;
  }

  return null;
}

function parseZillowAddressComponents(addressLabel) {
  const cleanedAddress = String(addressLabel || "").trim();
  if (!cleanedAddress) {
    return null;
  }

  const parts = cleanedAddress
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length < 3) {
    return null;
  }

  const state = normalizeStateForZillow(parts[parts.length - 1]);
  const city = parts[parts.length - 2];
  const street = parts.slice(0, -2).join(", ");

  if (!street || !city || !state) {
    return null;
  }

  return {
    address: street,
    city,
    state,
  };
}

function truncateWords(text, maxWords) {
  const words = String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (words.length <= maxWords) {
    return words.join(" ");
  }

  return `${words.slice(0, maxWords).join(" ")}.`;
}

function stripTrailingNoise(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[,:;-\s]+$/g, "")
    .trim();
}

function tokenizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .match(/[a-z0-9']+/g) || [];
}

function normalizeNumericWords(text) {
  return String(text || "")
    .replace(/\bone\b/gi, "1")
    .replace(/\btwo\b/gi, "2")
    .replace(/\bthree\b/gi, "3")
    .replace(/\bfour\b/gi, "4")
    .replace(/\bfive\b/gi, "5")
    .replace(/\bsix\b/gi, "6")
    .replace(/\bseven\b/gi, "7")
    .replace(/\beight\b/gi, "8")
    .replace(/\bnine\b/gi, "9")
    .replace(/\bten\b/gi, "10");
}

const US_STATE_LABELS = [
  "Alabama",
  "Alaska",
  "Arizona",
  "Arkansas",
  "California",
  "Colorado",
  "Connecticut",
  "Delaware",
  "Florida",
  "Georgia",
  "Hawaii",
  "Idaho",
  "Illinois",
  "Indiana",
  "Iowa",
  "Kansas",
  "Kentucky",
  "Louisiana",
  "Maine",
  "Maryland",
  "Massachusetts",
  "Michigan",
  "Minnesota",
  "Mississippi",
  "Missouri",
  "Montana",
  "Nebraska",
  "Nevada",
  "New Hampshire",
  "New Jersey",
  "New Mexico",
  "New York",
  "North Carolina",
  "North Dakota",
  "Ohio",
  "Oklahoma",
  "Oregon",
  "Pennsylvania",
  "Rhode Island",
  "South Carolina",
  "South Dakota",
  "Tennessee",
  "Texas",
  "Utah",
  "Vermont",
  "Virginia",
  "Washington",
  "West Virginia",
  "Wisconsin",
  "Wyoming",
  "AL",
  "AK",
  "AZ",
  "AR",
  "CA",
  "CO",
  "CT",
  "DE",
  "FL",
  "GA",
  "HI",
  "ID",
  "IL",
  "IN",
  "IA",
  "KS",
  "KY",
  "LA",
  "ME",
  "MD",
  "MA",
  "MI",
  "MN",
  "MS",
  "MO",
  "MT",
  "NE",
  "NV",
  "NH",
  "NJ",
  "NM",
  "NY",
  "NC",
  "ND",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VT",
  "VA",
  "WA",
  "WV",
  "WI",
  "WY",
];

const US_STATE_REGEX = US_STATE_LABELS.sort((a, b) => b.length - a.length)
  .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

function toTitleCaseWords(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\b[a-z]/g, (match) => match.toUpperCase());
}

function normalizeStateLabel(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    return "";
  }

  return trimmed.length === 2 ? trimmed.toUpperCase() : toTitleCaseWords(trimmed);
}

function extractTranscriptLocation(transcript) {
  const cleanedTranscript = String(transcript || "").replace(/\s+/g, " ").trim();
  if (!cleanedTranscript) {
    return null;
  }

  const locationPattern = new RegExp(
    `\\b(?:in|at|near)\\s+([A-Za-z.'-]+(?:\\s+[A-Za-z.'-]+){0,3}),\\s*(${US_STATE_REGEX})\\b`,
    "i"
  );
  const match = cleanedTranscript.match(locationPattern);

  if (!match) {
    return null;
  }

  const city = toTitleCaseWords(match[1]);
  const stateLabel = normalizeStateLabel(match[2]);
  const address = `${city}, ${stateLabel}`;

  return {
    address,
    lat: null,
    lng: null,
    source: "transcript",
  };
}

function extractFeaturePhrases(transcript) {
  const keywordPattern =
    /\b(quartz|counter|countertops?|casita|office|backyard|yard|pool|light|kitchen|renovat|updated|mature|oak|tree|trees|bed|bath|acre|acres|story|stories|new build|playground|tennis|court|waterfall|ceiling|floorplan|windows?|garage|patio|deck|suite|studio|island|appliance|landscap|detached|open concept|airy|modern|vaulted|fireplace|storage|utility|school|views?)\b/i;
  const standaloneFeaturePattern =
    /\b(pool|backyard|renovated|updated|quartz|countertops?|trees?|playground|tennis|court|waterfall)\b/i;

  const clauses = String(transcript || "")
    .replace(/\s+/g, " ")
    .split(/[.?!]|,\s+|;\s+|\band\b/gi)
    .map((clause) => clause.trim())
    .filter(Boolean);

  const cleaned = [];
  const seen = new Set();

  for (const clause of clauses) {
    const normalized = normalizeNumericWords(
      clause
        .replace(/^(agent|buyer)\s*:\s*/i, "")
        .replace(/\b(feels|looks|sounds)\b/gi, "")
        .trim()
    )
      .replace(/\bhome\b/gi, "house")
      .replace(/\bback yard\b/gi, "backyard")
      .replace(/\btwo story\b/gi, "2-story")
      .replace(/\bfour bedroom\b/gi, "4-bedroom")
      .replace(/\bfive bedroom\b/gi, "5-bedroom");
    const wordCount = normalized.split(/\s+/).filter(Boolean).length;

    if (wordCount < 1 || wordCount > 14) {
      continue;
    }

    if (
      !keywordPattern.test(normalized) &&
      !/\b\d+\b/.test(normalized) &&
      !standaloneFeaturePattern.test(normalized)
    ) {
      continue;
    }

    if (wordCount === 1 && !standaloneFeaturePattern.test(normalized)) {
      continue;
    }

    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);
    cleaned.push(normalized);
  }

  return cleaned.slice(0, 10);
}

function extractStructuredListingFeatures(transcript) {
  const text = normalizeNumericWords(transcript).toLowerCase();
  const features = {
    beds: null,
    baths: null,
    stories: null,
    acreage: null,
    renovated: false,
    pool: false,
    backyard: false,
    playground: false,
    tennisCourt: false,
    waterfallBackyard: false,
    newBuild: false,
    countertops: null,
    trees: [],
    extras: [],
  };

  const bedsMatch = text.match(/\b(\d+)[-\s]bed(room)?s?\b|\b(\d+)\s+bed(room)?\s+house\b/);
  const bathsMatch = text.match(/\b(\d+)[-\s]bath(room)?s?\b/);
  const storyMatch = text.match(/\b(\d+)[-\s](story|stories)\b|\b(\d+)\s+(story|stories)\b/);
  const acreageMatch = text.match(/\b(\d+(?:\.\d+)?)\s+acres?\b/);

  features.beds = bedsMatch ? Number(bedsMatch[1] || bedsMatch[3]) : null;
  features.baths = bathsMatch ? Number(bathsMatch[1]) : null;
  features.stories = storyMatch ? Number(storyMatch[1] || storyMatch[3]) : null;
  features.acreage = acreageMatch ? acreageMatch[1] : null;
  features.renovated = /\bfully renovated\b|\brenovated\b|\bupdated\b/.test(text);
  features.pool = /\bpool\b/.test(text);
  features.backyard = /\bbig backyard\b|\blarge backyard\b|\bbackyard\b/.test(text);
  features.playground = /\bplayground\b/.test(text);
  features.tennisCourt = /\btennis court\b|\btennis\b/.test(text);
  features.waterfallBackyard = /\bwaterfall(?:-ish)? backyard\b|\bwaterfall(?:-ish)?\b/.test(text);
  features.newBuild = /\bnew build\b/.test(text);

  if (/\bquartz countertops?\b|\bquartz counter\b/.test(text)) {
    features.countertops = "quartz countertops";
  }

  if (/\borange trees?\b/.test(text)) {
    features.trees.push("orange trees");
  }

  if (/\bapple trees?\b/.test(text)) {
    features.trees.push("apple trees");
  }

  if (features.trees.length === 0 && /\btrees?\b/.test(text)) {
    features.trees.push("mature trees");
  }

  for (const phrase of extractFeaturePhrases(transcript)) {
    if (!features.extras.includes(phrase)) {
      features.extras.push(phrase);
    }
  }

  return features;
}

function formatList(items) {
  if (items.length === 0) {
    return "";
  }

  if (items.length === 1) {
    return items[0];
  }

  if (items.length === 2) {
    return `${items[0]} and ${items[1]}`;
  }

  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function buildPropertyIntro(address) {
  if (!address || isGenericLocationLabel(address)) {
    return "";
  }

  const trimmed = address.trim();
  const looksLikeStreetAddress =
    /\b\d/.test(trimmed) ||
    /\b(road|rd|street|st|avenue|ave|drive|dr|lane|ln|court|ct|circle|cir|boulevard|blvd|way|place|pl)\b/i.test(
      trimmed
    );

  return looksLikeStreetAddress ? `At ${trimmed}, ` : `In ${trimmed}, `;
}

function buildFallbackListingDescription(transcript, propertyContext) {
  const features = extractFeaturePhrases(transcript);
  const structured = extractStructuredListingFeatures(transcript);
  const intro = buildPropertyIntro(propertyContext?.address);

  const summaryParts = [];

  if (structured.beds && structured.stories) {
    summaryParts.push(`${structured.beds}-bedroom, ${structured.stories}-story home`);
  } else if (structured.beds) {
    summaryParts.push(`${structured.beds}-bedroom home`);
  } else if (structured.stories) {
    summaryParts.push(`${structured.stories}-story home`);
  }

  if (structured.renovated) {
    summaryParts.push("fully renovated interior");
  }

  if (structured.countertops) {
    summaryParts.push(structured.countertops);
  }

  if (structured.newBuild) {
    summaryParts.push("new-build finishes");
  }

  if (structured.pool) {
    summaryParts.push("a pool");
  }

  if (structured.backyard) {
    summaryParts.push("a big backyard");
  }

  if (structured.playground) {
    summaryParts.push("a playground");
  }

  if (structured.tennisCourt) {
    summaryParts.push("a tennis court");
  }

  if (structured.waterfallBackyard) {
    summaryParts.push("a waterfall-style backyard");
  }

  if (structured.acreage) {
    summaryParts.push(`${structured.acreage} acres`);
  }

  if (structured.trees.length > 0) {
    summaryParts.push(formatList(structured.trees));
  }

  const additionalFeatures = features.filter((feature) => {
    const lower = feature.toLowerCase();
    return !summaryParts.some((part) => part.toLowerCase().includes(lower));
  });

  if (additionalFeatures.length > 0) {
    summaryParts.push(...additionalFeatures.slice(0, 2));
  }

  if (summaryParts.length >= 3) {
    return truncateWords(
      `${intro}this ${summaryParts[0]} offers ${formatList(summaryParts.slice(1))}.`,
      95
    );
  }

  const rawTranscript = stripTrailingNoise(
    String(transcript || "")
      .replace(/^(agent|buyer)\s*:\s*/gim, "")
      .replace(/\s+/g, " ")
  );

  if (rawTranscript) {
    return truncateWords(
      `${intro}${rawTranscript.charAt(0).toUpperCase()}${rawTranscript.slice(1)}.`,
      95
    );
  }

  return `${intro}this home offers standout features and strong buyer appeal.`
    .replace(/\s+/g, " ")
    .trim();
}

function endsCleanly(text) {
  return /[.!?]"?$/.test(String(text || "").trim());
}

function endsWithDanglingWord(text) {
  return /\b(a|an|the|with|and|for|to|of|in|on|at|by)\s*$/i.test(
    String(text || "").trim()
  );
}

function hasEnoughFeatureOverlap(description, transcript) {
  const transcriptFeatures = extractFeaturePhrases(transcript);
  if (transcriptFeatures.length < 2) {
    return tokenizeWords(description).length >= 18;
  }

  const descriptionText = String(description || "").toLowerCase();
  const matched = transcriptFeatures.filter((feature) => {
    const keyTokens = feature
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length >= 4);

    return keyTokens.some((token) => descriptionText.includes(token));
  });

  return matched.length >= Math.min(2, transcriptFeatures.length);
}

function validateListingDescription(description, transcript) {
  const text = stripTrailingNoise(description);
  const wordCount = tokenizeWords(text).length;
  const transcriptFeatures = extractFeaturePhrases(transcript);

  if (!text || wordCount < 18) {
    return { valid: false, reason: "too_short" };
  }

  if (endsWithDanglingWord(text)) {
    return { valid: false, reason: "dangling_word" };
  }

  if (!endsCleanly(text)) {
    return { valid: false, reason: "missing_punctuation" };
  }

  if (/strong livability|standout features|qualified buyers/i.test(text)) {
    return { valid: false, reason: "generic_filler" };
  }

  if (transcriptFeatures.length >= 4 && wordCount < 24) {
    return { valid: false, reason: "missing_depth" };
  }

  if (!hasEnoughFeatureOverlap(text, transcript)) {
    return { valid: false, reason: "missing_features" };
  }

  return { valid: true };
}

function validateAgentMessage(message) {
  const text = stripTrailingNoise(message);
  const wordCount = tokenizeWords(text).length;

  if (!text || wordCount < 8) {
    return { valid: false, reason: "too_short" };
  }

  if (endsWithDanglingWord(text) || !endsCleanly(text)) {
    return { valid: false, reason: "incomplete" };
  }

  if (!/sms blast|matched buyers|send to matched buyers/i.test(text)) {
    return { valid: false, reason: "missing_cta" };
  }

  return { valid: true };
}

function validateBriefingText(message) {
  const text = stripTrailingNoise(message);
  const wordCount = tokenizeWords(text).length;

  if (!text || wordCount < 18) {
    return { valid: false, reason: "too_short" };
  }

  if (endsWithDanglingWord(text) || !endsCleanly(text)) {
    return { valid: false, reason: "incomplete" };
  }

  return { valid: true };
}

function validateConversationalReply(message) {
  const text = stripTrailingNoise(message);
  const wordCount = tokenizeWords(text).length;

  if (!text || wordCount < 8) {
    return { valid: false, reason: "too_short" };
  }

  if (endsWithDanglingWord(text) || !endsCleanly(text)) {
    return { valid: false, reason: "incomplete" };
  }

  return { valid: true };
}

function validatePocketCardText(message) {
  const text = stripTrailingNoise(message);
  const wordCount = tokenizeWords(text).length;

  if (!text || wordCount < 18) {
    return { valid: false, reason: "too_short" };
  }

  if (endsWithDanglingWord(text) || !endsCleanly(text)) {
    return { valid: false, reason: "incomplete" };
  }

  return { valid: true };
}

function validateListenerFollowUpText(message) {
  const text = stripTrailingNoise(message);
  const wordCount = tokenizeWords(text).length;

  if (!text || wordCount < 14) {
    return { valid: false, reason: "too_short" };
  }

  if (endsWithDanglingWord(text) || !endsCleanly(text)) {
    return { valid: false, reason: "incomplete" };
  }

  return { valid: true };
}

function getListenerSessionKey(targetPhone, profileId) {
  return `${normalizePhone(targetPhone || "unknown") || "unknown"}::${profileId || "unknown"}`;
}

function getOrCreateListenerSession(targetPhone, profileId) {
  const key = getListenerSessionKey(targetPhone, profileId);
  state.listenerSessions = state.listenerSessions || {};
  if (!state.listenerSessions[key]) {
    state.listenerSessions[key] = {
      key,
      targetPhone: normalizePhone(targetPhone || "") || targetPhone || null,
      profileId: profileId || null,
      intents: [],
      transcripts: [],
      startedAt: new Date().toISOString(),
    };
  }
  return state.listenerSessions[key];
}

function getExistingListenerSession(targetPhone, profileId) {
  const key = getListenerSessionKey(targetPhone, profileId);
  return state.listenerSessions?.[key] || null;
}

function hasActiveListenerSession(targetPhone, profileId) {
  const session = getExistingListenerSession(targetPhone, profileId);
  return Boolean(
    session &&
      (state.isListening ||
        (Array.isArray(session.intents) && session.intents.length > 0) ||
        (Array.isArray(session.transcripts) && session.transcripts.length > 0))
  );
}

function parseListenerCommand(text) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

  if (
    /^(begin|start|activate)\s+(passive\s+)?listener$/.test(normalized) ||
    /^(listener)\s+(begin|start|on)$/.test(normalized) ||
    /^(start|begin)\s+showing$/.test(normalized)
  ) {
    return "start";
  }

  if (
    /^(finish|complete|wrap|close)\s+(passive\s+)?listener$/.test(normalized) ||
    /^(listener)\s+(done|finish|complete|wrap|close|off)$/.test(normalized) ||
    /^(finish|complete|wrap)\s+showing$/.test(normalized)
  ) {
    return "stop";
  }

  return null;
}

function clearListenerSession(targetPhone, profileId) {
  const key = getListenerSessionKey(targetPhone, profileId);
  if (state.listenerSessions) {
    delete state.listenerSessions[key];
  }
}

function buildFallbackPocketCard(areaLabel, promptPayload) {
  const activeCount = promptPayload.activeListings?.length || 0;
  const pocketCount = promptPayload.pocketListings?.length || 0;
  const averageDom = promptPayload.averageDaysOnMarket;
  const hottest = promptPayload.hottestActiveListing;

  const pulseLine =
    activeCount > 0
      ? `Market Pulse\nSteady activity around ${areaLabel} with ${activeCount} active listing${activeCount === 1 ? "" : "s"} inside roughly a mile.`
      : `Market Pulse\nNo active listings surfaced within roughly a mile of ${areaLabel}, so this may be a quieter pocket right now.`;

  const domLine =
    averageDom !== null && averageDom !== undefined
      ? `Average DOM\n${averageDom} days`
      : "Average DOM\nNo active DOM data nearby";

  const hottestLine = hottest
    ? `Hottest Active\n${hottest.address} • ${hottest.price} • ${hottest.daysOnMarket} DOM`
    : "Hottest Active\nNo standout active listing nearby";

  const pocketLine =
    pocketCount > 0
      ? `Teammate Pocket Listings\n${promptPayload.pocketListings
          .slice(0, 2)
          .map(
            (listing) =>
              `${listing.address} • ${toCurrency(listing.price)} • ${listing.agentName}`
          )
          .join("\n")}`
      : "Teammate Pocket Listings\nNo teammate pocket listings nearby right now";

  return [pulseLine, domLine, hottestLine, pocketLine].join("\n\n");
}

function extractFallbackListenerIntents(transcriptChunk) {
  const cleaned = String(transcriptChunk || "").replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return [];
  }

  const intents = [];
  const promiseMatches = [...cleaned.matchAll(/\bI(?:'ll| will)\s+([^.!?]+)/gi)];
  for (const match of promiseMatches) {
    intents.push({
      quote: match[0].trim(),
      action: stripTrailingNoise(match[1]).replace(/^to\s+/i, ""),
      category: "agent_promise",
    });
  }

  const questionMatches = [...cleaned.matchAll(/([^.!?]*\?)/g)];
  for (const match of questionMatches) {
    const question = stripTrailingNoise(match[1]);
    if (!question) {
      continue;
    }
    intents.push({
      quote: question,
      action: `Follow up on: ${question}`,
      category: "buyer_question",
    });
  }

  const requestMatches = [
    ...cleaned.matchAll(
      /\b(can you|could you|would you|please)\s+([^.!?\n]+?)(?=(?:\bI(?:'ll| will)\b|\b(absolutely|great|perfect|sure|okay|ok)\b|[.!?]|$))/gi
    ),
  ];
  for (const match of requestMatches) {
    const requestText = stripTrailingNoise(match[2]);
    if (!requestText) {
      continue;
    }
    intents.push({
      quote: `${match[1]} ${requestText}`.trim(),
      action: normalizeListenerTask(requestText, "Send") || `Follow up on: ${requestText}`,
      category: "buyer_question",
    });
  }

  const deduped = [];
  const seen = new Set();
  for (const intent of intents) {
    const key = `${intent.category}::${intent.quote.toLowerCase()}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(intent);
  }

  return deduped.slice(0, 6);
}

function normalizeListenerTask(text, fallbackVerb = "Follow up on") {
  let cleaned = stripTrailingNoise(
    String(text || "")
      .replace(/^(agent|buyer)\s*:\s*/i, "")
      .replace(/^(great|absolutely|perfect|sure|okay|ok),?\s*/i, "")
      .replace(/^and\s+/i, "")
      .replace(/^can you\s+/i, "")
      .replace(/^could you\s+/i, "")
      .replace(/^would you\s+/i, "")
      .replace(/^please\s+/i, "")
      .replace(/^i(?:'ll| will)\s+/i, "")
  );

  if (!cleaned) {
    return null;
  }

  if (/^send me\b/i.test(cleaned)) {
    cleaned = cleaned.replace(/^send me\b/i, "send");
  }

  if (
    !/^(confirm|send|share|check|find|review|verify|provide|pull|ask|email|text|call|follow up on)\b/i.test(
      cleaned
    )
  ) {
    cleaned = `${fallbackVerb} ${cleaned}`;
  }

  const normalized = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return /[.!?]$/.test(normalized) ? normalized : `${normalized}.`;
}

function deriveTaskFromBuyerQuestion(question) {
  const cleanedQuestion = stripTrailingNoise(
    String(question || "")
      .replace(/^buyer\s*:\s*/i, "")
      .replace(/^(great|and|also),?\s*/i, "")
  );

  if (!cleanedQuestion) {
    return null;
  }

  const sendMatch = cleanedQuestion.match(/\bcan you\s+([^?]+)/i);
  if (sendMatch) {
    return normalizeListenerTask(sendMatch[1], "Send");
  }

  const infoMatch = cleanedQuestion.match(
    /\bhow much are\s+(.+)|\bwhat are\s+(.+)|\bwhat is\s+(.+)/i
  );
  if (infoMatch) {
    const topic = infoMatch[1] || infoMatch[2] || infoMatch[3];
    return normalizeListenerTask(`Share ${topic}`, "Share");
  }

  return normalizeListenerTask(cleanedQuestion, "Follow up on");
}

function extractSpecificListenerTasks(transcriptText) {
  const transcript = String(transcriptText || "").replace(/\s+/g, " ").trim();
  if (!transcript) {
    return [];
  }

  const tasks = [];

  if (/school district zoning/i.test(transcript)) {
    tasks.push("Confirm the school district zoning.");
  }

  if (/utility (?:range|cost|costs|bill|bills)|average utility|utilities/i.test(transcript)) {
    tasks.push("Share the average utility range.");
  }

  const compsMatch =
    transcript.match(/sold comps? from the last \d+\s+days/i) ||
    transcript.match(/nearby sold comps?/i) ||
    transcript.match(/comparables? from the last \d+\s+days/i);
  if (compsMatch) {
    const phrasing = compsMatch[0]
      .replace(/^nearby\s+/i, "")
      .replace(/comparables?/i, "sold comps");
    tasks.push(
      `Send nearby ${phrasing.toLowerCase()}.`
        .replace("sold compss", "sold comps")
    );
  }

  if (/follow[- ]?up packet/i.test(transcript)) {
    const timing =
      transcript.match(/follow[- ]?up packet (?:this|later)\s+(morning|afternoon|evening|tonight)/i)?.[0] ||
      "";
    tasks.push(
      timing
        ? `Send a full ${timing.toLowerCase()}.`
        : "Send a full follow-up packet."
    );
  }

  return tasks;
}

function buildListenerChecklistItems(intents, transcriptText) {
  const items = [];
  const seen = new Set();

  const addItem = (value) => {
    const normalized = normalizeListenerTask(value);
    if (!normalized) {
      return;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    items.push(normalized);
  };

  const cleanedTranscript = String(transcriptText || "");
  extractSpecificListenerTasks(cleanedTranscript).forEach(addItem);

  const promiseMatches = [
    ...cleanedTranscript.matchAll(/\bAgent:\s*I(?:'ll| will)\s+([^.!?]+)/gi),
  ];
  for (const match of promiseMatches) {
    addItem(match[1]);
  }

  const genericPromiseMatches = [
    ...cleanedTranscript.matchAll(
      /\bI(?:'ll| will)\s+([^.!?\n]+?)(?=(?:\b(can you|could you|would you|please)\b|[.!?]|$))/gi
    ),
  ];
  for (const match of genericPromiseMatches) {
    addItem(match[1]);
  }

  const buyerQuestionMatches = [
    ...cleanedTranscript.matchAll(/\bBuyer:\s*[^.!?]*\?/gi),
  ];
  for (const match of buyerQuestionMatches) {
    const task = deriveTaskFromBuyerQuestion(match[0]);
    if (task) {
      addItem(task);
    }
  }

  const genericRequestMatches = [
    ...cleanedTranscript.matchAll(
      /\b(can you|could you|would you|please)\s+([^.!?\n]+?)(?=(?:\bI(?:'ll| will)\b|\b(absolutely|great|perfect|sure|okay|ok)\b|[.!?]|$))/gi
    ),
  ];
  for (const match of genericRequestMatches) {
    const task = deriveTaskFromBuyerQuestion(`${match[1]} ${match[2]}`);
    if (task) {
      addItem(task);
    }
  }

  (intents || []).forEach((intent) => {
    if (intent?.category === "buyer_question") {
      const task = deriveTaskFromBuyerQuestion(
        intent.quote || intent.action || ""
      );
      if (task) {
        addItem(task);
      }
      return;
    }

    addItem(intent?.action || intent?.quote || "");
  });

  return items.slice(0, 5);
}

function buildFallbackListenerActionChecklist(agentName, intents, transcriptText) {
  const items = buildListenerChecklistItems(intents, transcriptText);

  if (items.length === 0) {
    return `Showing Recap for ${agentName}\n1. Review the showing notes and send a tailored follow-up today.`;
  }

  return [
    `Showing Recap for ${agentName}`,
    ...items.map((item, index) => `${index + 1}. ${item}`),
  ].join("\n");
}

function buildFallbackListenerFollowUp(agentName, intents) {
  if (!Array.isArray(intents) || intents.length === 0) {
    return `Hi! Thanks again for touring with ${agentName}. I’ll send over the details we discussed and follow up with anything else you need.`;
  }

  const actions = intents
    .map((intent) => intent.action)
    .filter(Boolean)
    .slice(0, 3);

  return `Hi! Thanks again for touring with ${agentName}. I’m following up with the details we discussed, including ${formatList(actions)}. If there’s anything else you’d like me to send over today, just let me know.`;
}

function buildFallbackListenerBuyerDraft(agentName, intents, transcriptText) {
  const items = buildListenerChecklistItems(intents, transcriptText)
    .map((item) => item.replace(/[.!?]$/, "").toLowerCase())
    .slice(0, 3);

  if (items.length === 0) {
    return `Hi! Thanks again for touring with ${agentName} today. I’ll send over the details we discussed and follow up with anything else you need.`;
  }

  return `Hi! Thanks again for touring with ${agentName} today. I’ll follow up with ${formatList(items)}. If anything else comes up before then, feel free to text me.`;
}

async function reverseGeocodeLocation(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }

  try {
    const response = await axios.get(
      "https://nominatim.openstreetmap.org/reverse",
      {
        proxy: false,
        params: {
          lat,
          lon: lng,
          format: "jsonv2",
          zoom: 16,
          "accept-language": "en",
        },
        timeout: 10000,
        headers: {
          "User-Agent": "LoftyAIDemo/1.0 (field-assistant-demo)",
        },
      }
    );

    return buildAddressFromGeocodePayload(response.data);
  } catch (_error) {
    return null;
  }
}

async function hydrateAddressFromCoordinates(address, lat, lng) {
  if (address && !isGenericLocationLabel(address)) {
    return address.trim();
  }

  const resolvedAddress = await reverseGeocodeLocation(lat, lng);
  return resolvedAddress || "Current location";
}

async function resolveProfileContextForSender(senderPhone, fallbackProfileId) {
  const routedProfileId =
    (await resolveProfileIdForSender(senderPhone)) || fallbackProfileId;
  return getProfileContext(routedProfileId);
}

async function getPreferredProfileId(fallbackProfileId) {
  return (
    (process.env.DEMO_PHONE_NUMBER
      ? await resolveProfileIdForSender(process.env.DEMO_PHONE_NUMBER)
      : null) ||
    fallbackProfileId ||
    state.selectedProfileId
  );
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

function isTwilioDailyLimitError(error) {
  return (
    error?.code === 63038 ||
    /50 daily messages limit/i.test(String(error?.message || ""))
  );
}

function metersPerSecondToMph(value) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return 0;
  }

  return numericValue * 2.2369362921;
}

function normalizeSenderKey(phone) {
  return normalizePhone(phone || "") || null;
}

function setSenderContext(senderPhone, context = {}) {
  const senderKey = normalizeSenderKey(senderPhone);
  if (!senderKey) {
    return null;
  }

  state.senderContexts = state.senderContexts || {};
  const previous = state.senderContexts[senderKey] || {};
  state.senderContexts[senderKey] = {
    feature: context.feature || "general",
    profileId: context.profileId || previous.profileId || null,
    message:
      context.message !== undefined
        ? String(context.message || "").trim() || null
        : previous.message || null,
    turnCount:
      typeof context.turnCount === "number"
        ? context.turnCount
        : typeof previous.turnCount === "number"
          ? previous.turnCount
          : 0,
    lastUserTranscript:
      context.lastUserTranscript !== undefined
        ? String(context.lastUserTranscript || "").trim() || null
        : previous.lastUserTranscript || null,
    timestamp: new Date().toISOString(),
  };

  return state.senderContexts[senderKey];
}

function getSenderContext(senderPhone) {
  const senderKey = normalizeSenderKey(senderPhone);
  if (!senderKey) {
    return null;
  }

  return state.senderContexts?.[senderKey] || null;
}

function buildDrivingActionQueue(profileContext) {
  const actions = [];
  const pushUniqueAction = (text) => {
    const cleaned = stripTrailingNoise(text);
    if (!cleaned) {
      return;
    }
    if (
      actions.some((existing) => existing.toLowerCase() === cleaned.toLowerCase())
    ) {
      return;
    }
    actions.push(cleaned);
  };

  const overdueTasks = profileContext.tasks.filter((task) => task.overdue);
  const remainingTasks = profileContext.tasks.filter((task) => !task.overdue);
  const hotLead = profileContext.leads.find((lead) => lead.emailOpened);

  overdueTasks.forEach((task) =>
    pushUniqueAction(`${task.title} for ${task.transactionName}`)
  );

  if (hotLead) {
    pushUniqueAction(`follow up with ${hotLead.name} while they're still warm`);
  }

  remainingTasks.forEach((task) =>
    pushUniqueAction(`${task.title} for ${task.transactionName}`)
  );

  return actions;
}

function buildDrivingFollowUpReply(agentName, transcript, profileContext, senderContext) {
  const actions = buildDrivingActionQueue(profileContext);
  const lowerTranscript = String(transcript || "").toLowerCase();
  const currentTurn = Number(senderContext?.turnCount || 0);
  const asksForMore =
    /\b(anything else|what else|else i have to do|else to do|other thing|other things|next steps|what should i do|what do i have to do)\b/i.test(
      lowerTranscript
    );
  const asksForRepeat =
    /\b(repeat|again|one more time|remind me)\b/i.test(lowerTranscript);

  if (actions.length === 0) {
    return `You’re in good shape, ${agentName}. I’m not seeing anything urgent beyond staying on top of your active conversations.`;
  }

  if (asksForRepeat) {
    const primary = actions.slice(0, 2);
    return `Absolutely. First, ${primary[0]}. ${primary[1] ? `Then ${primary[1]}.` : "That’s the top priority right now."}`;
  }

  if (asksForMore) {
    const startIndex = currentTurn * 2;
    const nextActions = actions.slice(startIndex, startIndex + 2);

    if (nextActions.length === 0) {
      return `After that, you’re in pretty good shape. I’d just keep an eye on replies and be ready to move on any warm lead activity.`;
    }

    if (nextActions.length === 1) {
      return `Yes. After that, ${nextActions[0]}. Once that’s done, you’ll be caught up on the key items.`;
    }

    return `Yes. After that, ${nextActions[0]}. Then ${nextActions[1]}.`;
  }

  return null;
}

function isLikelyListingVoiceNote(transcript, senderContext) {
  const text = normalizeNumericWords(transcript).toLowerCase();
  const conversationalPattern =
    /\b(thanks|thank you|sounds great|anything else|what else|what do i do|what do i have to do|what should i do|got it|okay|ok|awesome|cool|can you repeat|can you send|remind me|next step|next steps)\b/i;
  const propertySignals = [
    /\bbed(room)?s?\b/i,
    /\bbath(room)?s?\b/i,
    /\bpool\b/i,
    /\bbackyard\b/i,
    /\bkitchen\b/i,
    /\bcountertops?\b/i,
    /\bnew build\b/i,
    /\brenovat/i,
    /\bquartz\b/i,
    /\bacres?\b/i,
    /\bgarage\b/i,
    /\bplayground\b/i,
    /\btennis court\b/i,
    /\bwaterfall\b/i,
    /\bproperty\b/i,
    /\bhouse\b/i,
    /\bhome\b/i,
  ];

  const propertySignalCount = propertySignals.filter((pattern) =>
    pattern.test(text)
  ).length;
  const wordCount = tokenizeWords(text).length;

  if (conversationalPattern.test(text) && propertySignalCount < 2) {
    return false;
  }

  if (propertySignalCount >= 3) {
    return true;
  }

  if (
    senderContext?.feature === "voicelisting" &&
    propertySignalCount >= 1 &&
    wordCount >= 8
  ) {
    return true;
  }

  return false;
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

async function callGeminiDetailed(prompt, options = {}) {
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

  return {
    text: extractGeminiText(response),
    response,
    finishReason: response.candidates?.[0]?.finishReason || null,
    usageMetadata: response.usageMetadata || null,
  };
}

async function callGemini(prompt, options = {}) {
  const result = await callGeminiDetailed(prompt, options);
  return result.text;
}

async function transcribeAudioFromUrl(mediaUrl, options = {}) {
  if (!gemini) {
    throw new Error("Gemini client is not configured.");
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
  const mimeType = options.mimeType || audioResponse.headers.get("content-type") || "audio/ogg";
  const transcriptionPrompt =
    options.prompt ||
    "Transcribe this real estate voice note verbatim. Return only the transcript text with no commentary.";

  const response = await gemini.models.generateContent({
    model: options.model || aiModel,
    contents: [
      {
        role: "user",
        parts: [
          { text: transcriptionPrompt },
          createPartFromBase64(buffer.toString("base64"), mimeType),
        ],
      },
    ],
    config: {
      temperature: 0,
      maxOutputTokens: options.maxTokens || 1200,
    },
  });

  return extractGeminiText(response);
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
        proxy: false,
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
        proxy: false,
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

function coerceListingPrice(listing) {
  const priceValue =
    listing?.price ??
    listing?.unformattedPrice ??
    listing?.priceValue ??
    listing?.listPrice ??
    listing?.hdpData?.homeInfo?.price;
  const numericPrice = Number(priceValue);
  return Number.isFinite(numericPrice) ? numericPrice : null;
}

function coerceListingAddress(listing) {
  const directAddress =
    listing?.address ||
    listing?.streetAddress ||
    listing?.addressStreet ||
    listing?.formattedAddress ||
    listing?.hdpData?.homeInfo?.streetAddress;

  if (typeof directAddress === "string" && directAddress.trim()) {
    return directAddress.trim();
  }

  const street =
    listing?.streetAddress ||
    listing?.addressStreet ||
    listing?.hdpData?.homeInfo?.streetAddress ||
    "";
  const city = listing?.city || listing?.addressCity || listing?.hdpData?.homeInfo?.city || "";
  const stateCode =
    listing?.state ||
    listing?.addressState ||
    listing?.hdpData?.homeInfo?.state ||
    "";

  return [street, city && stateCode ? `${city}, ${stateCode}` : city || stateCode]
    .filter(Boolean)
    .join(", ") || "Nearby listing";
}

function normalizeExternalListing(listing) {
  const price = coerceListingPrice(listing);
  const lat = Number(
    listing?.latitude ??
      listing?.lat ??
      listing?.hdpData?.homeInfo?.latitude
  );
  const lng = Number(
    listing?.longitude ??
      listing?.lng ??
      listing?.hdpData?.homeInfo?.longitude
  );

  return {
    id: String(listing?.zpid || listing?.id || coerceListingAddress(listing)),
    address: coerceListingAddress(listing),
    price,
    beds: Number(listing?.bedrooms ?? listing?.beds ?? listing?.bds ?? 0) || null,
    baths:
      Number(listing?.bathrooms ?? listing?.baths ?? listing?.ba ?? 0) || null,
    sqft:
      Number(
        listing?.livingArea ??
          listing?.sqft ??
          listing?.area ??
          listing?.hdpData?.homeInfo?.livingArea
      ) || null,
    daysOnMarket:
      Number(listing?.daysOnZillow ?? listing?.daysOnMarket ?? listing?.dom ?? 0) ||
      null,
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    type:
      String(
        listing?.listingType ||
          listing?.listingTypeDimension ||
          listing?.homeStatus ||
          "active"
      ).toLowerCase().includes("pocket")
        ? "pocket"
        : "active",
    agentName:
      listing?.brokerName ||
      listing?.listingAgent ||
      listing?.agentName ||
      "MLS",
    zpid: listing?.zpid || null,
  };
}

async function getNearbyListingsData(lat, lng, radiusMiles = 1, addressLabel = "") {
  if (process.env.ZILLOW_RAPIDAPI_KEY) {
    const zillowLocationQuery = buildZillowLocationQuery(addressLabel, lat, lng);
    const addressComponents = parseZillowAddressComponents(addressLabel);
    const searchAttempts = [];
    const attemptedKeys = new Set();
    const searchStrategies = [];

    if (addressComponents) {
      searchStrategies.push({
        strategy: "address",
        params: {
          address: addressComponents.address,
          city: addressComponents.city,
          state: addressComponents.state,
        },
      });
    }

    if (zillowLocationQuery) {
      searchStrategies.push({
        strategy: "location",
        params: {
          location: zillowLocationQuery,
        },
      });
    }

    let sawSuccessfulZillowResponse = false;

    for (const attempt of searchStrategies) {
      const attemptKey = JSON.stringify(attempt.params);
      if (attemptedKeys.has(attemptKey)) {
        continue;
      }
      attemptedKeys.add(attemptKey);

      try {
        const response = await axios.get(
          "https://zillow-com1.p.rapidapi.com/propertyExtendedSearch",
          {
            proxy: false,
            params: attempt.params,
            headers: {
              "X-RapidAPI-Key": process.env.ZILLOW_RAPIDAPI_KEY,
              "X-RapidAPI-Host": "zillow-com1.p.rapidapi.com",
            },
            timeout: 15000,
            validateStatus: () => true,
          }
        );

        const rawListings =
          response.data?.props ||
          response.data?.results ||
          response.data?.properties ||
          [];

        const normalizedListings = rawListings
          .map(normalizeExternalListing)
          .filter((listing) => listing.address && listing.price);
        const listings = normalizedListings.filter((listing) => {
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            return true;
          }
          if (!Number.isFinite(listing.lat) || !Number.isFinite(listing.lng)) {
            return true;
          }
          return getDistanceMiles(lat, lng, listing.lat, listing.lng) <= radiusMiles;
        });

        const debugEntry = {
          strategy: attempt.strategy,
          status: response.status,
          params: attempt.params,
          message:
            response.data?.message ||
            response.data?.statusMessage ||
            null,
          rawCount: rawListings.length,
          normalizedCount: normalizedListings.length,
          filteredCount: listings.length,
        };
        searchAttempts.push(debugEntry);

        if (response.status >= 200 && response.status < 300) {
          sawSuccessfulZillowResponse = true;
          if (listings.length > 0) {
            return {
              source: "zillow",
              listings,
              debug: {
                ...debugEntry,
                attempts: searchAttempts,
              },
            };
          }
        }

        if (response.status === 429) {
          break;
        }
      } catch (error) {
        searchAttempts.push({
          strategy: attempt.strategy,
          params: attempt.params,
          error: error.message,
        });
      }
    }

    if (sawSuccessfulZillowResponse) {
      return {
        source: "zillow",
        listings: [],
        debug: {
          attempts: searchAttempts,
          zillowError: "Zillow returned a successful response but no nearby listings matched the requested radius.",
        },
      };
    }

    // Fall through to seeded demo MLS data when Zillow is unavailable.
    const demoListingsResult = await getDemoMlsListings();
    return {
      source: demoListingsResult.source,
      listings: demoListingsResult.listings
        .map((listing) => ({
          ...listing,
          zpid: listing.zpid || null,
        }))
        .filter(
          (listing) =>
            getDistanceMiles(lat, lng, listing.lat, listing.lng) <= radiusMiles
        ),
      debug: {
        zillowError:
          searchAttempts.find((attempt) => attempt.message)?.message ||
          searchAttempts.find((attempt) => attempt.error)?.error ||
          "Zillow request failed before returning usable data.",
        attempts: searchAttempts,
        fallbackSource: demoListingsResult.source,
      },
    };
  }

  const demoListingsResult = await getDemoMlsListings();
  const listings = demoListingsResult.listings
    .map((listing) => ({
      ...listing,
      zpid: listing.zpid || null,
    }))
    .filter(
      (listing) => getDistanceMiles(lat, lng, listing.lat, listing.lng) <= radiusMiles
    );

  return {
    source: demoListingsResult.source,
    listings,
    debug: {
      zillowError: process.env.ZILLOW_RAPIDAPI_KEY
        ? "Zillow returned no usable data."
        : "ZILLOW_RAPIDAPI_KEY not configured.",
      query: buildZillowLocationQuery(addressLabel, lat, lng),
      fallbackSource: demoListingsResult.source,
    },
  };
}

function computeDwellMinutes(locationHistory) {
  if (!Array.isArray(locationHistory) || locationHistory.length === 0) {
    return 0;
  }

  const newest = locationHistory[locationHistory.length - 1];
  const cluster = [newest];

  for (let index = locationHistory.length - 2; index >= 0; index -= 1) {
    const candidate = locationHistory[index];
    const distance = getDistanceMiles(
      newest.lat,
      newest.lng,
      candidate.lat,
      candidate.lng
    );

    if (distance <= 0.1) {
      cluster.unshift(candidate);
    } else {
      break;
    }
  }

  const oldest = cluster[0];
  if (!oldest?.timestamp || !newest?.timestamp) {
    return 0;
  }

  return Math.max(
    0,
    (new Date(newest.timestamp).getTime() - new Date(oldest.timestamp).getTime()) /
      60000
  );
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
  const mediaType = String(body.MediaContentType0 || "").toLowerCase();
  const mediaUrl = String(body.MediaUrl0 || "").toLowerCase();
  const messageType = String(body.MessageType || "").toLowerCase();
  const hasLocation =
    body.Latitude ||
    body.Longitude ||
    body.LocationLatitude ||
    body.LocationLongitude;

  const looksLikeAudioMedia =
    numMedia > 0 &&
    (
      mediaType.startsWith("audio/") ||
      mediaType.includes("ogg") ||
      mediaType.includes("mpeg") ||
      mediaType.includes("mp3") ||
      mediaType.includes("wav") ||
      mediaType.includes("m4a") ||
      mediaType.includes("aac") ||
      mediaType === "application/ogg" ||
      mediaUrl.endsWith(".ogg") ||
      mediaUrl.endsWith(".mp3") ||
      mediaUrl.endsWith(".wav") ||
      mediaUrl.endsWith(".m4a") ||
      messageType === "audio"
    );

  if (looksLikeAudioMedia) {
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
      mimeType: payload.mediaContentType,
    });
  }

  throw new Error(options.errorMessage || "A transcript or audio URL is required.");
}

async function runOpenHouseFlow(payload, targetPhone) {
  const { address, lat, lng } = payload;
  const requestedProfileId = payload.profileId || state.selectedProfileId;
  const profileContext = await getProfileContext(requestedProfileId);
  const activeProfile = profileContext.profile;
  const agentName = resolveAgentDisplayName(activeProfile, payload.agentName);
  const dwellMinutes = Number(payload.dwellMinutes || 0);
  const resolvedAddress = await hydrateAddressFromCoordinates(address, lat, lng);

  if (payload.senderPhone && activeProfile?.id) {
    await saveSenderProfileRoute(payload.senderPhone, activeProfile.id);
  }

  state.liveMode = dwellMinutes >= 30;
  state.dwellStartTime = new Date(
    Date.now() - dwellMinutes * 60 * 1000
  ).toISOString();
  state.currentAddress = resolvedAddress || null;
  state.currentLat = lat ?? null;
  state.currentLng = lng ?? null;

  if (activeProfile?.id && Number.isFinite(lat) && Number.isFinite(lng)) {
    await saveProfileLocation(activeProfile.id, {
      lat,
      lng,
      address: resolvedAddress || "Current location",
    });
  }

  if (!state.liveMode) {
    const message = `Live Mode stayed off because dwell time is only ${dwellMinutes} minutes at ${resolvedAddress}.`;
    await sendWhatsAppMessage(targetPhone, message);
    const logEntry = addFeatureLog("openhouse", message, null);
    return { liveMode: state.liveMode, message, logEntry };
  }

  const geminiText = await callGemini(
    `You are Lofty AI, a polished field assistant for ${agentName}, a ${activeProfile?.role || "real estate agent"} covering ${activeProfile?.market || "their local market"}. Write a WhatsApp message to ${agentName}. Context: they have been at ${resolvedAddress} for ${dwellMinutes} minutes, so Live Mode is now on. Tell them you are auto-responding to local inquiries while they stay focused on the showing. Keep it warm, confident, and premium. Use 2 short paragraphs max, under 70 words, and avoid sounding robotic.`
  );

  const autoReplyTemplate = `Auto-reply now active: ${agentName} is on-site right now at ${resolvedAddress}. Want to swing by while they're there?`;
  await sendWhatsAppMessage(targetPhone, geminiText);
  await sendWhatsAppMessage(targetPhone, autoReplyTemplate);
  setSenderContext(targetPhone, {
    feature: "openhouse",
    profileId: activeProfile?.id || requestedProfileId,
    message: geminiText,
  });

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
  const profileContext = payload.senderPhone
    ? await resolveProfileContextForSender(
        payload.senderPhone,
        payload.profileId || state.selectedProfileId
      )
    : await getProfileContext(payload.profileId || state.selectedProfileId);
  const activeProfile = profileContext.profile;
  const agentName = resolveAgentDisplayName(activeProfile, payload.agentName);
  const transcript = await resolveTranscriptFromPayload(payload, {
    twilioAuth: Boolean(payload.twilioMedia),
    errorMessage:
      "Voice listing requires either transcribedText or a mediaUrl to transcribe.",
  });
  const transcriptLocation = extractTranscriptLocation(transcript);
  const basePropertyContext = buildPropertyContext(
    payload,
    profileContext.locationContext
  );
  const preferredAddress =
    transcriptLocation?.address ||
    basePropertyContext.address;
  const explicitAddress = await hydrateAddressFromCoordinates(
    preferredAddress,
    basePropertyContext.lat,
    basePropertyContext.lng
  );
  const hydratedPropertyContext = {
    ...basePropertyContext,
    address: explicitAddress,
    promptText:
      explicitAddress && !isGenericLocationLabel(explicitAddress)
        ? explicitAddress
        : basePropertyContext.promptText,
  };

  if (payload.senderPhone && activeProfile?.id) {
    await saveSenderProfileRoute(payload.senderPhone, activeProfile.id);
  }
  const debugEntry = {
    time: new Date().toISOString(),
    senderPhone: normalizePhone(payload.senderPhone || targetPhone),
    resolvedProfileId: activeProfile.id,
    transcriptLocation,
    resolvedPropertyContext: hydratedPropertyContext,
    transcript,
    descriptionAttempts: [],
    followUpAttempts: [],
  };

  const locationInstruction =
    explicitAddress && !isGenericLocationLabel(explicitAddress)
      ? `Use this exact property location when it reads naturally: ${explicitAddress}.`
      : "Do not mention or infer any city, neighborhood, zip code, or state. Keep the copy location-neutral.";

  const transcriptFeatureHints = extractFeaturePhrases(transcript);
  const descriptionPromptBase = `You are Lofty AI writing a real estate listing description. Based only on this voice note, write one polished listing description under 100 words that preserves the actual features mentioned and avoids generic filler.

Voice note:
"${transcript}"

Property context:
${hydratedPropertyContext.promptText}

Feature checklist from the transcript:
${transcriptFeatureHints.length ? transcriptFeatureHints.map((feature) => `- ${feature}`).join("\n") : "- No explicit checklist extracted; rely on the voice note verbatim."}

Rules:
- Include as many concrete features from the voice note as possible.
- Prefer specifics like quartz counters, detached casita, mature trees, pool, updated interior, 4 bedrooms, large backyard, or new build over generic filler.
- Preserve amenity details like playground, tennis court, waterfall-style backyard, acreage, fruit trees, and renovation language whenever they are mentioned.
- Do not invent features.
- ${locationInstruction}
- Aim for 2 clean sentences when helpful instead of one compressed fragment.
- Output only the listing description text.`;

  const descriptionRetryPrompt = `${descriptionPromptBase}

Previous attempt was incomplete or too generic. Write a complete sentence-level description that ends cleanly with punctuation and includes at least 4 specific property features from the transcript when available. Do not drop amenities just to be concise.`;

  const followUpPromptBase = `Write one short, warm WhatsApp message to ${agentName} saying the listing description is ready and asking if they want to SMS blast it to matched buyers. Output only the message text. Mention matched buyers or SMS blast explicitly.`;
  const followUpRetryPrompt = `${followUpPromptBase} The previous attempt was incomplete. End with a clean question and full sentence punctuation.`;

  async function generateValidatedText({
    prompt,
    retryPrompt,
    validate,
    attemptsLog,
    maxTokens = 220,
    retryMaxTokens = 220,
  }) {
    const firstAttempt = await callGeminiDetailed(prompt, {
      temperature: 0.2,
      maxTokens,
    });
    const firstValidation = validate(firstAttempt.text);
    attemptsLog.push({
      attempt: 1,
      text: firstAttempt.text,
      finishReason: firstAttempt.finishReason,
      validation: firstValidation,
    });

    if (firstValidation.valid) {
      return {
        text: firstAttempt.text,
        validation: firstValidation,
      };
    }

    const retryAttempt = await callGeminiDetailed(retryPrompt, {
      temperature: 0.1,
      maxTokens: retryMaxTokens,
    });
    const retryValidation = validate(retryAttempt.text);
    attemptsLog.push({
      attempt: 2,
      text: retryAttempt.text,
      finishReason: retryAttempt.finishReason,
      validation: retryValidation,
    });

    if (retryValidation.valid) {
      return {
        text: retryAttempt.text,
        validation: retryValidation,
      };
    }

    return {
      text: null,
      validation: retryValidation,
    };
  }

  const descriptionResult = await generateValidatedText({
    prompt: descriptionPromptBase,
    retryPrompt: descriptionRetryPrompt,
    validate: (text) => validateListingDescription(text, transcript),
    attemptsLog: debugEntry.descriptionAttempts,
    maxTokens: 700,
    retryMaxTokens: 850,
  });

  const listingDescription =
    descriptionResult.text ||
    buildFallbackListingDescription(transcript, hydratedPropertyContext);
  const listingValidation = validateListingDescription(
    listingDescription,
    transcript
  );
  const matchedBuyerCount = countMatchedBuyersForListing(
    profileContext.leads,
    transcript,
    hydratedPropertyContext.address || hydratedPropertyContext.promptText
  );
  const listingLabel = pickAddressLabel(
    hydratedPropertyContext.address,
    hydratedPropertyContext.lat,
    hydratedPropertyContext.lng
  );

  const followUpResult = await generateValidatedText({
    prompt: followUpPromptBase,
    retryPrompt: followUpRetryPrompt,
    validate: validateAgentMessage,
    attemptsLog: debugEntry.followUpAttempts,
  });

  const agentMessage =
    followUpResult.text ||
    `I turned your voice note into a polished listing description. Want me to SMS blast it to matched buyers?`;
  const followUpValidation = validateAgentMessage(agentMessage);

  const listingMessage = `Listing Description:\n${listingDescription}`;
  const followUpMessage = `Agent Message:\n${agentMessage}\n\nMatched Buyers:\nI found ${matchedBuyerCount} matched buyer${matchedBuyerCount === 1 ? "" : "s"} for ${listingLabel}. Send blast now? Reply YES or NO.`;

  await sendWhatsAppMessage(targetPhone, listingMessage);
  await sendWhatsAppMessage(
    targetPhone,
    followUpMessage
  );
  setSenderContext(targetPhone, {
    feature: "voicelisting",
    profileId: activeProfile?.id || profileContext.profile?.id,
    message: `${listingMessage}\n\n${followUpMessage}`,
  });

  debugEntry.listingValidation = listingValidation;
  debugEntry.followUpValidation = followUpValidation;
  debugEntry.finalListingDescription = listingDescription;
  debugEntry.finalAgentMessage = agentMessage;
  debugEntry.matchedBuyerCount = matchedBuyerCount;
  state.lastVoiceListingDebug = debugEntry;

  const logEntry = addFeatureLog(
    "voicelisting",
    `${listingMessage}\n\n${followUpMessage}`,
    null
  );
  return {
    message: listingMessage,
    geminiText: listingMessage,
    followUpMessage,
    transcript,
    matchedBuyerCount,
    profile: activeProfile,
    profileContext,
    debugEntry,
    logEntry,
  };
}

async function runDrivingFlow(payload, targetPhone) {
  const requestedProfileId = payload.profileId || state.selectedProfileId;
  const profileContext = await getProfileContext(requestedProfileId);
  const activeProfile = profileContext.profile;
  const agentName = resolveAgentDisplayName(activeProfile, payload.agentName);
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
  let geminiText = t1BriefingText;

  if (!geminiText) {
    const briefingPrompt = `You are Lofty AI riding shotgun for ${agentName}. Generate a 3-sentence driving briefing. The tone should sound like a sharp human assistant speaking out loud while the agent is driving. Start with the most urgent task, then mention the hottest lead, then end with one clear suggested next move. Overdue tasks: ${JSON.stringify(
      formatTasksForPrompt(overdueTasks)
    )}. This lead just opened an email: ${JSON.stringify(
      getLeadForPrompt(openedLead)
    )}. Keep it concise, natural, and not overly salesy. Output only the briefing text.`;

    const retryPrompt = `${briefingPrompt} The previous attempt was incomplete. Write 3 complete sentences that end cleanly with punctuation.`;

    const firstAttempt = await callGeminiDetailed(briefingPrompt, {
      temperature: 0.3,
      maxTokens: 320,
    });

    if (validateBriefingText(firstAttempt.text).valid) {
      geminiText = firstAttempt.text;
    } else {
      const retryAttempt = await callGeminiDetailed(retryPrompt, {
        temperature: 0.2,
        maxTokens: 420,
      });

      geminiText = validateBriefingText(retryAttempt.text).valid
        ? retryAttempt.text
        : `Alright ${agentName}, first handle ${overdueTasks[0]?.title || "your top overdue task"}. Also keep an eye on ${openedLead?.name || "your hottest lead"}, since they just re-engaged. After that, send one quick follow-up so nothing slips while you're on the road.`;
    }
  }

  await sendWhatsAppMessage(targetPhone, geminiText);
  state.briefingSent = true;
  let synthResult = {
    audioUrl: null,
    simulated: false,
    missingEnvVars: [],
  };
  let deliveryError = null;

  try {
    synthResult = await synthesizeAndSend({
      text: geminiText,
      feature: "driving",
      to: targetPhone,
    });
  } catch (error) {
    if (isTwilioDailyLimitError(error)) {
      deliveryError =
        "Twilio hit the 50 daily message limit while sending the driving voice note.";
      synthResult = {
        audioUrl: null,
        simulated: true,
        missingEnvVars: [],
      };
    } else {
      throw error;
    }
  }
  setSenderContext(targetPhone, {
    feature: "driving",
    profileId: activeProfile?.id || requestedProfileId,
    message: geminiText,
    turnCount: 0,
  });
  const logEntry = addFeatureLog(
    "driving",
    deliveryError ? `${geminiText}\n\nNote: ${deliveryError}` : geminiText,
    synthResult.audioUrl
  );

  return {
    triggered: true,
    message: geminiText,
    geminiText,
    profile: activeProfile,
    dataSource: profileContext.source,
    audioUrl: synthResult.audioUrl,
    simulated: synthResult.simulated,
    missingEnvVars: synthResult.missingEnvVars,
    deliveryError,
    logEntry,
  };
}

async function runPocketCardFlow(payload, targetPhone) {
  const { lat, lng } = payload;
  const requestedProfileId = payload.profileId || state.selectedProfileId;
  const profileContext = await getProfileContext(requestedProfileId);
  const activeProfile = profileContext.profile;
  const agentName = resolveAgentDisplayName(activeProfile, payload.agentName);
  const areaLabel = await hydrateAddressFromCoordinates(
    payload.address,
    lat,
    lng
  );
  const nearbyListingResult = await getNearbyListingsData(lat, lng, 1, areaLabel);

  if (payload.senderPhone && activeProfile?.id) {
    await saveSenderProfileRoute(payload.senderPhone, activeProfile.id);
  }
  const nearbyListings = nearbyListingResult.listings
    .map((listing) => ({
      ...listing,
      distanceMiles:
        Number.isFinite(listing.lat) && Number.isFinite(listing.lng)
          ? getDistanceMiles(lat, lng, listing.lat, listing.lng)
          : null,
    }))
    .sort((a, b) => {
      const left = Number.isFinite(a.distanceMiles) ? a.distanceMiles : Number.MAX_SAFE_INTEGER;
      const right = Number.isFinite(b.distanceMiles) ? b.distanceMiles : Number.MAX_SAFE_INTEGER;
      return left - right;
    });

  const activeListings = nearbyListings.filter((listing) => listing.type === "active");
  const pocketListings = nearbyListings.filter((listing) => listing.type === "pocket");

  state.currentLat = lat;
  state.currentLng = lng;
  state.currentAddress = areaLabel || "Current location";

  if (activeProfile?.id) {
    await saveProfileLocation(activeProfile.id, {
      lat,
      lng,
      address: areaLabel || "Current location",
    });
  }

  const promptPayload = {
    listingsSource: nearbyListingResult.source,
    listingsDebug: nearbyListingResult.debug || null,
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

  const pocketPrompt = `You are Lofty AI helping ${agentName}${activeProfile?.market ? ` in ${activeProfile.market}` : ""}. The agent is near ${areaLabel} at coordinates ${lat},${lng}. Here is nearby MLS data: ${JSON.stringify(
    promptPayload
  )}. Generate a WhatsApp Pocket Card that feels useful in the field, not generic. Include:
- a one-line market pulse
- average days on market
- the hottest active listing
- any teammate pocket listings
Keep it tight, readable, and formatted cleanly for WhatsApp with short section headers.`;
  const retryPocketPrompt = `${pocketPrompt}

The previous attempt was incomplete. Write 4 short sections with clean punctuation and no filler.`;

  const firstPocketAttempt = await callGeminiDetailed(pocketPrompt, {
    temperature: 0.3,
    maxTokens: 320,
  });
  let geminiText = firstPocketAttempt.text;

  if (!validatePocketCardText(geminiText).valid) {
    const retryAttempt = await callGeminiDetailed(retryPocketPrompt, {
      temperature: 0.2,
      maxTokens: 420,
    });
    geminiText = validatePocketCardText(retryAttempt.text).valid
      ? retryAttempt.text
      : buildFallbackPocketCard(areaLabel, promptPayload);
  }

  await sendWhatsAppMessage(targetPhone, geminiText);
  setSenderContext(targetPhone, {
    feature: "pocketcard",
    profileId: activeProfile?.id || requestedProfileId,
    message: geminiText,
  });
  const logEntry = addFeatureLog("pocketcard", geminiText, null);

  return {
    message: geminiText,
    geminiText,
    listingsFound: nearbyListings.length,
    listingsSource: nearbyListingResult.source,
    listingsDebug: nearbyListingResult.debug || null,
    profile: activeProfile,
    logEntry,
  };
}

async function runListenerFlow(payload, targetPhone) {
  const requestedProfileId = payload.profileId || state.selectedProfileId;
  const profileContext = await getProfileContext(requestedProfileId);
  const activeProfile = profileContext.profile;
  const agentName = resolveAgentDisplayName(activeProfile, payload.agentName);
  const action = payload.action;

  if (action === "start") {
    state.isListening = true;
    const session = getOrCreateListenerSession(targetPhone, requestedProfileId);
    session.intents = [];
    session.transcripts = [];
    session.startedAt = new Date().toISOString();
    state.showingIntents = [];
    const confirmation =
      `${agentName}'s Passive Listener is on. Send your voice notes from the showing, then text "finish listener" when you want the recap and buyer draft.`;
    await sendWhatsAppMessage(targetPhone, confirmation);
    setSenderContext(targetPhone, {
      feature: "listener",
      profileId: activeProfile?.id || requestedProfileId,
      message: confirmation,
    });
    const logEntry = addFeatureLog("listener", confirmation, null);
    return { action, message: confirmation, confirmation, logEntry };
  }

  if (action === "chunk") {
    if (!state.isListening) {
      const message = `${agentName}'s Passive Listener is off. Send a start action first.`;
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
      `You are Lofty AI helping ${agentName}. Analyze this real estate showing snippet: "${transcriptChunk}". Find actionable follow-up intents, especially promises the agent made, buyer questions that still need answers, pricing concerns, school/utilities/HOA questions, and any request for comps or next steps. Return strict JSON only in this shape: {"intents":[{"quote":"string","action":"string","category":"string"}]}`,
      {
        temperature: 0.1,
        maxTokens: 300,
        responseMimeType: "application/json",
      }
    );

    const parsed = parseIntentJson(rawIntentResponse);
    const detectedIntents =
      parsed.intents.length > 0
        ? parsed.intents
        : extractFallbackListenerIntents(transcriptChunk);
    const session = getOrCreateListenerSession(targetPhone, requestedProfileId);
    session.transcripts = Array.isArray(session.transcripts)
      ? session.transcripts
      : [];
    session.transcripts.push(transcriptChunk);
    session.intents = session.intents.concat(detectedIntents);
    state.showingIntents = session.intents.slice();
    const message = `Captured ${detectedIntents.length} showing intent(s) for ${agentName}.`;
    if (payload.notifySender) {
      await sendWhatsAppMessage(targetPhone, message);
    }
    const logEntry = addFeatureLog("listener", message, null);

    return {
      action,
      message,
      transcriptChunk,
      addedIntents: detectedIntents,
      totalIntents: session.intents.length,
      logEntry,
    };
  }

  if (action === "stop") {
    state.isListening = false;
    const session = getOrCreateListenerSession(targetPhone, requestedProfileId);
    const intents = session.intents.slice();
    const transcriptText = Array.isArray(session.transcripts)
      ? session.transcripts.join(" ").trim()
      : "";

    if (!transcriptText && intents.length === 0) {
      const emptyCaptureMessage =
        "I didn’t capture a voice note for Passive Listener. Send 'begin listener', then a WhatsApp voice note, then 'finish listener'.";
      await sendWhatsAppMessage(targetPhone, emptyCaptureMessage);
      const logEntry = addFeatureLog("listener", emptyCaptureMessage, null);
      clearListenerSession(targetPhone, requestedProfileId);
      state.showingIntents = [];

      return {
        action,
        message: emptyCaptureMessage,
        actionChecklist: null,
        intents: [],
        followUpText: null,
        transcriptText: "",
        profile: activeProfile,
        audioUrl: null,
        simulated: false,
        missingEnvVars: [],
        deliveryError: null,
        logEntry,
      };
    }

    const actionChecklist = buildFallbackListenerActionChecklist(
      agentName,
      intents,
      transcriptText
    );
    const followUpPrompt = `You are Lofty AI helping ${agentName} send a same-day buyer follow-up. Conversation transcript: ${JSON.stringify(
      transcriptText
    )}. Captured intents: ${JSON.stringify(
      intents
    )}. Draft a warm WhatsApp message to the buyer that feels personal and specific. Reference the questions they asked, confirm what ${agentName} will send next, and keep it concise enough to send as a real message.`;
    const retryFollowUpPrompt = `${followUpPrompt}

The previous attempt was incomplete. Write 2-3 complete sentences with clean punctuation and at least one concrete follow-up detail.`;
    const firstAttempt = await callGeminiDetailed(followUpPrompt, {
      temperature: 0.3,
      maxTokens: 280,
    });
    let followUpText = firstAttempt.text;

    if (!validateListenerFollowUpText(followUpText).valid) {
      const retryAttempt = await callGeminiDetailed(retryFollowUpPrompt, {
        temperature: 0.2,
        maxTokens: 360,
      });
      followUpText = validateListenerFollowUpText(retryAttempt.text).valid
        ? retryAttempt.text
        : buildFallbackListenerBuyerDraft(agentName, intents, transcriptText);
    }

    const combinedListenerMessage = `${actionChecklist}\n\nBuyer Draft\n${followUpText}`;
    let deliveryError = null;
    try {
      await sendWhatsAppMessage(targetPhone, combinedListenerMessage);
    } catch (error) {
      if (isTwilioDailyLimitError(error)) {
        deliveryError =
          "Twilio hit the 50 daily message limit while sending the listener recap and buyer draft.";
      } else {
        throw error;
      }
    }
    setSenderContext(targetPhone, {
      feature: "listener",
      profileId: activeProfile?.id || requestedProfileId,
      message: actionChecklist,
    });
    let synthResult = {
      audioUrl: null,
      simulated: false,
      missingEnvVars: [],
    };
    try {
      synthResult = await synthesizeAndSend({
        text: actionChecklist,
        feature: "listener",
        to: targetPhone,
      });
    } catch (error) {
      if (isTwilioDailyLimitError(error)) {
        deliveryError = deliveryError
          ? `${deliveryError} Twilio also blocked the listener voice note.`
          : "Twilio hit the 50 daily message limit while sending the listener voice note.";
        synthResult = {
          audioUrl: null,
          simulated: true,
          missingEnvVars: [],
        };
      } else {
        throw error;
      }
    }
    const logEntry = addFeatureLog(
      "listener",
      deliveryError
        ? `${actionChecklist}\n\nBuyer Draft\n${followUpText}\n\nNote: ${deliveryError}`
        : `${actionChecklist}\n\nBuyer Draft\n${followUpText}`,
      synthResult.audioUrl
    );
    clearListenerSession(targetPhone, requestedProfileId);
    state.showingIntents = [];

    return {
      action,
      message: combinedListenerMessage,
      actionChecklist,
      intents,
      followUpText,
      transcriptText,
      profile: activeProfile,
      audioUrl: synthResult.audioUrl,
      simulated: synthResult.simulated,
      missingEnvVars: synthResult.missingEnvVars,
      deliveryError,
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

async function runConversationalAudioReply({
  transcript,
  senderPhone,
  fallbackProfileId,
  senderContext,
}) {
  const profileContext = await getProfileContext(
    senderContext?.profileId || fallbackProfileId || state.selectedProfileId
  );
  const activeProfile = profileContext.profile;
  const agentName = resolveAgentDisplayName(activeProfile, null);
  const overdueTasks = profileContext.tasks.filter((task) => task.overdue).slice(0, 2);
  const hotLead = profileContext.leads.find((lead) => lead.emailOpened) || null;

  let contextBlock = "";
  if (senderContext?.feature === "driving") {
    contextBlock = `You recently sent ${agentName} a driving briefing. Recent briefing: "${senderContext.message || ""}". Overdue tasks: ${JSON.stringify(
      formatTasksForPrompt(overdueTasks)
    )}. Hot lead: ${JSON.stringify(getLeadForPrompt(hotLead))}. If the agent is asking what else they need to do, answer with the top 1-2 concrete next actions.`;
  } else if (senderContext?.feature === "openhouse") {
    contextBlock = `You recently messaged ${agentName} about open house live mode. Recent message: "${senderContext.message || ""}".`;
  } else if (senderContext?.feature === "pocketcard") {
    contextBlock = `You recently sent ${agentName} a pocket card. Recent message: "${senderContext.message || ""}".`;
  } else if (senderContext?.feature === "listener") {
    contextBlock = `You recently helped ${agentName} with passive listener follow-up. Recent message: "${senderContext.message || ""}".`;
  } else {
    contextBlock = `This is a conversational voice reply from ${agentName} in an ongoing real estate WhatsApp thread.`;
  }

  const deterministicDrivingReply =
    senderContext?.feature === "driving"
      ? buildDrivingFollowUpReply(
          agentName,
          transcript,
          profileContext,
          senderContext
        )
      : null;

  const basePrompt = `You are Lofty AI responding to a voice-note follow-up from ${agentName}. ${contextBlock}

Agent voice note:
"${transcript}"

Rules:
- Reply naturally as a helpful assistant, not as a listing writer.
- If the agent asks what else they need to do, give the clearest next actions.
- Keep it concise, warm, and practical.
- Use no more than 3 short sentences.
 - Output only the reply message text.`;
  const retryPrompt = `${basePrompt}

The previous attempt was incomplete. Write 2-3 complete sentences that end cleanly with punctuation and give the most useful next actions directly.`;

  let replyText = deterministicDrivingReply;

  if (!replyText) {
    const firstAttempt = await callGeminiDetailed(basePrompt, {
      temperature: 0.3,
      maxTokens: 280,
    });

    replyText = firstAttempt.text;
    if (!validateConversationalReply(replyText).valid) {
      const retryAttempt = await callGeminiDetailed(retryPrompt, {
        temperature: 0.2,
        maxTokens: 360,
      });

      replyText = validateConversationalReply(retryAttempt.text).valid
        ? retryAttempt.text
        : senderContext?.feature === "driving"
          ? `Yes. First, handle ${overdueTasks[0]?.title || "your most urgent overdue task"}. Then follow up with ${hotLead?.name || "your hottest lead"} while they're still warm.`
          : `Yes. I can help with the next step too. Tell me what you want to handle first, and I'll keep it tight.`;
    }
  }

  await sendWhatsAppMessage(senderPhone, replyText);
  setSenderContext(senderPhone, {
    feature: senderContext?.feature || "general",
    profileId: activeProfile?.id || fallbackProfileId,
    message: replyText,
    turnCount:
      senderContext?.feature === "driving"
        ? Number(senderContext?.turnCount || 0) + 1
        : Number(senderContext?.turnCount || 0),
    lastUserTranscript: transcript,
  });

  return {
    messageType: "audio",
    feature: "conversation",
    transcript,
    outboundText: replyText,
    senderContext,
  };
}

function sendWebhookAck(res) {
  const messagingResponse = new twilio.twiml.MessagingResponse();
  res.type("text/xml");
  res.status(200).send(messagingResponse.toString());
}

async function processIncomingWebhook(body) {
  const from = body.From;
  ensureAiClientsConfigured();
  const messageType = parseIncomingMessageType(body);
  const routedProfileId =
    (await resolveProfileIdForSender(from)) || state.selectedProfileId;
  const numMedia = Number(body.NumMedia || 0);

  if (messageType === "text") {
    const incomingText = (body.Body || "").trim();
    const listenerCommand = parseListenerCommand(incomingText);

    if (listenerCommand === "start") {
      const listenerResult = await runListenerFlow(
        {
          action: "start",
          profileId: routedProfileId,
          senderPhone: from,
        },
        from
      );

      return {
        messageType: "text",
        feature: "listener",
        command: "start",
        result: listenerResult,
      };
    }

    if (listenerCommand === "stop") {
      if (!hasActiveListenerSession(from, routedProfileId)) {
        const inactiveMessage =
          "Passive Listener is not active yet. Send 'begin listener' first, then send your voice notes.";
        await sendWhatsAppMessage(from, inactiveMessage);
        return {
          messageType: "text",
          feature: "listener",
          command: "stop",
          message: inactiveMessage,
        };
      }

      const listenerResult = await runListenerFlow(
        {
          action: "stop",
          profileId: routedProfileId,
          senderPhone: from,
        },
        from
      );

      return {
        messageType: "text",
        feature: "listener",
        command: "stop",
        result: listenerResult,
      };
    }
  }

  if (numMedia > 0 && hasActiveListenerSession(from, routedProfileId)) {
    const transcript = await transcribeAudioFromUrl(body.MediaUrl0, {
      twilioAuth: true,
      mimeType: body.MediaContentType0,
    });

    const listenerResult = await runListenerFlow(
      {
        action: "chunk",
        profileId: routedProfileId,
        senderPhone: from,
        transcriptChunk: transcript,
        twilioMedia: true,
        notifySender: false,
      },
      from
    );

    return {
      messageType: "audio",
      feature: "listener",
      transcript,
      result: listenerResult,
    };
  }

  if (messageType === "audio") {
    const transcript = await transcribeAudioFromUrl(body.MediaUrl0, {
      twilioAuth: true,
      mimeType: body.MediaContentType0,
    });
    const senderContext = getSenderContext(from);

    if (
      hasActiveListenerSession(from, routedProfileId) ||
      (senderContext?.feature === "listener" && state.isListening)
    ) {
      const listenerResult = await runListenerFlow(
        {
          action: "chunk",
          profileId: routedProfileId,
          senderPhone: from,
          transcriptChunk: transcript,
          twilioMedia: true,
          notifySender: false,
        },
        from
      );

      return {
        messageType: "audio",
        feature: "listener",
        transcript,
        result: listenerResult,
      };
    }

    if (!isLikelyListingVoiceNote(transcript, senderContext)) {
      return runConversationalAudioReply({
        transcript,
        senderPhone: from,
        fallbackProfileId: routedProfileId,
        senderContext,
      });
    }

    const routedProfileContext = await getProfileContext(routedProfileId);

    const voiceListingResult = await runVoiceListingFlow(
      {
        address: routedProfileContext.locationContext?.address || null,
        lat: routedProfileContext.locationContext?.lat ?? null,
        lng: routedProfileContext.locationContext?.lng ?? null,
        profileId: routedProfileId,
        senderPhone: from,
        transcribedText: transcript,
        twilioMedia: true,
      },
      from
    );

    return {
      messageType: "audio",
      feature: "voicelisting",
      transcript,
      result: voiceListingResult,
    };
  }

  if (messageType === "location") {
    const location = getIncomingLocation(body);
    if (!location) {
      throw new Error("Twilio location payload did not include valid coordinates.");
    }
    state.currentLat = location.lat;
    state.currentLng = location.lng;

    const pocketCardResult = await runPocketCardFlow(
      {
        ...location,
        address: body.Address || "Current location",
        profileId: routedProfileId,
        senderPhone: from,
      },
      from
    );

    return {
      messageType: "location",
      feature: "pocketcard",
      location,
      result: pocketCardResult,
    };
  }

  const incomingText = (body.Body || "").trim();
  let outboundText = "";

  if (state.liveMode) {
    outboundText = `The agent is on-site right now at ${state.currentAddress}! Want to swing by?`;
  } else {
    outboundText = await callGemini(
      `You are Lofty AI. Respond helpfully to this WhatsApp message from a real estate context: '${incomingText}'. Keep it concise and natural.`
    );
  }

  await sendWhatsAppMessage(from, outboundText);
  setSenderContext(from, {
    feature: "general",
    profileId:
      (await resolveProfileIdForSender(from)) || state.selectedProfileId,
    message: outboundText,
  });
  return {
    messageType: "text",
    incomingText,
    outboundText,
  };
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
    const preferredProfileId = await getPreferredProfileId(state.selectedProfileId);
    state.selectedProfileId = preferredProfileId || state.selectedProfileId;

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
    if (process.env.DEMO_PHONE_NUMBER) {
      await saveSenderProfileRoute(process.env.DEMO_PHONE_NUMBER, profile.id);
    }
    const profileContext = await getProfileContext(profile.id);
    state.currentAddress = profileContext.locationContext?.address || null;
    state.currentLat = profileContext.locationContext?.lat ?? null;
    state.currentLng = profileContext.locationContext?.lng ?? null;

    return res.json({
      ok: true,
      selectedProfileId: state.selectedProfileId,
      selectedProfileSource: profileContext.profileSource,
      profile,
      locationContext: profileContext.locationContext,
      sources: {
        profileSource: profileContext.profileSource,
        taskSource: profileContext.taskSource,
        leadSource: profileContext.leadSource,
        locationSource: profileContext.locationSource,
      },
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
    const preferredProfileId = await getPreferredProfileId(state.selectedProfileId);
    const profileContext = await getProfileContext(preferredProfileId);
    state.selectedProfileId = profileContext.profile.id;
    state.selectedProfileSource = profileContext.profileSource;
    if (profileContext.locationContext) {
      state.currentAddress = profileContext.locationContext.address;
      state.currentLat = profileContext.locationContext.lat;
      state.currentLng = profileContext.locationContext.lng;
    }

    res.json({
      ...state,
      selectedProfile: profileContext.profile,
      selectedProfileLocation: profileContext.locationContext,
      selectedProfileSummary: {
        source: profileContext.source,
        profileSource: profileContext.profileSource,
        taskSource: profileContext.taskSource,
        leadSource: profileContext.leadSource,
        locationSource: profileContext.locationSource,
        overdueTaskCount: profileContext.tasks.filter((task) => task.overdue).length,
        hotLeadCount: profileContext.leads.filter((lead) => lead.emailOpened).length,
      },
      lastVoiceListingDebug: state.lastVoiceListingDebug || null,
      logs: featureLogs,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.post("/location/update", async (req, res) => {
  try {
    const profileId = req.body?.profileId || state.selectedProfileId;
    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    const rawSpeed = Number(req.body?.speed);
    const speed = Number.isFinite(rawSpeed) ? rawSpeed : 0;
    const timestamp = req.body?.timestamp
      ? new Date(req.body.timestamp).toISOString()
      : new Date().toISOString();
    const bluetoothConnected =
      typeof req.body?.bluetoothConnected === "boolean"
        ? req.body.bluetoothConnected
        : state.bluetoothConnected;

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({
        ok: false,
        error: "Valid numeric lat and lng are required.",
      });
    }

    state.bluetoothConnected = Boolean(bluetoothConnected);
    state.currentLat = lat;
    state.currentLng = lng;
    state.locationHistory = Array.isArray(state.locationHistory)
      ? state.locationHistory
      : [];
    state.locationHistory.push({
      lat,
      lng,
      speed,
      timestamp,
    });
    state.locationHistory = state.locationHistory.slice(-240);

    const currentAddress = await hydrateAddressFromCoordinates(
      req.body?.address || state.currentAddress || "Current location",
      lat,
      lng
    );
    state.currentAddress = currentAddress;

    const profileContext = await getProfileContext(profileId);
    if (profileContext.profile?.id) {
      await saveProfileLocation(profileContext.profile.id, {
        lat,
        lng,
        address: currentAddress,
      });
    }

    const dwellMinutes = computeDwellMinutes(state.locationHistory);
    let triggeredFeature = null;
    let triggerResult = null;

    if (speed < 5) {
      state.briefingSent = false;
    }

    if (dwellMinutes >= 30 && !state.liveMode && process.env.DEMO_PHONE_NUMBER) {
      triggeredFeature = "openhouse";
      triggerResult = await runOpenHouseFlow(
        {
          address: currentAddress,
          lat,
          lng,
          dwellMinutes,
          profileId,
          agentName: profileContext.profile?.name,
        },
        process.env.DEMO_PHONE_NUMBER
      );
    } else if (
      speed > 20 &&
      state.bluetoothConnected &&
      !state.briefingSent &&
      process.env.DEMO_PHONE_NUMBER
    ) {
      triggeredFeature = "driving";
      state.briefingSent = true;
      triggerResult = await runDrivingFlow(
        {
          speed,
          bluetoothConnected: true,
          profileId,
          agentName: profileContext.profile?.name,
        },
        process.env.DEMO_PHONE_NUMBER
      );
    }

    return res.json({
      ok: true,
      currentAddress,
      currentLat: lat,
      currentLng: lng,
      speed,
      bluetoothConnected: state.bluetoothConnected,
      dwellMinutes,
      triggeredFeature,
      triggerResult,
      locationHistoryCount: state.locationHistory.length,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.post("/context/location", async (req, res) => {
  try {
    const profileId = req.body?.profileId || state.selectedProfileId;
    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    const requestedAddress =
      typeof req.body?.address === "string" && req.body.address.trim()
        ? req.body.address.trim()
        : "Current location";

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({
        ok: false,
        error: "Valid numeric lat and lng are required.",
      });
    }

    const resolvedAddress = await hydrateAddressFromCoordinates(
      requestedAddress,
      lat,
      lng
    );
    state.currentLat = lat;
    state.currentLng = lng;
    state.currentAddress = resolvedAddress;
    const saveResult = await saveProfileLocation(profileId, {
      lat,
      lng,
      address: resolvedAddress,
    });
    const canonicalLocation = saveResult?.locationContext || {
      lat,
      lng,
      address: resolvedAddress,
    };
    state.currentAddress = canonicalLocation?.address || resolvedAddress;
    state.currentLat = canonicalLocation?.lat ?? lat;
    state.currentLng = canonicalLocation?.lng ?? lng;
    if (process.env.DEMO_PHONE_NUMBER && profileId) {
      await saveSenderProfileRoute(process.env.DEMO_PHONE_NUMBER, profileId);
    }

    return res.json({
      ok: true,
      profileId,
      currentAddress: state.currentAddress,
      currentLat: state.currentLat,
      currentLng: state.currentLng,
      locationSource: saveResult?.source || "mock",
    });
  } catch (error) {
    return res.status(500).json({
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
  const body = { ...req.body };
  const from = body.From;

  sendWebhookAck(res);

  processIncomingWebhook(body).catch(async (error) => {
    console.error("Webhook handling failed:", error);
    if (isTwilioDailyLimitError(error)) {
      return;
    }
    if (from) {
      try {
        await sendWhatsAppMessage(
          from,
          "I received your message, but I hit a temporary processing issue. Please try again in a few seconds."
        );
      } catch (_fallbackError) {
        // Ignore fallback send failures after background processing errors.
      }
    }
  });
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
