# GeoTimeline — Google Timeline-Style Exact Location Tracker

A full-stack location timeline web application that tracks your exact position (`latitude`, `longitude`, GPS accuracy radius, DMS format, speed, and altitude), segments movement into **Visits** and **Trips**, and renders your daily history on an interactive map.

## Features

- **Exact Live Coordinates HUD**: Displays live `LAT`, `LNG` (6–7 decimal precision), `±Accuracy (m)`, DMS coordinates, speed, altitude, one-click `Copy Lat,Lng`, and `Maps ↗` deep link.
- **Live GPS Tracking (`navigator.geolocation`)**: Continuous `watchPosition` tracking with high-accuracy mode, configurable distance logging interval, and pulsing live GPS marker + accuracy radius circle.
- **Google Timeline Segmentation**: Automatically clusters stationary GPS pings into **Visits** (places stayed with arrival/departure times, duration, editable place name & category) and **Trips** (routes with distance, duration, average speed, and inferred travel mode: Walking / Cycling / Driving).
- **Interactive Map & Click Inspector**: Powered by Leaflet (with an offline HTML5 Canvas fallback). Click anywhere on the map to inspect exact coordinates and save pins directly to your timeline.
- **Day Switcher & Route Replay**: Navigate day-by-day or view All Days, and scrub or replay your chronological path across the map.
- **Persistent Storage & Export/Import**: Saves points to `data/timeline.json` via a zero-dependency Node.js backend, with **JSON**, **GeoJSON**, and **GPX** export plus JSON import.
- **Simulator & Sample Day**: Built-in walk simulator and sample-day generator for testing on desktop devices without moving.

## Quick Start

```bash
npm start
```

### Always-Running Background Coordinate Logger (Windows)

Run the standalone Windows Location Service tracker to continuously fetch your exact `lat, lng` coordinates and write them into `output/`:

```bash
npm run tracker
```

It automatically creates and updates:
- `output/coordinates-latest.json` — Latest exact `lat`, `lng`, `accuracy`, `dms`, `googleMapsUrl`, and `timestamp`
- `output/coordinates-log.csv` — Chronological CSV log of coordinates
- `output/coordinates-log.jsonl` — Line-delimited JSON stream of coordinates

It also syncs each new fix into the running GeoTimeline server (`http://localhost:3005` / `TIMELINE_API_URL`) and `data/timeline.json`.

Then open [http://localhost:3000](http://localhost:3000) in your browser and allow location access when prompted.

> Note: Modern browsers allow Geolocation on `http://localhost` and `https://` origins.

## Run Tests

```bash
npm test
```

## API Overview

- `GET /api/health` — Server health and total recorded point count
- `GET /api/timeline?date=YYYY-MM-DD|all` — Segmented visits, trips, daily summary, and day index
- `GET /api/points?date=YYYY-MM-DD|all` — Raw recorded coordinates
- `POST /api/points` — Log a location (`lat`, `lng`, `accuracy`, `altitude`, `speed`, `timestamp`, `label`, `category`, `source`)
- `POST /api/points/batch` — Bulk import points
- `PATCH /api/places/:placeKey` — Rename or categorize a place
- `DELETE /api/points?date=YYYY-MM-DD` or `?all=true` — Clear points
- `POST /api/demo` — Generate a realistic sample day around given coordinates
- `GET /api/export?format=json|geojson|gpx&date=YYYY-MM-DD|all` — Download timeline data
"# Timeline-" 
