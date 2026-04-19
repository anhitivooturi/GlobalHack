import { useEffect, useMemo, useState } from "react";

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || "http://localhost:3001";

const STORAGE_KEYS = {
  agent: "gh.agent.profile",
  tools: "gh.agent.tools",
  logs: "gh.agent.logs"
};

const FEATURES = [
  {
    key: "openHouse",
    icon: "🏠",
    color: "blue",
    name: "Open House / Door Knocking",
    button: "Activate Live Mode",
    endpoint: "/trigger-open-house",
    fallbackEndpoint: "/trigger/openhouse",
    payload: {
      leadName: "Ava Martinez",
      address: "847 Elm Drive, Austin, TX 78704",
      lat: 30.2516,
      lng: -97.7497,
      dwellMinutes: 33,
      note: "GPS arrival and dwell threshold crossed"
    }
  },
  {
    key: "voiceListing",
    icon: "🎙️",
    color: "purple",
    name: "Voice Listing Assistant",
    button: "Capture Voice Listing",
    endpoint: "/trigger-voice-listing",
    fallbackEndpoint: "/trigger/voicelisting",
    payload: {
      address: "2105 Bluebonnet Lane, Austin, TX 78703",
      propertyPrice: "$1,125,000",
      transcribedText:
        "Open concept with abundant natural light, recently renovated chef's kitchen with quartz counters, detached office casita, and a private backyard with mature oaks."
    }
  },
  {
    key: "morningBriefing",
    icon: "☀️",
    color: "amber",
    name: "Morning Drive Briefing",
    button: "Play Drive Briefing",
    endpoint: "/trigger-morning-briefing",
    fallbackEndpoint: "/trigger/driving",
    payload: {
      leadName: "Mia Thompson",
      address: "3908 Ridge Oak Drive, Austin, TX 78731",
      propertyPrice: "$955,000",
      note: "Drive context active",
      t1BriefingText:
        "Drive briefing: 3908 Ridge Oak Drive at $955,000. Buyer asks for school zone confidence, monthly payment scenarios, and near-term move-in options. Lead with comparable homes under one million and emphasize kitchen updates plus curb appeal."
    }
  },
  {
    key: "pocketCard",
    icon: "🃏",
    color: "teal",
    name: "Pocket Card Lookup",
    button: "Generate Pocket Card",
    endpoint: "/trigger-pocket-card",
    fallbackEndpoint: "/trigger/pocketcard",
    payload: {
      address: "5207 Shoalwood Ave, Austin, TX 78756",
      propertyPrice: "$834,000",
      lat: 30.3273,
      lng: -97.7412
    }
  },
  {
    key: "passiveListener",
    icon: "👂",
    color: "green",
    name: "Passive Listener",
    button: "Run Passive Listener",
    endpoint: "/trigger-passive-listener",
    fallbackEndpoint: "/trigger/listener",
    payload: {
      action: "stop",
      leadName: "Derek Mills",
      address: "5207 Shoalwood Ave, Austin, TX 78756",
      propertyPrice: "$834,000",
      listenerTranscriptSummary:
        "Buyer asked about school district ratings, utility costs, and nearby sold comps from the last 90 days."
    },
    chunkPayload: {
      action: "chunk",
      transcriptChunk:
        "Agent: I'll confirm district zoning and utility ranges. Buyer: Great, and send comps from the last 90 days. Agent: Absolutely, you will have that tonight."
    },
    startPayload: {
      action: "start"
    }
  }
];

const DEFAULT_AGENT = {
  fullName: "James Rivera",
  phone: "+1 (512) 555-0192",
  username: "jrivera.lofty",
  liveMode: true,
  listening: false
};

const DEFAULT_TOOLS = FEATURES.reduce((acc, item) => {
  acc[item.key] = true;
  return acc;
}, {});

