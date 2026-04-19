const fs = require("fs");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const { demoProfiles, agentTasks, leads, mlsListings } = require("./mockData");

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

const supabase =
  supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

const profileLocationCache = new Map();
const senderProfileRouteCache = new Map();
const senderRoutesFilePath = path.join(
  __dirname,
  ".runtime-sender-profile-routes.json"
);

function normalizePhone(phone) {
  if (!phone || typeof phone !== "string") {
    return null;
  }

  const trimmed = phone.trim();
  return trimmed.startsWith("whatsapp:") ? trimmed : `whatsapp:${trimmed}`;
}

function loadSenderRoutesFromDisk() {
  try {
    if (!fs.existsSync(senderRoutesFilePath)) {
      return;
    }

    const raw = fs.readFileSync(senderRoutesFilePath, "utf8");
    const parsed = JSON.parse(raw);

    Object.entries(parsed || {}).forEach(([senderPhone, route]) => {
      const normalizedRoute = normalizeSenderProfileRoute({
        sender_phone: senderPhone,
        ...route,
      });

      if (normalizedRoute) {
        senderProfileRouteCache.set(normalizedRoute.senderPhone, normalizedRoute);
      }
    });
  } catch (_error) {
    // Ignore disk cache load errors and continue with in-memory state.
  }
}

function persistSenderRoutesToDisk() {
  try {
    const serializable = {};
    senderProfileRouteCache.forEach((route, senderPhone) => {
      serializable[senderPhone] = {
        agentProfileId: route.agentProfileId,
        updatedAt: route.updatedAt,
      };
    });
    fs.writeFileSync(
      senderRoutesFilePath,
      JSON.stringify(serializable, null, 2),
      "utf8"
    );
  } catch (_error) {
    // Ignore disk cache persistence errors.
  }
}

function sortProfiles(profiles) {
  return [...profiles].sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeSupabaseProfile(profile) {
  if (!profile) {
    return null;
  }

  return {
    id: profile.id,
    name: profile.name,
    phone: profile.phone,
    email: profile.email,
    market: profile.market,
    teamName: profile.teamName || profile.team_name || null,
    brokerage: profile.brokerage,
    role: profile.role,
    avatarInitials: profile.avatarInitials || profile.avatar_initials || null,
  };
}

function normalizeLocationContext(location) {
  if (!location) {
    return null;
  }

  const lat = Number(location.lat ?? location.current_lat);
  const lng = Number(location.lng ?? location.current_lng);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }

  const addressSource =
    location.address ||
    location.current_address ||
    location.currentAddress ||
    "";
  const address =
    typeof addressSource === "string" && addressSource.trim()
      ? addressSource.trim()
      : "Current location";

  return {
    lat,
    lng,
    address,
    updatedAt:
      location.updatedAt ||
      location.updated_at ||
      new Date().toISOString(),
  };
}

function normalizeSenderProfileRoute(route) {
  if (!route) {
    return null;
  }

  const senderPhone = normalizePhone(route.senderPhone || route.sender_phone);
  const agentProfileId = route.agentProfileId || route.agent_profile_id;

  if (!senderPhone || !agentProfileId) {
    return null;
  }

  return {
    senderPhone,
    agentProfileId,
    updatedAt:
      route.updatedAt ||
      route.updated_at ||
      new Date().toISOString(),
  };
}

function normalizeMlsListing(listing) {
  if (!listing) {
    return null;
  }

  const lat = Number(listing.lat ?? listing.latitude);
  const lng = Number(listing.lng ?? listing.longitude);
  const price = Number(listing.price);
  const beds = Number(listing.beds);
  const baths = Number(listing.baths);
  const sqft = Number(listing.sqft);
  const daysOnMarket = Number(listing.daysOnMarket ?? listing.days_on_market);

  return {
    id: String(listing.id),
    address: String(listing.address || "").trim(),
    price: Number.isFinite(price) ? price : null,
    beds: Number.isFinite(beds) ? beds : null,
    baths: Number.isFinite(baths) ? baths : null,
    sqft: Number.isFinite(sqft) ? sqft : null,
    daysOnMarket: Number.isFinite(daysOnMarket) ? daysOnMarket : null,
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    type: String(listing.type || "active").toLowerCase() === "pocket" ? "pocket" : "active",
    agentName: listing.agentName || listing.agent_name || "MLS",
  };
}

async function getSupabaseProfiles() {
  if (!supabase) {
    return null;
  }

  const { data, error } = await supabase
    .from("demo_profiles")
    .select("*")
    .order("name", { ascending: true });

  if (error) {
    throw error;
  }

  return (data || []).map(normalizeSupabaseProfile).filter(Boolean);
}

