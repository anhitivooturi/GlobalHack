import { useEffect, useMemo, useRef, useState } from "react";

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || "";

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

const GEOLOCATION_OPTIONS = {
  enableHighAccuracy: true,
  timeout: 12000,
  maximumAge: 30000
};

function timeStamp() {
  return new Date().toLocaleTimeString();
}

function formatDwellLabel(totalMinutes) {
  const minutes = Math.max(0, Number(totalMinutes) || 0);
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;

  if (hours > 0) {
    return `${hours}h ${remainingMinutes}m`;
  }

  return `${remainingMinutes}m`;
}

function shortAddressLabel(address) {
  if (!address) {
    return "current address";
  }

  return address.split(",")[0];
}

function formatElapsedDuration(totalSeconds) {
  const seconds = Math.max(0, Number(totalSeconds) || 0);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${remainingSeconds}s`;
  }

  if (minutes > 0) {
    return `${minutes}m ${remainingSeconds}s`;
  }

  return `${remainingSeconds}s`;
}

function metersPerSecondToMph(value) {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    return 0;
  }

  return numericValue * 2.2369362921;
}

function StatusBadge({ value }) {
  return <span className={`status-badge ${value ? "on" : "off"}`}>{value ? "ON" : "OFF"}</span>;
}

function FeatureButton({ title, subtitle, buttonText, busy, onClick, logs, children }) {
  return (
    <section className="trigger-card">
      <div className="trigger-head">
        <h3>{title}</h3>
        <p>{subtitle}</p>
      </div>

      {children ? <div className="trigger-fields">{children}</div> : null}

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
  const [status, setStatus] = useState({ liveMode: false, isListening: false, selectedProfile: null });
  const [statusError, setStatusError] = useState("");
  const [profilesState, setProfilesState] = useState({
    source: "mock",
    profiles: [],
    selectedProfileId: "agent-james-rivera"
  });
  const [geoState, setGeoState] = useState({
    loading: false,
    error: "",
    coords: null,
    address: "",
    lastUpdated: null
  });
  const [gpsWatcherState, setGpsWatcherState] = useState({
    active: false,
    speedMph: 0,
    lastTriggeredFeature: null
  });
  const [dwellTracker, setDwellTracker] = useState({
    active: false,
    startedAt: null
  });
  const [clockTick, setClockTick] = useState(Date.now());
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
  const [forms, setForms] = useState(() => structuredClone(DEMO_DATA));
  const gpsLastSentAtRef = useRef(0);
  const gpsWatchIdRef = useRef(null);

  const backendLabel = useMemo(
    () => (BACKEND_URL ? BACKEND_URL.replace(/^https?:\/\//, "") : "same-origin proxy"),
    []
  );
  const selectedProfile =
    profilesState.profiles.find((profile) => profile.id === profilesState.selectedProfileId) ||
    status.selectedProfile || {
      id: "demo-agent",
      name: "Demo Agent",
      phone: "Not synced",
      market: "Demo market",
      teamName: "Lofty demo team",
      role: "Agent"
    };
  const trackedDwellSeconds = dwellTracker.active && dwellTracker.startedAt
    ? Math.max(0, Math.floor((clockTick - new Date(dwellTracker.startedAt).getTime()) / 1000))
    : Number(forms.openhouse.dwellMinutes || 0) * 60;
  const trackedDwellMinutes = dwellTracker.active && dwellTracker.startedAt
    ? Math.max(0, Math.floor((clockTick - new Date(dwellTracker.startedAt).getTime()) / 60000))
    : Number(forms.openhouse.dwellMinutes || 0);
  const geolocationLabel = geoState.coords
    ? `${geoState.coords.lat.toFixed(5)}, ${geoState.coords.lng.toFixed(5)}${geoState.address ? ` • ${geoState.address}` : ""}`
    : "No live location loaded yet";

  useEffect(() => {
    if (!dwellTracker.active) {
      return undefined;
    }

    const timer = setInterval(() => {
      setClockTick(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, [dwellTracker.active]);

  useEffect(() => {
    if (!dwellTracker.active) {
      return;
    }

    setForms((prev) => ({
      ...prev,
      openhouse: {
        ...prev.openhouse,
        dwellMinutes: String(trackedDwellMinutes)
      }
    }));
  }, [dwellTracker.active, trackedDwellMinutes]);

  async function pollProfiles() {
    try {
      const response = await fetch(`${BACKEND_URL}/demo/profiles`);
      if (!response.ok) {
        throw new Error(`Profiles error ${response.status}`);
      }
      const data = await response.json();
      setProfilesState({
        source: data.source || "mock",
        profiles: data.profiles || [],
        selectedProfileId:
          data.selectedProfileId ||
          data.profiles?.[0]?.id ||
          "agent-james-rivera"
      });
    } catch (_error) {
      // Keep current state if profile fetch fails.
    }
  }

  function pushLog(feature, text) {
    setLogs((prev) => ({
      ...prev,
      [feature]: [{ time: timeStamp(), text }, ...prev[feature]].slice(0, 10)
    }));
  }

  function updateFeatureValue(feature, field, value) {
    setForms((prev) => ({
      ...prev,
      [feature]: {
        ...prev[feature],
        [field]: value
      }
    }));
  }

  function applyCoordsToFeature(feature, coords, labelOverride) {
    setForms((prev) => {
      const nextFeature = {
        ...prev[feature],
        lat: coords.lat.toFixed(6),
        lng: coords.lng.toFixed(6)
      };

      if ("address" in nextFeature && labelOverride) {
        nextFeature.address = labelOverride;
      }

      return {
        ...prev,
        [feature]: nextFeature
      };
    });
  }

  function applySharedLocation(coords, labelOverride = "Current location") {
    applyCoordsToFeature("openhouse", coords, labelOverride);
    applyCoordsToFeature("pocketcard", coords, labelOverride);
  }

  function getCurrentBrowserLocation() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error("This browser does not support geolocation."));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          resolve({
            lat: position.coords.latitude,
            lng: position.coords.longitude
          });
        },
        (error) => {
          reject(new Error(error.message || "Unable to read your location."));
        },
        GEOLOCATION_OPTIONS
      );
    });
  }

  async function syncSharedLocation() {
    setGeoState((prev) => ({
      ...prev,
      loading: true,
      error: ""
    }));

    try {
      const coords = await getCurrentBrowserLocation();
      const contextResponse = await fetch(`${BACKEND_URL}/context/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          profileId: selectedProfile.id,
          lat: coords.lat,
          lng: coords.lng,
          address: "Current location"
        })
      });

      if (!contextResponse.ok) {
        throw new Error(`Location sync error ${contextResponse.status}`);
      }
      const contextData = await contextResponse.json();
      const resolvedAddress = contextData.currentAddress || "Current location";
      applySharedLocation(coords, resolvedAddress);

      setGeoState({
        loading: false,
        error: "",
        coords,
        address: resolvedAddress,
        lastUpdated: new Date().toISOString()
      });
      return coords;
    } catch (error) {
      setGeoState((prev) => ({
        ...prev,
        loading: false,
        error: error.message
      }));
      throw error;
    }
  }

  async function startDwellAtCurrentLocation() {
    try {
      const coords = geoState.coords || (await syncSharedLocation());
      applySharedLocation(coords);
      const startedAt = new Date().toISOString();
      setDwellTracker({
        active: true,
        startedAt
      });
      updateFeatureValue("openhouse", "dwellMinutes", "0");
      pushLog("openhouse", "Started a live dwell timer at your current browser location.");
    } catch (_error) {
      pushLog("openhouse", "Error - Could not start dwell tracking from your current location.");
    }
  }

  function useTrackedDwellTime() {
    updateFeatureValue("openhouse", "dwellMinutes", String(trackedDwellMinutes));
  }

  function stopDwellTracking() {
    updateFeatureValue("openhouse", "dwellMinutes", String(trackedDwellMinutes));
    setDwellTracker({
      active: false,
      startedAt: null
    });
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
        isListening: Boolean(data.isListening),
        selectedProfile: data.selectedProfile || null,
        selectedProfileLocation: data.selectedProfileLocation || null,
        selectedProfileSummary: data.selectedProfileSummary || null
      });
      if (data.selectedProfileLocation?.lat && data.selectedProfileLocation?.lng) {
        const coords = {
          lat: Number(data.selectedProfileLocation.lat),
          lng: Number(data.selectedProfileLocation.lng)
        };
        applySharedLocation(coords, data.selectedProfileLocation.address || "Current location");
        setGeoState((prev) => ({
          ...prev,
          coords,
          address: data.selectedProfileLocation.address || prev.address,
          lastUpdated: data.selectedProfileLocation.updatedAt || prev.lastUpdated
        }));
      } else {
        setGeoState((prev) => ({
          ...prev,
          coords: null,
          address: "",
        }));
      }
      setStatusError("");
    } catch (_error) {
      setStatusError("Unable to load /status");
    }
  }

  useEffect(() => {
    pollProfiles();
    pollStatus();
    const timer = setInterval(() => {
      pollProfiles();
      pollStatus();
    }, 3000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!navigator.geolocation || !selectedProfile?.id) {
      return undefined;
    }

    const handlePosition = async (position) => {
      const now = Date.now();
      if (now - gpsLastSentAtRef.current < 9500) {
        return;
      }
      gpsLastSentAtRef.current = now;

      const coords = {
        lat: position.coords.latitude,
        lng: position.coords.longitude
      };
      const speedMph = metersPerSecondToMph(position.coords.speed);

      try {
        const data = await post("/location/update", {
          profileId: selectedProfile.id,
          lat: coords.lat,
          lng: coords.lng,
          speed: speedMph,
          bluetoothConnected: Boolean(forms.driving.bluetoothConnected),
          timestamp: new Date().toISOString()
        });

        const resolvedAddress = data.currentAddress || "Current location";
        applySharedLocation(coords, resolvedAddress);
        setGeoState((prev) => ({
          ...prev,
          coords,
          address: resolvedAddress,
          lastUpdated: new Date().toISOString(),
          error: ""
        }));
        setGpsWatcherState({
          active: true,
          speedMph,
          lastTriggeredFeature: data.triggeredFeature || null
        });

        if (data.triggeredFeature) {
          pushLog(
            data.triggeredFeature,
            `Auto-triggered from live GPS update${data.triggerResult?.message ? ` - ${data.triggerResult.message}` : ""}`
          );
          pollStatus();
        }
      } catch (error) {
        setGpsWatcherState((prev) => ({
          ...prev,
          active: true,
          speedMph
        }));
        setGeoState((prev) => ({
          ...prev,
          error: error.message || "GPS update failed."
        }));
      }
    };

    gpsWatchIdRef.current = navigator.geolocation.watchPosition(
      (position) => {
        handlePosition(position);
      },
      (error) => {
        setGpsWatcherState((prev) => ({
          ...prev,
          active: false
        }));
        setGeoState((prev) => ({
          ...prev,
          error: error.message || "GPS watch failed."
        }));
      },
      GEOLOCATION_OPTIONS
    );

    setGpsWatcherState((prev) => ({
      ...prev,
      active: true
    }));

    return () => {
      if (gpsWatchIdRef.current !== null) {
        navigator.geolocation.clearWatch(gpsWatchIdRef.current);
      }
    };
  }, [selectedProfile?.id, forms.driving.bluetoothConnected]);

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

  async function selectProfile(profileId) {
    try {
      const data = await post("/demo/profiles/select", { profileId });
      setProfilesState((prev) => ({
        ...prev,
        selectedProfileId: profileId
      }));
      if (data.locationContext?.lat && data.locationContext?.lng) {
        const coords = {
          lat: Number(data.locationContext.lat),
          lng: Number(data.locationContext.lng)
        };
        applySharedLocation(coords, data.locationContext.address || "Current location");
        setGeoState((prev) => ({
          ...prev,
          coords,
          address: data.locationContext.address || prev.address,
          lastUpdated: data.locationContext.updatedAt || prev.lastUpdated,
          error: ""
        }));
      } else {
        setGeoState((prev) => ({
          ...prev,
          coords: null,
          address: "",
          error: ""
        }));
      }
      await pollProfiles();
      await pollStatus();
    } catch (error) {
      pushLog("driving", `Error - ${error.message}`);
    }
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
        ...forms.openhouse,
        lat: Number(forms.openhouse.lat),
        lng: Number(forms.openhouse.lng),
        dwellMinutes: dwellTracker.active ? trackedDwellMinutes : Number(forms.openhouse.dwellMinutes),
        agentName: selectedProfile.name,
        profileId: selectedProfile.id
      },
      dwellTracker.active
        ? `Triggered live dwell flow for ${shortAddressLabel(forms.openhouse.address)}`
        : `Simulated arrival at ${shortAddressLabel(forms.openhouse.address)}`
    );
    pollStatus();
  }

  async function runVoiceListing() {
    await runFeature(
      "voicelisting",
      "/trigger/voicelisting",
      {
        ...forms.voicelisting,
        agentName: selectedProfile.name,
        profileId: selectedProfile.id
      },
      `Simulated voice listing for ${shortAddressLabel(forms.voicelisting.address)}`
    );
  }

  async function runDriving() {
    await runFeature(
      "driving",
      "/trigger/driving",
      {
        ...forms.driving,
        speed: Number(forms.driving.speed),
        bluetoothConnected: Boolean(forms.driving.bluetoothConnected),
        agentName: selectedProfile.name,
        profileId: selectedProfile.id
      },
      `Simulated driving briefing for ${selectedProfile.name}`
    );
  }

  async function runPocketCard() {
    await runFeature(
      "pocketcard",
      "/trigger/pocketcard",
      {
        ...forms.pocketcard,
        lat: Number(forms.pocketcard.lat),
        lng: Number(forms.pocketcard.lng),
        agentName: selectedProfile.name,
        profileId: selectedProfile.id
      },
      `Simulated pocket card for ${shortAddressLabel(forms.pocketcard.address)}`
    );
  }

  async function runPassiveListener() {
    setBusy((prev) => ({ ...prev, listener: true }));
    try {
      await post("/trigger/listener", {
        action: "start",
        agentName: selectedProfile.name,
        profileId: selectedProfile.id,
        ...forms.listener
      });

      await post("/trigger/listener", {
        action: "chunk",
        agentName: selectedProfile.name,
        profileId: selectedProfile.id,
        ...forms.listener,
        transcriptChunk: forms.listener.transcriptChunk
      });

      const finalResponse = await post("/trigger/listener", {
        action: "stop",
        agentName: selectedProfile.name,
        profileId: selectedProfile.id,
        ...forms.listener
      });

      const audio = finalResponse.audioUrl ? ` | audio: ${finalResponse.audioUrl}` : "";
      const recapPreview = finalResponse.actionChecklist || finalResponse.message || `Simulated passive listener follow-up for ${selectedProfile.name}`;
      pushLog("listener", `${recapPreview}${audio}`);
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
            Agent: {selectedProfile.name} | Phone: {selectedProfile.phone} | Backend: {backendLabel}
          </p>
          <div className="header-panels">
          <div className="global-location-panel">
            <label className="field">
              <span>Demo Agent Profile</span>
              <select
                value={profilesState.selectedProfileId}
                onChange={(event) => selectProfile(event.target.value)}
              >
                {profilesState.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name} - {profile.role || profile.market || "Demo profile"}
                  </option>
                ))}
              </select>
            </label>
            <p className="helper-copy">
              Data source: {profilesState.source === "supabase" ? "Supabase demo CRM" : "Local demo fallback"} • Market: {selectedProfile.market || "Austin"} • Team: {selectedProfile.teamName || "Lofty demo team"}
            </p>
            {status.selectedProfileSummary ? (
              <p className="helper-copy">
                Overdue tasks: {status.selectedProfileSummary.overdueTaskCount} • Hot leads: {status.selectedProfileSummary.hotLeadCount}
              </p>
            ) : null}
          </div>
          <div className="global-location-panel">
            <div className="helper-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={syncSharedLocation}
                disabled={geoState.loading}
              >
                {geoState.loading ? "Syncing location..." : "Use My Phone Location For All Features"}
              </button>
            </div>
            <p className="helper-copy">
              Shared device location: {geolocationLabel}
              {geoState.lastUpdated ? ` • updated ${new Date(geoState.lastUpdated).toLocaleTimeString()}` : ""}
            </p>
            <p className="helper-copy">
              GPS watcher: {gpsWatcherState.active ? "active" : "inactive"} • Speed: {Math.round(gpsWatcherState.speedMph)} mph
              {gpsWatcherState.lastTriggeredFeature ? ` • Last auto-trigger: ${gpsWatcherState.lastTriggeredFeature}` : ""}
            </p>
            {geoState.error ? <p className="helper-error">{geoState.error}</p> : null}
          </div>
          </div>
        </div>
        <div className="status-box">
          <div>
            liveMode <StatusBadge value={status.liveMode} />
          </div>
          <div>
            isListening <StatusBadge value={status.isListening} />
          </div>
          <div>
            supabase <StatusBadge value={profilesState.source === "supabase"} />
          </div>
          <div>
            gps <StatusBadge value={gpsWatcherState.active} />
          </div>
          {statusError ? <p className="status-error">{statusError}</p> : null}
        </div>
      </header>

      <main className="trigger-grid">
        <FeatureButton
          title="Feature 1 - Open House Live Mode"
          subtitle={`Use demo coordinates or your current browser location for ${selectedProfile.name}. You can also start a live dwell timer here and send the actual elapsed time.`}
          buttonText={
            dwellTracker.active
              ? `Send live dwell update for ${shortAddressLabel(forms.openhouse.address)}`
              : `Simulate arrival at ${shortAddressLabel(forms.openhouse.address)}`
          }
          busy={busy.openhouse}
          onClick={runOpenHouse}
          logs={logs.openhouse}
        >
          <div className="helper-panel">
            <div className="helper-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={startDwellAtCurrentLocation}
                disabled={geoState.loading}
              >
                Start Dwell Timer Here
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={useTrackedDwellTime}
                disabled={!dwellTracker.active}
              >
                Use Elapsed Time
              </button>
              <button
                type="button"
                className="secondary-button ghost"
                onClick={stopDwellTracking}
                disabled={!dwellTracker.active}
              >
                Stop Timer
              </button>
            </div>
            <p className="helper-copy">
              This feature uses the shared device location above.
            </p>
            <p className="helper-copy">
              Dwell timer: {dwellTracker.active ? `running for ${formatElapsedDuration(trackedDwellSeconds)}` : "not running"}
            </p>
          </div>
          <label className="field">
            <span>Address</span>
            <input
              value={forms.openhouse.address}
              onChange={(event) => updateFeatureValue("openhouse", "address", event.target.value)}
            />
          </label>
          <div className="field-row">
            <label className="field">
              <span>Latitude</span>
              <input
                value={forms.openhouse.lat}
                onChange={(event) => updateFeatureValue("openhouse", "lat", event.target.value)}
              />
            </label>
            <label className="field">
              <span>Longitude</span>
              <input
                value={forms.openhouse.lng}
                onChange={(event) => updateFeatureValue("openhouse", "lng", event.target.value)}
              />
            </label>
            <label className="field">
              <span>Dwell Minutes</span>
              <input
                type="number"
                min="0"
                max="120"
                value={forms.openhouse.dwellMinutes}
                onChange={(event) =>
                  updateFeatureValue("openhouse", "dwellMinutes", event.target.value)
                }
              />
            </label>
          </div>
        </FeatureButton>

        <FeatureButton
          title="Feature 2 - Voice Listing"
          subtitle={`Simulate listing voice memo capture for ${selectedProfile.name} using the current property draft.`}
          buttonText={`Generate listing for ${shortAddressLabel(forms.voicelisting.address)}`}
          busy={busy.voicelisting}
          onClick={runVoiceListing}
          logs={logs.voicelisting}
        >
          <label className="field">
            <span>Address</span>
            <input
              value={forms.voicelisting.address}
              onChange={(event) =>
                updateFeatureValue("voicelisting", "address", event.target.value)
              }
            />
          </label>
          <label className="field">
            <span>Transcript</span>
            <textarea
              rows="4"
              value={forms.voicelisting.transcribedText}
              onChange={(event) =>
                updateFeatureValue("voicelisting", "transcribedText", event.target.value)
              }
            />
          </label>
        </FeatureButton>

        <FeatureButton
          title="Feature 3 - Driving Briefing"
          subtitle={`Simulates drive context so the backend can generate the real briefing from ${selectedProfile.name}'s tasks and hot leads.`}
          buttonText={`Brief ${selectedProfile.name} now`}
          busy={busy.driving}
          onClick={runDriving}
          logs={logs.driving}
        >
          <div className="field-row">
            <label className="field">
              <span>Speed</span>
              <input
                type="number"
                min="0"
                value={forms.driving.speed}
                onChange={(event) => updateFeatureValue("driving", "speed", event.target.value)}
              />
            </label>
            <label className="field checkbox-field">
              <span>Bluetooth Connected</span>
              <input
                type="checkbox"
                checked={Boolean(forms.driving.bluetoothConnected)}
                onChange={(event) =>
                  updateFeatureValue("driving", "bluetoothConnected", event.target.checked)
                }
              />
            </label>
          </div>
        </FeatureButton>

        <FeatureButton
          title="Feature 4 - Pocket Card"
          subtitle={`Use the demo pin or your live location to generate a nearby pocket card for ${selectedProfile.name}.`}
          buttonText={`Generate pocket card near ${shortAddressLabel(forms.pocketcard.address)}`}
          busy={busy.pocketcard}
          onClick={runPocketCard}
          logs={logs.pocketcard}
        >
          <div className="helper-panel">
            <p className="helper-copy">This feature also reuses the shared device location above.</p>
          </div>
          <label className="field">
            <span>Address Label</span>
            <input
              value={forms.pocketcard.address}
              onChange={(event) => updateFeatureValue("pocketcard", "address", event.target.value)}
            />
          </label>
          <div className="field-row">
            <label className="field">
              <span>Latitude</span>
              <input
                value={forms.pocketcard.lat}
                onChange={(event) => updateFeatureValue("pocketcard", "lat", event.target.value)}
              />
            </label>
            <label className="field">
              <span>Longitude</span>
              <input
                value={forms.pocketcard.lng}
                onChange={(event) => updateFeatureValue("pocketcard", "lng", event.target.value)}
              />
            </label>
          </div>
        </FeatureButton>

        <FeatureButton
          title="Feature 5 - Passive Listener"
          subtitle={`Runs start/chunk/stop and sends a post-showing follow-up draft for ${selectedProfile.name}.`}
          buttonText={`Run listener flow for ${selectedProfile.name}`}
          busy={busy.listener}
          onClick={runPassiveListener}
          logs={logs.listener}
        >
          <label className="field">
            <span>Conversation Chunk</span>
            <textarea
              rows="4"
              value={forms.listener.transcriptChunk}
              onChange={(event) =>
                updateFeatureValue("listener", "transcriptChunk", event.target.value)
              }
            />
          </label>
        </FeatureButton>
      </main>
    </div>
  );
}