function nowLabel(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function relativeLabel(ts) {
  const date = new Date(ts);
  const diffMs = Date.now() - date.getTime();
  const mins = Math.floor(diffMs / 60000);

  if (mins < 1) {
    return "just now";
  }
  if (mins < 60) {
    return `${mins} min ago`;
  }

  const today = new Date();
  if (today.toDateString() === date.toDateString()) {
    return `Today ${date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  }

  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function safeJsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

function buildFriendlyDetail(featureName, data, fallbackError) {
  if (fallbackError) {
    return [
      `Could not complete ${featureName}.`,
      `Reason: ${fallbackError}`,
      "Tip: make sure backend is running on localhost:3001."
    ];
  }

  const lines = [];
  if (data?.message) {
    lines.push(data.message);
  }
  if (data?.whatsappMessage) {
    lines.push(`Spoken response: ${data.whatsappMessage}`);
  }
  if (data?.audioUrl) {
    lines.push(`Audio link delivered: ${data.audioUrl}`);
  }
  if (Array.isArray(data?.missingEnvVars) && data.missingEnvVars.length > 0) {
    lines.push(`Simulation mode: missing ${data.missingEnvVars.join(", ")}`);
  }

  if (lines.length === 0) {
    lines.push("Action completed with no extra details returned.");
  }

  return lines;
}

function Spinner() {
  return <span className="spinner" aria-hidden />;
}

function StatusDot({ status }) {
  return <span className={`dot ${status}`} aria-hidden />;
}

function firstNameFromFullName(fullName) {
  const value = String(fullName || "").trim();
  if (!value) {
    return "Agent";
  }
  return value.split(/\s+/)[0];
}

function App() {
  const savedAgent = safeJsonParse(localStorage.getItem(STORAGE_KEYS.agent), null);
  const savedTools = safeJsonParse(localStorage.getItem(STORAGE_KEYS.tools), null);
  const savedLogs = safeJsonParse(localStorage.getItem(STORAGE_KEYS.logs), null);

  const [screen, setScreen] = useState(savedAgent ? "dashboard" : "onboarding");
  const [step, setStep] = useState(1);
  const [slideDirection, setSlideDirection] = useState("forward");
  const [agent, setAgent] = useState(savedAgent || DEFAULT_AGENT);
  const [selectedTools, setSelectedTools] = useState(savedTools || DEFAULT_TOOLS);
  const [activeFilter, setActiveFilter] = useState("all");
  const [expandedEntry, setExpandedEntry] = useState("");
  const [toast, setToast] = useState({ visible: false, message: "", type: "error" });

  const [busy, setBusy] = useState(
    FEATURES.reduce((acc, item) => {
      acc[item.key] = false;
      return acc;
    }, {})
  );

  const [buttonState, setButtonState] = useState(
    FEATURES.reduce((acc, item) => {
      acc[item.key] = "idle";
      return acc;
    }, {})
  );

  const [activity, setActivity] = useState(savedLogs || []);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.agent, JSON.stringify(agent));
  }, [agent]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.tools, JSON.stringify(selectedTools));
  }, [selectedTools]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.logs, JSON.stringify(activity));
  }, [activity]);

  useEffect(() => {
    if (!toast.visible) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setToast({ visible: false, message: "", type: "error" });
    }, 2800);

    return () => clearTimeout(timer);
  }, [toast]);

  const cards = useMemo(() => FEATURES.filter((item) => selectedTools[item.key]), [selectedTools]);

  const cardActivity = useMemo(() => {
    return FEATURES.reduce((acc, feature) => {
      acc[feature.key] = activity
        .filter((entry) => entry.featureKey === feature.key)
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 3);
      return acc;
    }, {});
  }, [activity]);

  const filteredActivity = useMemo(() => {
    const sorted = [...activity].sort((a, b) => b.ts - a.ts);
    if (activeFilter === "all") {
      return sorted;
    }
    return sorted.filter((entry) => entry.featureKey === activeFilter);
  }, [activity, activeFilter]);

  const activeCount = Object.values(busy).filter(Boolean).length;

  const totalRuns = activity.length;
  const successRuns = activity.filter((item) => item.status === "success").length;
  const warningRuns = activity.filter((item) => item.status === "warning").length;

  function transitionTo(next) {
    setScreen(next);
  }

  function showBackendToast() {
    setToast({
      visible: true,
      type: "error",
      message: "Couldn't connect - check your backend is running on localhost:3001"
    });
  }

  function pushActivity(feature, status, preview, responseData, fallbackError) {
    const entry = {
      id: `${feature.key}-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      featureKey: feature.key,
      featureName: feature.name,
      icon: feature.icon,
      status,
      ts: Date.now(),
      preview,
      responseData,
      detailLines: buildFriendlyDetail(feature.name, responseData, fallbackError)
    };

    setActivity((prev) => [entry, ...prev]);
  }

  async function postRequest(endpoint, payload) {
    const response = await fetch(`${BACKEND_URL}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const err = new Error(data.error || data.message || `Request failed (${response.status})`);
      err.status = response.status;
      throw err;
    }

    return data;
  }

  async function runPassiveListener(feature) {
    const basePayload = {
      ...feature.payload,
      agentName: agent.fullName
    };

    await postRequest(feature.fallbackEndpoint, {
      ...basePayload,
      ...feature.startPayload
    });

    await postRequest(feature.fallbackEndpoint, {
      ...basePayload,
      ...feature.chunkPayload
    });

    return postRequest(feature.fallbackEndpoint, basePayload);
  }

  async function runFeature(feature) {
    setBusy((prev) => ({ ...prev, [feature.key]: true }));
    setButtonState((prev) => ({ ...prev, [feature.key]: "idle" }));

    try {
      let data;

      if (feature.key === "passiveListener") {
        try {
          data = await postRequest(feature.endpoint, {
            ...feature.payload,
            agentName: agent.fullName
          });
        } catch (error) {
          if (error.status === 404) {
            data = await runPassiveListener(feature);
          } else {
            throw error;
          }
        }
      } else {
        try {
          data = await postRequest(feature.endpoint, {
            ...feature.payload,
            agentName: agent.fullName
          });
        } catch (error) {
          if (error.status === 404) {
            data = await postRequest(feature.fallbackEndpoint, {
              ...feature.payload,
              agentName: agent.fullName
            });
          } else {
            throw error;
          }
        }
      }

      const warning = Boolean(data?.simulated);
      const status = warning ? "warning" : "success";
      const preview = warning
        ? "Completed in simulation mode"
        : data?.message || data?.whatsappMessage || "Completed successfully";

      pushActivity(feature, status, preview, data, "");
      setButtonState((prev) => ({ ...prev, [feature.key]: warning ? "success" : "success" }));
    } catch (error) {
      const unreachable = error instanceof TypeError || /Failed to fetch/i.test(String(error?.message));
      const preview = unreachable ? "Backend unavailable" : error.message || "Action failed";

      pushActivity(feature, "error", preview, null, preview);
      setButtonState((prev) => ({ ...prev, [feature.key]: "error" }));

      if (unreachable) {
        showBackendToast();
      } else {
        setToast({
          visible: true,
          type: "error",
          message: `Something went wrong: ${preview}`
        });
      }
    } finally {
      setBusy((prev) => ({ ...prev, [feature.key]: false }));
      setTimeout(() => {
        setButtonState((prev) => ({ ...prev, [feature.key]: "idle" }));
      }, 1500);
    }
  }

  function toggleTool(key) {
    setSelectedTools((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function clearHistory() {
    const confirmed = window.confirm("Clear all activity history? This cannot be undone.");
    if (!confirmed) {
      return;
    }
    setActivity([]);
    setExpandedEntry("");
  }

  function nextStep() {
    setSlideDirection("forward");
    setStep((prev) => Math.min(3, prev + 1));
  }

  function prevStep() {
    setSlideDirection("backward");
    setStep((prev) => Math.max(1, prev - 1));
  }

  function launchDashboard() {
    transitionTo("dashboard");
  }

  function screenClass(name) {
    return `screen ${screen === name ? "active" : ""}`;
  }

  const tabs = [
    { key: "all", label: "All" },
    { key: "openHouse", label: "Open House" },
    { key: "voiceListing", label: "Voice" },
    { key: "morningBriefing", label: "Briefing" },
    { key: "pocketCard", label: "Pocket Card" },
    { key: "passiveListener", label: "Listener" }
  ];

  const firstName = firstNameFromFullName(agent.fullName);

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div>
          <p className="eyebrow">Lofty AI Field Copilot</p>
          <h1>Welcome back, {firstName}</h1>
        </div>

        <div className="top-actions">
          <button
            type="button"
            className={`chip ${agent.liveMode ? "on pulse" : "off"}`}
            onClick={() => setAgent((prev) => ({ ...prev, liveMode: !prev.liveMode }))}
          >
            Live Mode {agent.liveMode ? "ACTIVE" : "OFF"}
          </button>
          <button
            type="button"
            className={`chip ${agent.listening ? "on pulse" : "off"}`}
            onClick={() => setAgent((prev) => ({ ...prev, listening: !prev.listening }))}
          >
            Listening {agent.listening ? "ACTIVE" : "OFF"}
          </button>
        </div>
      </header>

      <nav className="main-nav">
        <button
          type="button"
          className={screen === "onboarding" ? "active" : ""}
          onClick={() => transitionTo("onboarding")}
        >
          Welcome
        </button>
        <button
          type="button"
          className={screen === "dashboard" ? "active" : ""}
          onClick={() => transitionTo("dashboard")}
        >
          Dashboard
        </button>
        <button
          type="button"
          className={screen === "activity" ? "active" : ""}
          onClick={() => transitionTo("activity")}
        >
          Activity Log
        </button>
      </nav>

      <main className="screen-wrap">
        <section className={screenClass("onboarding")}>
          <div className={`wizard ${slideDirection === "forward" ? "slide-forward" : "slide-backward"}`}>
            <div className="wizard-head">
              <div className="wizard-progress">
                <span style={{ width: `${(step / 3) * 100}%` }} />
              </div>
              <p>Step {step} of 3</p>
            </div>

            {step === 1 ? (
              <div className="wizard-panel">
                <h2>Welcome to your AI real estate sidekick</h2>
                <p>
                  Automate open house follow-ups, listing capture, and morning prep with one clean workflow.
                </p>
                <div className="feature-badges">
                  {FEATURES.map((feature) => (
                    <span key={feature.key} className={`badge ${feature.color}`}>
                      {feature.icon} {feature.name}
                    </span>
                  ))}
                </div>
                <button type="button" className="btn primary" onClick={nextStep}>
                  Start Setup
                </button>
              </div>
            ) : null}

            {step === 2 ? (
              <div className="wizard-panel">
                <h2>Agent Profile</h2>
                <p>This is saved locally and reused automatically next time.</p>
                <div className="form-grid">
                  <label>
                    Full name
                    <input
                      value={agent.fullName}
                      onChange={(event) => setAgent((prev) => ({ ...prev, fullName: event.target.value }))}
                    />
                  </label>
                  <label>
                    Phone
                    <input
                      value={agent.phone}
                      onChange={(event) => setAgent((prev) => ({ ...prev, phone: event.target.value }))}
                    />
                  </label>
                  <label>
                    CRM username
                    <input
                      value={agent.username}
                      onChange={(event) => setAgent((prev) => ({ ...prev, username: event.target.value }))}
                    />
                  </label>
                </div>

                <button
                  type="button"
                  className={`toggle ${agent.liveMode ? "on" : "off"}`}
                  onClick={() => setAgent((prev) => ({ ...prev, liveMode: !prev.liveMode }))}
                >
                  <span>Enable Live Mode by default</span>
                  <span className="pill">
                    <span />
                  </span>
                </button>

                <div className="wizard-actions">
                  <button type="button" className="btn ghost" onClick={prevStep}>
                    Back
                  </button>
                  <button type="button" className="btn primary" onClick={nextStep}>
                    Continue
                  </button>
                </div>
              </div>
            ) : null}

            {step === 3 ? (
              <div className="wizard-panel">
                <h2>Choose Dashboard Tools</h2>
                <p>Pick the cards to show in your daily cockpit.</p>

                <div className="tool-select-grid">
                  {FEATURES.map((feature) => (
                    <button
                      key={feature.key}
                      type="button"
                      className={`tool-select ${selectedTools[feature.key] ? "selected" : ""}`}
                      onClick={() => toggleTool(feature.key)}
                    >
                      <span>{feature.icon}</span>
                      <strong>{feature.name}</strong>
                    </button>
                  ))}
                </div>

                <div className="wizard-actions">
                  <button type="button" className="btn ghost" onClick={prevStep}>
                    Back
                  </button>
                  <button type="button" className="btn primary" onClick={launchDashboard}>
                    Launch Dashboard
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </section>

        <section className={screenClass("dashboard")}>
          <div className="metrics-row">
            <article>
              <span>Total Runs</span>
              <strong>{totalRuns}</strong>
            </article>
            <article>
              <span>Success</span>
              <strong>{successRuns}</strong>
            </article>
            <article>
              <span>Warnings</span>
              <strong>{warningRuns}</strong>
            </article>
            <article>
              <span>Active Jobs</span>
              <strong>{activeCount}</strong>
            </article>
          </div>

          <div className="cards-grid">
            {cards.map((feature) => {
              const isBusy = busy[feature.key];
              const state = buttonState[feature.key];
              const entries = cardActivity[feature.key] || [];

              return (
                <article
                  key={feature.key}
                  className={`tool-card ${feature.color} ${isBusy ? "running" : ""}`}
                >
                  <div className="tool-card-head">
                    <h3>
                      <span>{feature.icon}</span>
                      {feature.name}
                    </h3>
                    <small>{feature.endpoint}</small>
                  </div>

                  <button
                    type="button"
                    className={`run-btn ${state}`}
                    onClick={() => runFeature(feature)}
                    disabled={isBusy}
                  >
                    {isBusy ? (
                      <>
                        <Spinner /> Running...
                      </>
                    ) : state === "success" ? (
                      "✓"
                    ) : state === "error" ? (
                      "×"
                    ) : (
                      feature.button
                    )}
                  </button>

                  <div className="card-feed">
                    <p>Recent Activity</p>
                    {entries.length === 0 ? (
                      <div className="empty-state">
                        <span>{feature.icon}</span>
                        <p>No runs yet - hit the button to get started</p>
                      </div>
                    ) : (
                      entries.map((entry) => (
                        <div key={entry.id} className="card-entry slide-in">
                          <StatusDot status={entry.status} />
                          <div>
                            <strong>{entry.preview}</strong>
                            <small>{relativeLabel(entry.ts)}</small>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        <section className={screenClass("activity")}>
          <div className="activity-top">
            <div className="tabs">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  className={activeFilter === tab.key ? "active" : ""}
                  onClick={() => setActiveFilter(tab.key)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button type="button" className="btn danger" onClick={clearHistory}>
              Clear History
            </button>
          </div>

          <div className="activity-list">
            {filteredActivity.length === 0 ? (
              <div className="history-empty">No activity yet. Run a tool from the dashboard.</div>
            ) : (
              filteredActivity.map((entry) => {
                const open = expandedEntry === entry.id;
                return (
                  <article
                    key={entry.id}
                    className={`history-entry ${open ? "open" : ""}`}
                    onClick={() => setExpandedEntry(open ? "" : entry.id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        setExpandedEntry(open ? "" : entry.id);
                      }
                    }}
                  >
                    <div className="history-main">
                      <span className="history-icon">{entry.icon}</span>
                      <div>
                        <h4>{entry.featureName}</h4>
                        <p>{entry.preview}</p>
                      </div>
                      <span className={`badge-status ${entry.status}`}>{entry.status}</span>
                      <time>
                        {nowLabel(entry.ts)}
                        <small>{relativeLabel(entry.ts)}</small>
                      </time>
                    </div>

                    {open ? (
                      <div className="history-detail">
                        {entry.detailLines.map((line) => (
                          <p key={`${entry.id}-${line}`}>{line}</p>
                        ))}
                      </div>
                    ) : null}
                  </article>
                );
              })
            )}
          </div>
        </section>
      </main>

      <div className={`toast ${toast.visible ? "show" : ""} ${toast.type}`}>{toast.message}</div>
    </div>
  );
}

export default App;