async function getSupabaseTasks(profileId) {
  if (!supabase) {
    return null;
  }

  let query = supabase.from("demo_tasks").select("*").order("due_date", {
    ascending: true,
  });

  if (profileId) {
    query = query.eq("agent_profile_id", profileId);
  }

  const { data, error } = await query;

  if (error) {
    throw error;
  }

  return (data || []).map((task) => ({
    id: task.id,
    agentProfileId: task.agent_profile_id,
    title: task.title,
    transactionName: task.transaction_name,
    dueDate: task.due_date,
    overdue: Boolean(task.overdue),
    type: task.type,
  }));
}

async function getSupabaseLeads(profileId) {
  if (!supabase) {
    return null;
  }

  let query = supabase.from("demo_leads").select("*").order("score", {
    ascending: false,
  });

  if (profileId) {
    query = query.eq("agent_profile_id", profileId);
  }

  const { data, error } = await query;

  if (error) {
    throw error;
  }

  return (data || []).map((lead) => ({
    id: lead.id,
    agentProfileId: lead.agent_profile_id,
    name: lead.name,
    score: lead.score,
    lastAction: lead.last_action,
    emailOpened: Boolean(lead.email_opened),
    phone: lead.phone,
    address: lead.address,
    buyerPreferences: lead.buyer_preferences,
  }));
}

async function getSupabaseMlsListings() {
  if (!supabase) {
    return null;
  }

  const { data, error } = await supabase
    .from("demo_mls_listings")
    .select("*")
    .order("days_on_market", { ascending: true });

  if (error) {
    throw error;
  }

  return (data || []).map((listing) =>
    normalizeMlsListing({
      id: listing.id,
      address: listing.address,
      price: listing.price,
      beds: listing.beds,
      baths: listing.baths,
      sqft: listing.sqft,
      days_on_market: listing.days_on_market,
      lat: listing.lat,
      lng: listing.lng,
      type: listing.type,
      agent_name: listing.agent_name,
    })
  ).filter(Boolean);
}

async function getSupabaseProfileLocation(profileId) {
  if (!supabase || !profileId) {
    return null;
  }

  const { data, error } = await supabase
    .from("demo_profile_contexts")
    .select("*")
    .eq("agent_profile_id", profileId)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return normalizeLocationContext(data);
}

async function saveSupabaseProfileLocation(profileId, location) {
  if (!supabase || !profileId) {
    return null;
  }

  const normalized = normalizeLocationContext(location);

  if (!normalized) {
    return null;
  }

  const payload = {
    agent_profile_id: profileId,
    current_lat: normalized.lat,
    current_lng: normalized.lng,
    current_address: normalized.address,
    updated_at: normalized.updatedAt,
  };

  const { data, error } = await supabase
    .from("demo_profile_contexts")
    .upsert(payload, { onConflict: "agent_profile_id" })
    .select()
    .single();

  if (error) {
    throw error;
  }

  return normalizeLocationContext(data);
}

async function getSupabaseSenderProfileRoute(senderPhone) {
  if (!supabase || !senderPhone) {
    return null;
  }

  const { data, error } = await supabase
    .from("demo_sender_profile_routes")
    .select("*")
    .eq("sender_phone", normalizePhone(senderPhone))
    .maybeSingle();

  if (error) {
    throw error;
  }

  return normalizeSenderProfileRoute(data);
}

