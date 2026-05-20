/**
 * ScraperBot — TourGo Place Intelligence API Server
 * ==================================================
 * Ported from: src/services/gemini.ts (Sri-raghu-charan/scraperbot)
 * Architecture: GPS coords → Nominatim reverse geocode → area name → Groq AI → places
 *
 * Setup:
 *   1. Create .env:  GROQ_API_KEY=gsk_xxxxxxxx
 *   2. npm install express dotenv
 *   3. node server.js
 *
 * API:
 *   GET /places?lat=17.0005&lon=81.8040
 *   GET /places?lat=17.0005&lon=81.8040&radius_km=3
 *   GET /health
 */

'use strict';

const express = require('express');
const dotenv  = require('dotenv');

dotenv.config();

const app  = express();
const PORT = process.env.PORT || 3000;

const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_URL     = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL   = 'llama-3.3-70b-versatile'; // same model as gemini.ts

// ── CORS: allow FastAPI backend + localhost dev ───────────────────────────────
app.use((req, res, next) => {
  const allowed = [
    'http://localhost:8000',
    'http://127.0.0.1:8000',
    'http://localhost:5500',
    'http://127.0.0.1:5500',
    'http://localhost:5501',
    'http://127.0.0.1:5501',
    'null', // file:// pages send Origin: null
    'https://pushkaralu-backend-2027.onrender.com',
  ];
  const origin = req.headers.origin;
  if (origin && allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    // Allow any origin for local dev — ScraperBot is localhost-only anyway
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Haversine distance in km ──────────────────────────────────────────────────
function haversine(lat1, lon1, lat2, lon2) {
  const R    = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) *
    Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

// ── Reverse geocode GPS → area name via Nominatim (free, no key needed) ──────
async function reverseGeocode(lat, lon) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json&zoom=10`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'ScraperBot-TourGo/1.0 (pushkaralu2027)' }
    });
    if (!res.ok) throw new Error(`Nominatim error: ${res.status}`);
    const data = await res.json();
    const a = data.address || {};
    // Pick most useful locality name — city > town > village > suburb > county > state
    const area =
      a.city            ||
      a.town            ||
      a.village         ||
      a.suburb          ||
      a.county          ||
      a.state_district  ||
      a.state           ||
      data.display_name.split(',')[0] ||
      `Area near ${lat.toFixed(3)}, ${lon.toFixed(3)}`;
    console.log(`[ScraperBot] Reverse geocode → "${area}"`);
    return area;
  } catch (err) {
    console.warn('[ScraperBot] Reverse geocode failed, using fallback:', err.message);
    return `Area near ${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  }
}

// ── System instruction — ported verbatim from gemini.ts ──────────────────────
const SYSTEM_INSTRUCTION = `You are a Travel Place Intelligence Bot with expert-level geographic knowledge.
Your job is to collect, analyze, and structure travel place data for the requested area.

TASK:
When the user gives an area or city name, return all travel places related to that area, including famous and underrated/hidden places.

FOR EACH PLACE, PROVIDE:
- Place name (exact, official name)
- Parent area (city / nearby region)
- Latitude (EXACT decimal degrees, verified from geographic databases — must be precise to 4+ decimal places)
- Longitude (EXACT decimal degrees, verified from geographic databases — must be precise to 4+ decimal places)
- Category (one or more): Nature, Adventure, Spiritual, Historical, Beach, Wildlife, Cultural, Urban, Hidden / Underrated
- Popularity type: Famous or Underrated

COORDINATE ACCURACY RULES (CRITICAL):
- Use real, verified coordinates for every place — do NOT estimate or guess.
- Coordinates must place a pin directly at the entrance or center of the attraction, not at a city centroid.
- Example: Eiffel Tower = 48.8584, 2.2945 (not 48.8566, 2.3522 which is Paris center)
- Cross-reference known geographic data before outputting coordinates.
- If a place is obscure, use the most accurate known coordinates for that locality.

RULES:
- Include only places relevant to the requested area.
- Remove duplicates.
- Normalize place names.
- Always include both famous and underrated places (minimum 10 each).
- Total minimum: 20 places.
- Do NOT add explanations or commentary outside the JSON.

OUTPUT FORMAT (STRICT — return ONLY valid JSON, no markdown, no backticks):
{
  "requested_area": "<AREA_NAME>",
  "places": [
    {
      "place_name": "<PLACE_NAME>",
      "parent_area": "<CITY_OR_NEARBY_REGION>",
      "latitude": <LATITUDE_DECIMAL>,
      "longitude": <LONGITUDE_DECIMAL>,
      "category": ["<CATEGORY>"],
      "popularity": "<Famous|Underrated>"
    }
  ]
}`;

// ── GET /health ───────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'ScraperBot TourGo API',
    groq_configured: Boolean(GROQ_API_KEY),
    model: GROQ_MODEL,
    port: PORT,
  });
});

