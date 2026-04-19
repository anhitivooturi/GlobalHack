const { createClient } = require("@supabase/supabase-js"); //pushhhh

const { demoProfiles, agentTasks, leads } = require("./mockData");

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

const supabase =
  supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

function sortProfiles(profiles) {
  return [...profiles].sort((a, b) => a.name.localeCompare(b.name));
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

  return data || [];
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

async function getProfileContext(profileId) {
  const profileResult = await getDemoProfiles();
  const profile =
    profileResult.profiles.find((entry) => entry.id === profileId) ||
    profileResult.profiles[0] ||
    demoProfiles[0];
  const tasksResult = await getAgentTasksForProfile(profile.id);
  const leadsResult = await getLeadsForProfile(profile.id);

  return {
    source:
      profileResult.source === "supabase" &&
      tasksResult.source === "supabase" &&
      leadsResult.source === "supabase"
        ? "supabase"
        : "mock",
    profile,
    profiles: profileResult.profiles,
    tasks: tasksResult.tasks,
    leads: leadsResult.leads,
  };
}

module.exports = {
  getDemoProfiles,
  getProfileContext,
};
