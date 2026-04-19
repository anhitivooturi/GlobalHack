import { useEffect, useMemo, useState } from "react";

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || "http://localhost:3001";

const DEMO_AGENT = {
  name: "James Rivera",
  phone: "+1 (512) 555-0192"
};

const DEMO_DATA = {
  openhouse: {
    leadName: "Ava Martinez",
    address: "847 Elm Drive, Austin, TX 78704",
    lat: 30.2516,
    lng: -97.7497,
    dwellMinutes: 33,
    propertyPrice: "$689,000",
    note: "GPS arrival and dwell threshold crossed"
  },
  voicelisting: {
    leadName: "Noah Patel",
    address: "2105 Bluebonnet Lane, Austin, TX 78703",
    propertyPrice: "$1,125,000",
    transcribedText:
      "Open concept with abundant natural light, recently renovated chef's kitchen with quartz counters, detached office casita, and a private backyard with mature oaks."
  },
  driving: {
    leadName: "Mia Thompson",
    address: "3908 Ridge Oak Drive, Austin, TX 78731",
    propertyPrice: "$955,000",
    speed: 38,
    bluetoothConnected: true,
    note: "Drive context active"
  },
  pocketcard: {
    leadName: "Ethan Brooks",
    address: "South Congress Ave, Austin, TX 78704",
    lat: 30.2501,
    lng: -97.7494,
    propertyPrice: "$742,500"
  },
  listener: {
    leadName: "Olivia Chen",
    address: "5207 Shoalwood Ave, Austin, TX 78756",
    propertyPrice: "$834,000",
    transcriptChunk:
      "Agent: I'll confirm the school district zoning and average utility range. Buyer: Great, and can you send nearby sold comps from the last 90 days? Agent: Absolutely, I'll send a full follow-up packet this evening."
  }
};

function timeStamp() {
  return new Date().toLocaleTimeString();
}

function StatusBadge({ value }) {
  return <span className={`status-badge ${value ? "on" : "off"}`}>{value ? "ON" : "OFF"}</span>;
}

function FeatureButton({ title, subtitle, buttonText, busy, onClick, logs }) {
  return (
    <section className="trigger-card">
      <div className="trigger-head">
        <h3>{title}</h3>
        <p>{subtitle}</p>
      </div>

      <button className="trigger-button" onClick={onClick} disabled={busy}>
        {busy ? "Running Flow..." : buttonText}
      </button>

      <div className="trigger-log">
        <p className="log-title">Recent Activity</p>
        {logs.length === 0 ? <p className="log-line empty">No runs yet.</p> : null}
        {logs.map((line, index) => (
          <p className="log-line" key={`${line.time}-${index}`}>
            <span>{line.time}</span>
            <strong>{line.text}</strong>
          </p>
        ))}
      </div>
    </section>
  );
}