async function saveSupabaseSenderProfileRoute(senderPhone, profileId) {
  if (!supabase || !senderPhone || !profileId) {
    return null;
  }

  const normalizedPhone = normalizePhone(senderPhone);
  if (!normalizedPhone) {
    return null;
  }

  const payload = {
    sender_phone: normalizedPhone,
    agent_profile_id: profileId,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from("demo_sender_profile_routes")
    .upsert(payload, { onConflict: "sender_phone" })
    .select()
    .single();

  if (error) {
    throw error;
  }

  return normalizeSenderProfileRoute(data);
}

async function getDemoProfiles() {
  try {
    const supabaseProfiles = await getSupabaseProfiles();

    if (supabaseProfiles) {
      return {
        source: "supabase",
        profiles: supabaseProfiles,
      };
    }
  } catch (_error) {
    // Fall back to mock data so the demo stays usable even if Supabase is offline.
  }

  return {
    source: "mock",
    profiles: sortProfiles(demoProfiles),
  };
}

async function getAgentTasksForProfile(profileId) {
  try {
    const supabaseTasks = await getSupabaseTasks(profileId);

    if (supabaseTasks) {
      return {
        source: "supabase",
        tasks: supabaseTasks,
      };
    }
  } catch (_error) {
    // Fall through to local demo data.
  }

  return {
    source: "mock",
    tasks: agentTasks.filter((task) => task.agentProfileId === profileId),
  };
}

async function getLeadsForProfile(profileId) {
  try {
    const supabaseLeads = await getSupabaseLeads(profileId);

    if (supabaseLeads) {
      return {
        source: "supabase",
        leads: supabaseLeads,
      };
    }
  } catch (_error) {
    // Fall through to local demo data.
  }

  return {
    source: "mock",
    leads: leads.filter((lead) => lead.agentProfileId === profileId),
  };
}

async function getDemoMlsListings() {
  try {
    const supabaseListings = await getSupabaseMlsListings();

    if (supabaseListings) {
      return {
        source: "supabase",
        listings: supabaseListings,
      };
    }
  } catch (_error) {
    // Fall through to local demo data.
  }

  return {
    source: "mock",
    listings: mlsListings.map(normalizeMlsListing).filter(Boolean),
  };
}

async function getProfileContext(profileId) {
  const profileResult = await getDemoProfiles();
  const profile =
    profileResult.profiles.find((entry) => entry.id === profileId) ||
    profileResult.profiles[0] ||
    demoProfiles[0];
  const tasksResult = await getAgentTasksForProfile(profile.id);
  const leadsResult = await getLeadsForProfile(profile.id);
  let locationSource = "mock";
  let locationContext = null;

  try {
    const supabaseLocation = await getSupabaseProfileLocation(profile.id);

    if (supabaseLocation) {
      locationContext = supabaseLocation;
      locationSource = "supabase";
    }
  } catch (_error) {
    // Fall through to local cache.
  }

  if (!locationContext && profileLocationCache.has(profile.id)) {
    locationContext = profileLocationCache.get(profile.id);
  }

  const sources = {
    profileSource: profileResult.source,
    taskSource: tasksResult.source,
    leadSource: leadsResult.source,
    locationSource,
  };

  return {
    source:
      Object.values(sources).every((value) => value === "supabase")
        ? "supabase"
        : "mixed",
    ...sources,
    profile,
    profiles: profileResult.profiles,
    tasks: tasksResult.tasks,
    leads: leadsResult.leads,
    locationContext,
  };
}

async function saveProfileLocation(profileId, location) {
  const normalized = normalizeLocationContext(location);

  if (!profileId || !normalized) {
    return null;
  }

  profileLocationCache.set(profileId, normalized);

  try {
    const saved = await saveSupabaseProfileLocation(profileId, normalized);

    if (saved) {
      profileLocationCache.set(profileId, saved);
      return {
        source: "supabase",
        locationContext: saved,
      };
    }
  } catch (_error) {
    // Keep local cache fallback.
  }

  return {
    source: "mock",
    locationContext: normalized,
  };
}

async function resolveProfileIdForSender(senderPhone) {
  const normalizedPhone = normalizePhone(senderPhone);
  if (!normalizedPhone) {
    return null;
  }

  try {
    const route = await getSupabaseSenderProfileRoute(normalizedPhone);
    if (route?.agentProfileId) {
      senderProfileRouteCache.set(normalizedPhone, route);
      return route.agentProfileId;
    }
  } catch (_error) {
    // Fall through to local cache.
  }

  const cachedRoute = senderProfileRouteCache.get(normalizedPhone);
  return cachedRoute?.agentProfileId || null;
}

async function saveSenderProfileRoute(senderPhone, profileId) {
  const normalizedPhone = normalizePhone(senderPhone);
  if (!normalizedPhone || !profileId) {
    return null;
  }

  const cachedRoute = {
    senderPhone: normalizedPhone,
    agentProfileId: profileId,
    updatedAt: new Date().toISOString(),
  };
  senderProfileRouteCache.set(normalizedPhone, cachedRoute);
  persistSenderRoutesToDisk();

  try {
    const saved = await saveSupabaseSenderProfileRoute(
      normalizedPhone,
      profileId
    );
    if (saved) {
      senderProfileRouteCache.set(normalizedPhone, saved);
      persistSenderRoutesToDisk();
      return {
        source: "supabase",
        route: saved,
      };
    }
  } catch (_error) {
    // Keep local cache fallback.
  }

  return {
    source: "mock",
    route: cachedRoute,
  };
}

loadSenderRoutesFromDisk();

module.exports = {
  getDemoProfiles,
  getDemoMlsListings,
  getProfileContext,
  normalizePhone,
  resolveProfileIdForSender,
  saveProfileLocation,
  saveSenderProfileRoute,
};
