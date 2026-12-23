# GoldenHour — full-stack crash response platform
Node.js + Express backend (REST + Server-Sent Events, JSON-file storage) and a Leaflet map dashboard.

## Run
    npm install
    npm start        # http://localhost:3000

## SOS mode (location-aware)
Press **SOS — use my live location**. The browser reads your GPS, the server loads real hospitals within 15 km from
OpenStreetMap (Overpass API, needs internet), stations one ambulance at each hospital, then dispatches the nearest
free ambulance and routes to the nearest suitable hospital. Results show distances and ETA.
- OpenStreetMap has no live bed/blood data, so those values are estimates (marked "est."); hospitals tagged `emergency=yes` are treated as trauma-capable.
- If the lookup fails (offline), it falls back to simulated hospitals around you and shows a warning.
- Ambulances are simulated units; connect real fleet GPS to use real vehicles.
- Moving to a new city (12+ km away) reloads hospitals, but never while an incident is active.

## More features
- **Road routing:** ambulances follow real roads (OSRM public server; set `OSRM_URL` to use your own). Falls back to straight-line if unreachable. The public OSRM server is for light/demo use only.
- **Crash-detected countdown:** a phone-sensor spike (or "Simulate phone crash detection") shows a 20 s "I'm OK — cancel" screen with beeps before any alert is sent.
- **Run demo scenario:** one click fires fleet+2 crashes around the map centre: the fleet fills, a moderate case queues, then a critical one jumps the queue. Pan the map or press SOS first to choose the area.
- **Live metrics:** incidents, average time-to-dispatch and ETA (simulation values, not field data).

## Use
1. Click the map (or "Use my GPS") to set a crash location, set impact force, press **Send crash alert**.
2. Server scores severity, picks the nearest free ambulance, chooses a trauma-capable hospital with open bays, and pre-alerts it.
3. Watch the ambulance travel (sped up 20x for demos): En route → On scene → Transporting → At hospital.
4. If every ambulance is busy, the incident waits in a priority queue (most severe first, then oldest) and is dispatched automatically the moment a unit frees up.
5. Hospitals can change bay availability live (+/−). On a phone (HTTPS required by browsers), "Enable phone crash detection" uses real motion sensors.

## API
- POST /api/crash {lat,lng,g,occupants,source}  → creates incident + dispatch
- GET  /api/state, GET /api/stream (SSE live updates)
- POST /api/incidents/:id/close, POST /api/hospitals/:id {bays,blood}, POST /api/reset

## Config
Seed city centre, speed and demo speed-up are at the top of server.js. Delete data.json to reset.
Note: severity rules and travel times are simplified prototype logic, not clinical or measured values.

## Role screens & analytics
- `/` Dispatch map · `/driver.html` ambulance driver view (brief + navigation links) · `/hospital.html` incoming patients + readiness controls · `/analytics.html` black-spot map and vehicle-type table.
- Analytics: "Load sample history" creates **synthetic** records (clearly labelled, hidden from the live dashboard) so the page is not empty in a demo.

## Deploy online (Render, free)
1. Create a GitHub repo and push this folder (`git init && git add . && git commit -m init && git push`).
2. On render.com: **New → Blueprint**, pick the repo (it reads `render.yaml`). Or **New → Web Service**: build `npm install`, start `npm start`.
3. Open the HTTPS link Render gives you: GPS and phone sensors work on phones over HTTPS.
4. `ADMIN_KEY` is generated for you (Render → Environment). The Reset and sample-data buttons ask for it.
Notes: the free tier sleeps when idle (first load takes ~30 s: open it before presenting) and its disk is wiped on redeploy, so data resets. Alert creation is rate-limited to 40/min per IP. There is no user login: add authentication before any real use.