export default function App() {
  const [status, setStatus] = useState({ liveMode: false, isListening: false });
  const [statusError, setStatusError] = useState("");
  const [busy, setBusy] = useState({
    openhouse: false,
    voicelisting: false,
    driving: false,
    pocketcard: false,
    listener: false
  });
  const [logs, setLogs] = useState({
    openhouse: [],
    voicelisting: [],
    driving: [],
    pocketcard: [],
    listener: []
  });

  const backendLabel = useMemo(() => BACKEND_URL.replace(/^https?:\/\//, ""), []);

  function pushLog(feature, text) {
    setLogs((prev) => ({
      ...prev,
      [feature]: [{ time: timeStamp(), text }, ...prev[feature]].slice(0, 10)
    }));
  }

  async function pollStatus() {
    try {
      const response = await fetch(`${BACKEND_URL}/status`);
      if (!response.ok) {
        throw new Error(`Status error ${response.status}`);
      }
      const data = await response.json();
      setStatus({
        liveMode: Boolean(data.liveMode),
        isListening: Boolean(data.isListening)
      });
      setStatusError("");
    } catch (_error) {
      setStatusError("Unable to load /status");
    }
  }

  useEffect(() => {
    pollStatus();
    const timer = setInterval(pollStatus, 3000);
    return () => clearInterval(timer);
  }, []);

  async function post(endpoint, payload) {
    const response = await fetch(`${BACKEND_URL}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || data.message || `Request failed: ${response.status}`);
    }
    return data;
  }

  async function runFeature(feature, endpoint, payload, successLabel) {
    setBusy((prev) => ({ ...prev, [feature]: true }));
    try {
      const data = await post(endpoint, payload);
      const message = data.message || data.whatsappMessage || "Flow completed";
      const audio = data.audioUrl ? ` | audio: ${data.audioUrl}` : "";
      pushLog(feature, `${successLabel} - ${message}${audio}`);
    } catch (error) {
      pushLog(feature, `Error - ${error.message}`);
    } finally {
      setBusy((prev) => ({ ...prev, [feature]: false }));
    }
  }

  async function runOpenHouse() {
    await runFeature(
      "openhouse",
      "/trigger/openhouse",
      {
        ...DEMO_DATA.openhouse,
        agentName: DEMO_AGENT.name
      },
      "Simulated arrival at 847 Elm Drive"
    );
    pollStatus();
  }

  async function runVoiceListing() {
    await runFeature(
      "voicelisting",
      "/trigger/voicelisting",
      {
        ...DEMO_DATA.voicelisting,
        agentName: DEMO_AGENT.name
      },
      "Simulated voice listing capture"
    );
  }

  async function runDriving() {
    const t1BriefingText =
      "James, drive briefing for 3908 Ridge Oak Drive listed at $955,000. Mia wants clarity on monthly payment scenarios, school zone boundaries, and move-in timeline flexibility. Lead with comps under one million and highlight curb appeal plus kitchen updates.";

    await runFeature(
      "driving",
      "/trigger/driving",
      {
        ...DEMO_DATA.driving,
        agentName: DEMO_AGENT.name,
        t1BriefingText
      },
      "Simulated drive start and T1 briefing"
    );
  }

  async function runPocketCard() {
    await runFeature(
      "pocketcard",
      "/trigger/pocketcard",
      {
        ...DEMO_DATA.pocketcard,
        agentName: DEMO_AGENT.name
      },
      "Simulated location pin trigger"
    );
  }

  async function runPassiveListener() {
    setBusy((prev) => ({ ...prev, listener: true }));
    try {
      await post("/trigger/listener", {
        action: "start",
        agentName: DEMO_AGENT.name,
        ...DEMO_DATA.listener
      });

      await post("/trigger/listener", {
        action: "chunk",
        agentName: DEMO_AGENT.name,
        ...DEMO_DATA.listener,
        transcriptChunk: DEMO_DATA.listener.transcriptChunk
      });

      const finalResponse = await post("/trigger/listener", {
        action: "stop",
        agentName: DEMO_AGENT.name,
        ...DEMO_DATA.listener
      });

      const audio = finalResponse.audioUrl ? ` | audio: ${finalResponse.audioUrl}` : "";
      pushLog("listener", `Simulated passive listener follow-up voice draft${audio}`);
      pollStatus();
    } catch (error) {
      pushLog("listener", `Error - ${error.message}`);
    } finally {
      setBusy((prev) => ({ ...prev, listener: false }));
    }
  }

  return (
    <div className="demo-page">
      <header className="demo-header">
        <div>
          <p className="eyebrow">Lofty AI Field Assistant Demo</p>
          <h1>One-Click Feature Simulator</h1>
          <p className="subtext">
            Agent: {DEMO_AGENT.name} | Phone: {DEMO_AGENT.phone} | Backend: {backendLabel}
          </p>
        </div>
        <div className="status-box">
          <div>
            liveMode <StatusBadge value={status.liveMode} />
          </div>
          <div>
            isListening <StatusBadge value={status.isListening} />
          </div>
          {statusError ? <p className="status-error">{statusError}</p> : null}
        </div>
      </header>

      <main className="trigger-grid">
        <FeatureButton
          title="Feature 1 - Open House Live Mode"
          subtitle="Simulate arrival at 847 Elm Drive, Austin. Sends Live Mode notification as WhatsApp audio."
          buttonText="Simulate arrival at 847 Elm Drive"
          busy={busy.openhouse}
          onClick={runOpenHouse}
          logs={logs.openhouse}
        />

        <FeatureButton
          title="Feature 2 - Voice Listing"
          subtitle="Simulate listing voice memo capture for an Austin property with realistic details."
          buttonText="Simulate voice listing capture"
          busy={busy.voicelisting}
          onClick={runVoiceListing}
          logs={logs.voicelisting}
        />

        <FeatureButton
          title="Feature 3 - Driving Briefing"
          subtitle="Uses Claude T1 briefing text and sends it as ElevenLabs-generated WhatsApp audio."
          buttonText="Simulate drive start briefing"
          busy={busy.driving}
          onClick={runDriving}
          logs={logs.driving}
        />

        <FeatureButton
          title="Feature 4 - Pocket Card"
          subtitle="Simulate map context trigger and send location support briefing."
          buttonText="Simulate pocket card pin"
          busy={busy.pocketcard}
          onClick={runPocketCard}
          logs={logs.pocketcard}
        />

        <FeatureButton
          title="Feature 5 - Passive Listener"
          subtitle="Runs start/chunk/stop and sends post-showing follow-up draft as WhatsApp audio."
          buttonText="Simulate passive listener flow"
          busy={busy.listener}
          onClick={runPassiveListener}
          logs={logs.listener}
        />
      </main>
    </div>
  );
}