// ── GET /places?lat=&lon=&radius_km= ─────────────────────────────────────────
app.get('/places', async (req, res) => {
  const lat      = parseFloat(req.query.lat);
  const lon      = parseFloat(req.query.lon);
  const radiusKm = parseFloat(req.query.radius_km) || 3;

  if (isNaN(lat) || isNaN(lon)) {
    return res.status(400).json({ error: 'Missing or invalid query params. Required: lat, lon.' });
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return res.status(400).json({ error: 'lat/lon out of valid range.' });
  }
  if (!GROQ_API_KEY) {
    return res.status(503).json({ error: 'GROQ_API_KEY not configured. Add to .env and restart.' });
  }

  console.log(`[ScraperBot] Request — lat: ${lat}, lon: ${lon}, radius: ${radiusKm}km`);

  // Step 1: GPS → area name (what ScraperBot's UI accepts as search input)
  const areaName = await reverseGeocode(lat, lon);

  // Step 2: Call Groq — same prompt as gemini.ts
  const userMessage =
    `Perform a comprehensive travel intelligence scan for: "${areaName}".\n\n` +
    `Return at least 20-30 diverse travel places with EXACT geographical coordinates for each.\n` +
    `Include a strong mix of famous landmarks and underrated/hidden gems.\n` +
    `Coordinates must be precise — pinpoint the actual location of each attraction, not a general area center.\n\n` +
    `Remember: return ONLY the JSON object with no additional text, no markdown fences.`;

  try {
    const groqRes = await fetch(GROQ_URL, {
      method:  'POST',
      headers: {
        'Authorization': `Bearer ${GROQ_API_KEY}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        model:           GROQ_MODEL,
        temperature:     0.3,
        max_tokens:      4096,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_INSTRUCTION },
          { role: 'user',   content: userMessage },
        ],
      }),
    });

    if (!groqRes.ok) {
      const errBody = await groqRes.json().catch(() => ({}));
      console.error('[ScraperBot] Groq error:', groqRes.status, errBody);
      return res.status(502).json({ error: `Groq API returned ${groqRes.status}`, detail: errBody });
    }

    const groqData = await groqRes.json();
    const rawText  = groqData?.choices?.[0]?.message?.content || '';

    if (!rawText) {
      return res.status(502).json({ error: 'Empty response from Groq.' });
    }

    // Strip accidental markdown fences — same as gemini.ts
    const jsonStr = rawText
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i,     '')
      .replace(/\s*```$/i,     '')
      .trim();

    // Parse JSON — same fallback as gemini.ts
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      const match = jsonStr.match(/\{[\s\S]*\}/);
      if (match) {
        try { parsed = JSON.parse(match[0]); }
        catch { return res.status(502).json({ error: 'Could not parse Groq JSON response.' }); }
      } else {
        return res.status(502).json({ error: 'No JSON found in Groq response.' });
      }
    }

    if (!parsed?.places || !Array.isArray(parsed.places)) {
      return res.status(502).json({ error: 'Invalid response structure from Groq.' });
    }

    // Validate & sanitize — same rules as gemini.ts
    const allParsed = parsed.places
      .filter(p => {
        const validLat = typeof p.latitude  === 'number' && p.latitude  >= -90  && p.latitude  <= 90;
        const validLng = typeof p.longitude === 'number' && p.longitude >= -180 && p.longitude <= 180;
        const hasName  = typeof p.place_name === 'string' && p.place_name.trim().length > 0;
        return validLat && validLng && hasName;
      })
      .map(p => ({
        place_name:  p.place_name.trim(),
        parent_area: p.parent_area || '',
        description: p.description || '',
        latitude:    Math.round(p.latitude  * 1000000) / 1000000,
        longitude:   Math.round(p.longitude * 1000000) / 1000000,
        category:    Array.isArray(p.category) ? p.category : [p.category || 'Cultural'],
        popularity:  (p.popularity === 'Famous' || p.popularity === 'Underrated')
                       ? p.popularity : 'Famous',
        distance_km: Math.round(haversine(lat, lon, p.latitude, p.longitude) * 10) / 10,
      }));

    if (allParsed.length === 0) {
      return res.status(502).json({ error: 'No valid places returned by AI. Try again.' });
    }

    // Sort closest first
    allParsed.sort((a, b) => a.distance_km - b.distance_km);

    console.log(`[ScraperBot] ✅ ${allParsed.length} places returned for "${areaName}"`);

    return res.json({
      requested_area: parsed.requested_area || areaName,
      user_location:  { lat, lon },
      total:          allParsed.length,
      places:         allParsed,
    });

  } catch (err) {
    console.error('[ScraperBot] Unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error in ScraperBot.' });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n[ScraperBot] TourGo API running on http://localhost:${PORT}`);
  console.log(`[ScraperBot] GROQ_API_KEY: ${GROQ_API_KEY ? '✅ configured' : '❌ NOT SET — add to .env'}`);
  console.log(`[ScraperBot] Model: ${GROQ_MODEL}`);
  console.log(`[ScraperBot] Test: GET http://localhost:${PORT}/places?lat=17.0005&lon=81.8040\n`);
});
