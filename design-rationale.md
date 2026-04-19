# Design Rationale - Realtongo

## Why WhatsApp as the interface
- Agents already live in WhatsApp, so there is no new app install or behavior change required to get value.
- Voice-native workflows matter in the field because agents are often driving, walking showings, or multitasking between clients.
- Text plus voice delivery makes the assistant feel like an operator in the loop instead of another dashboard widget.
- In the current demo, WhatsApp is also the fastest way for judges to feel the product on a real phone instead of through a simulated prototype only.

## Why this entry point
- The core idea is ambient AI: the assistant should act on context before the agent remembers to open the CRM.
- That means the best entry points are moments the agent already creates signal naturally:
  - staying at an open house
  - recording a voice note
  - sharing a location
  - starting to drive
  - finishing a showing
- We intentionally framed the AI as the orchestrator of those moments rather than a single "chatbot feature."

## What changed from the original concept
- The current build now uses live Twilio WhatsApp webhook handling for inbound text, audio, and location.
- Passive Listener was extended into a WhatsApp-native flow with `begin listener` and `finish listener` commands plus real voice-note capture.
- Shared profile context and saved location moved into Supabase so the demo survives backend restarts and profile switches.
- Pocket Card now runs on Supabase-seeded demo MLS data for Arizona and Austin demo coverage, with a Zillow integration path retained in code.
- The system now includes more deterministic guardrails, retries, and fallbacks for listing generation, listener recaps, and briefing quality.

## Key trade-offs made
- WhatsApp vs native app:
  - WhatsApp wins for adoption and demo clarity.
  - A native mobile app would be stronger for persistent background location and offline reliability.
- Real phone location vs full production GPS:
  - We added real location sync from the browser/device for the demo.
  - Long-term, this should move to React Native background GPS for consistent field tracking.
- Supabase-seeded listing data vs live MLS:
  - Supabase-backed demo data gave us a stable, believable market layer during the hackathon.
  - A true production version should connect directly to Lofty or a live MLS feed.
- Fast AI orchestration vs perfect determinism:
  - Gemini/Vertex gave us speed and flexibility.
  - We added deterministic fallbacks in the most judge-visible flows where partial outputs would be too risky.

## How we would measure success
- Primary metric: percentage of agent actions completed without opening the Lofty app.
- Lead response time:
  - how quickly open house and inbound inquiries are handled when the agent is busy on-site.
- Voice note conversion rate:
  - how often a spoken property note turns into a usable listing draft.
- Showing follow-up completion rate:
  - how often the recap and buyer draft lead to an actual outbound follow-up within the same day.
- Agent NPS:
  - whether agents feel the assistant removes cognitive load instead of adding another system to manage.

## Which AI tools were used and how
- Vertex AI / Gemini 2.5 Flash:
  - primary reasoning layer for drafting, extracting intents, generating recaps, and producing feature responses.
- ElevenLabs:
  - outbound voice synthesis for Live Mode, Driving Briefing, and Passive Listener recap delivery.
- Voice transcription:
  - used for inbound WhatsApp voice-note handling and listener capture.
- Vector AI:
  - agent outreach and early validation across Reddit, LinkedIn, and X.
- Claude:
  - used during planning and iteration for prompt design, architecture thinking, and pitch/deck structuring.
