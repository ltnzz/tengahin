(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.Tengahin = root.Tengahin || {};
    root.Tengahin.Validators = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const VALID_MODES = Object.freeze(["fair", "efficient", "centroid", "custom"]);
  const AUTO_MODES = Object.freeze(["fair", "efficient", "centroid"]);
  const VALID_METRICS = Object.freeze(["road", "straight"]);
  const MAX_LABEL_LENGTH = 80;
  const MIN_PAX = 1;
  const MAX_PAX = 50;
  const MAX_POINTS = 30;

  function isValidLat(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= -90 && value <= 90;
  }

  function isValidLng(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= -180 && value <= 180;
  }

  function isValidCoordPair(lat, lng) {
    return isValidLat(lat) && isValidLng(lng);
  }

  function sanitizeLabel(raw, fallback) {
    if (typeof raw !== "string") return fallback;
    const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
    if (!cleaned) return fallback;
    return cleaned.slice(0, MAX_LABEL_LENGTH);
  }

  function sanitizePax(raw) {
    const num = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(num)) return MIN_PAX;
    const rounded = Math.round(num);
    if (rounded < MIN_PAX) return MIN_PAX;
    if (rounded > MAX_PAX) return MAX_PAX;
    return rounded;
  }

  function normalizeMode(raw, allowCustom) {
    if (typeof raw === "string") {
      if (allowCustom && VALID_MODES.includes(raw)) return raw;
      if (AUTO_MODES.includes(raw)) return raw;
    }
    return "fair";
  }

  function normalizeMetric(raw) {
    return typeof raw === "string" && VALID_METRICS.includes(raw) ? raw : "road";
  }

  function normalizePoint(raw, index, createIdFn) {
    if (!raw || typeof raw !== "object") return null;
    const lat = typeof raw.lat === "number" ? raw.lat : Number(raw.lat);
    const lng = typeof raw.lng === "number" ? raw.lng : Number(raw.lng);
    if (!isValidCoordPair(lat, lng)) return null;

    const id =
      typeof raw.id === "string" && raw.id.trim().length > 0
        ? raw.id.trim().slice(0, 64)
        : createIdFn();
    const fallbackLabel = `Titik ${index + 1}`;
    return {
      id,
      label: sanitizeLabel(raw.label, fallbackLabel),
      lat,
      lng,
      pax: sanitizePax(raw.pax),
    };
  }

  function normalizePointsList(rawList, createIdFn) {
    if (!Array.isArray(rawList)) return [];
    const result = [];
    const seenIds = new Set();
    for (let i = 0; i < rawList.length && result.length < MAX_POINTS; i++) {
      const normalized = normalizePoint(rawList[i], result.length, createIdFn);
      if (!normalized) continue;
      if (seenIds.has(normalized.id)) {
        normalized.id = createIdFn();
      }
      seenIds.add(normalized.id);
      result.push(normalized);
    }
    return result;
  }

  function makeFavoriteKey(label, lat, lng) {
    return `${sanitizeLabel(label, "lokasi").toLowerCase()}|${lat.toFixed(4)}|${lng.toFixed(4)}`;
  }

  function normalizeFavoritesList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const result = [];
    const seenKeys = new Set();
    for (let i = 0; i < rawList.length && result.length < 50; i++) {
      const item = rawList[i];
      if (!item || typeof item !== "object") continue;
      const lat = typeof item.lat === "number" ? item.lat : Number(item.lat);
      const lng = typeof item.lng === "number" ? item.lng : Number(item.lng);
      if (!isValidCoordPair(lat, lng)) continue;
      const label = sanitizeLabel(item.label, "");
      if (!label) continue;
      const key = makeFavoriteKey(label, lat, lng);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      result.push({ key, label, lat, lng });
    }
    return result;
  }

  function normalizeCustomTarget(raw) {
    if (!raw || typeof raw !== "object") return null;
    const lat = typeof raw.lat === "number" ? raw.lat : Number(raw.lat);
    const lng = typeof raw.lng === "number" ? raw.lng : Number(raw.lng);
    if (!isValidCoordPair(lat, lng)) return null;
    return {
      label: sanitizeLabel(raw.label, "Titik Pilihan Manual"),
      lat,
      lng,
    };
  }

  /**
   * Parses direct coordinate text or Google Maps URLs containing coordinates.
   * Examples supported:
   * - "-6.17539, 106.82715" or "-6.17539 106.82715"
   * - "https://www.google.com/maps/place/.../@-6.17539,106.82715,15z/data=!3d-6.17!4d106.82"
   * - "https://maps.google.com/?q=-6.17539,106.82715"
   */
  function parseCoordinateOrMapsInput(input) {
    if (typeof input !== "string") return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    // 1. Google Maps exact pin entity coordinates (!3dLAT!4dLNG) take priority over viewport @LAT,LNG
    const entityMatches = Array.from(
      trimmed.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)
    );
    if (entityMatches.length > 0) {
      const last = entityMatches[entityMatches.length - 1];
      const lat = Number(last[1]);
      const lng = Number(last[2]);
      if (isValidCoordPair(lat, lng)) {
        const placeMatch = trimmed.match(/\/maps\/place\/([^/@?]+)/i);
        const rawName = placeMatch ? decodeURIComponent(placeMatch[1].replace(/\+/g, " ")) : "";
        return {
          lat,
          lng,
          label: sanitizeLabel(rawName, `${lat.toFixed(5)}, ${lng.toFixed(5)}`),
          source: "gmaps-url",
        };
      }
    }

    // 2. Google Maps / OpenStreetMap URL patterns: @lat,lng or ?q=lat,lng or ll=lat,lng
    const urlCoordMatch =
      trimmed.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) ||
      trimmed.match(/[?&](?:q|query|ll|destination|origin)=(-?\d+(?:\.\d+)?)(?:,|%2C)(-?\d+(?:\.\d+)?)/i) ||
      trimmed.match(/#map=\d+\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/);
    if (urlCoordMatch) {
      const lat = Number(urlCoordMatch[1]);
      const lng = Number(urlCoordMatch[2]);
      if (isValidCoordPair(lat, lng)) {
        const placeMatch = trimmed.match(/\/maps\/place\/([^/@?]+)/i);
        const rawName = placeMatch ? decodeURIComponent(placeMatch[1].replace(/\+/g, " ")) : "";
        return {
          lat,
          lng,
          label: sanitizeLabel(rawName, `${lat.toFixed(5)}, ${lng.toFixed(5)}`),
          source: "map-url",
        };
      }
    }

    // 3. Raw "lat, lng" or "lat lng" pair
    const directMatch = trimmed.match(
      /^(-?\d{1,2}(?:\.\d+)?)\s*(?:,|;|\s)\s*(-?\d{1,3}(?:\.\d+)?)$/
    );
    if (directMatch) {
      const lat = Number(directMatch[1]);
      const lng = Number(directMatch[2]);
      if (isValidCoordPair(lat, lng)) {
        return {
          lat,
          lng,
          label: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
          source: "coords",
        };
      }
    }

    return null;
  }

  function normalizeNominatimSearchItems(rawArray, fallbackQuery) {
    if (!Array.isArray(rawArray)) return [];
    const results = [];
    for (let i = 0; i < rawArray.length; i++) {
      const item = rawArray[i];
      if (!item || typeof item !== "object") continue;
      const lat = Number(item.lat);
      const lng = Number(item.lon);
      if (!isValidCoordPair(lat, lng)) continue;

      const displayName = typeof item.display_name === "string" ? item.display_name : "";
      const parts = displayName
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const rawPrimary = typeof item.name === "string" && item.name.trim() ? item.name.trim() : parts[0];
      const name = sanitizeLabel(rawPrimary, sanitizeLabel(fallbackQuery, "Lokasi"));
      const meta = parts
        .filter((p) => p.toLowerCase() !== name.toLowerCase())
        .slice(0, 3)
        .join(", ");

      results.push({
        name,
        meta,
        lat,
        lng,
        category: typeof item.category === "string" ? item.category : "",
        type: typeof item.type === "string" ? item.type : "",
      });
    }
    return results;
  }

  /**
   * Encodes scenario state into compact URL search params:
   * pts=Monas~-6.17539~106.82715~1|Blok M~-6.24418~106.79825~1
   */
  function encodeScenarioParams(stateSnapshot) {
    const params = new URLSearchParams();
    if (!stateSnapshot || !Array.isArray(stateSnapshot.points) || stateSnapshot.points.length === 0) {
      return "";
    }

    const encodedPts = stateSnapshot.points
      .slice(0, MAX_POINTS)
      .map((pt) => {
        const safeLabel = sanitizeLabel(pt.label, "Titik").replace(/[|~]/g, " ");
        const pax = sanitizePax(pt.pax);
        return `${safeLabel}~${pt.lat.toFixed(5)}~${pt.lng.toFixed(5)}~${pax}`;
      })
      .join("|");

    params.set("pts", encodedPts);
    params.set("mode", normalizeMode(stateSnapshot.mode, true));
    params.set("metric", normalizeMetric(stateSnapshot.metric));

    if (stateSnapshot.customTarget && isValidCoordPair(stateSnapshot.customTarget.lat, stateSnapshot.customTarget.lng)) {
      const c = stateSnapshot.customTarget;
      const safeCustomLabel = sanitizeLabel(c.label, "Titik Pilihan").replace(/[|~]/g, " ");
      params.set("custom", `${safeCustomLabel}~${c.lat.toFixed(5)}~${c.lng.toFixed(5)}`);
    }

    return params.toString();
  }

  function decodeScenarioParams(searchString, createIdFn) {
    if (typeof searchString !== "string" || !searchString.trim()) return null;
    try {
      const params = new URLSearchParams(searchString.startsWith("?") ? searchString.slice(1) : searchString);
      const ptsRaw = params.get("pts");
      if (!ptsRaw) return null;

      const entries = ptsRaw.split("|").filter(Boolean);
      const points = [];
      for (let i = 0; i < entries.length && points.length < MAX_POINTS; i++) {
        const parts = entries[i].split("~");
        if (parts.length < 3) continue;
        const pt = normalizePoint(
          {
            label: parts[0],
            lat: Number(parts[1]),
            lng: Number(parts[2]),
            pax: parts.length >= 4 ? Number(parts[3]) : 1,
          },
          points.length,
          createIdFn
        );
        if (pt) points.push(pt);
      }

      if (points.length === 0) return null;

      let customTarget = null;
      const customRaw = params.get("custom");
      if (customRaw) {
        const cParts = customRaw.split("~");
        if (cParts.length >= 3) {
          customTarget = normalizeCustomTarget({
            label: cParts[0],
            lat: Number(cParts[1]),
            lng: Number(cParts[2]),
          });
        }
      }

      const mode = normalizeMode(params.get("mode"), Boolean(customTarget));
      const metric = normalizeMetric(params.get("metric"));

      return { points, mode, metric, customTarget };
    } catch {
      return null;
    }
  }

  return Object.freeze({
    VALID_MODES,
    AUTO_MODES,
    VALID_METRICS,
    MAX_POINTS,
    MIN_PAX,
    MAX_PAX,
    isValidLat,
    isValidLng,
    isValidCoordPair,
    sanitizeLabel,
    sanitizePax,
    normalizeMode,
    normalizeMetric,
    normalizePoint,
    normalizePointsList,
    makeFavoriteKey,
    normalizeFavoritesList,
    normalizeCustomTarget,
    parseCoordinateOrMapsInput,
    normalizeNominatimSearchItems,
    encodeScenarioParams,
    decodeScenarioParams,
  });
});
