(function (root, factory) {
  "use strict";
  const Validators =
    typeof module !== "undefined" && module.exports
      ? require("./validators.js")
      : root.Tengahin.Validators;
  const Geometry =
    typeof module !== "undefined" && module.exports
      ? require("./geometry.js")
      : root.Tengahin.Geometry;

  const api = factory(Validators, Geometry);
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.Tengahin = root.Tengahin || {};
    root.Tengahin.Services = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Validators, Geometry) {
  "use strict";

  const NOMINATIM_BASE = "https://nominatim.openstreetmap.org";
  const OSRM_BASE = "https://router.project-osrm.org";
  const NOMINATIM_MIN_INTERVAL_MS = 1100;
  const NOMINATIM_TIMEOUT_MS = 8500;
  const OSRM_TABLE_TIMEOUT_MS = 9000;
  const OSRM_ROUTE_TIMEOUT_MS = 7000;
  const MAX_CACHE_ENTRIES = 200;

  const NON_TRANSIT_NAME_RE = /\b(?:stasiun\s+pompa|pompa\s+air|spbu|bahan\s+bakar|televisi|tv|radio|meteorologi)\b/i;
  const ALLOWED_TRANSIT_CATEGORIES = Object.freeze(["railway", "public_transport", "highway", "aeroway"]);
  const NEARBY_CATEGORIES = Object.freeze({
    transit: { label: "Stasiun / Halte", queries: ["stasiun", "halte"] },
    cafe: { label: "Kafe / Kopi", queries: ["cafe"] },
    food: { label: "Restoran / Makan", queries: ["restoran"] },
    mall: { label: "Mal", queries: ["mall"] },
    park: { label: "Taman", queries: ["taman"] },
  });

  function createLruCache(limit) {
    const map = new Map();
    return {
      get(key) {
        if (!map.has(key)) return undefined;
        const val = map.get(key);
        map.delete(key);
        map.set(key, val);
        return val;
      },
      set(key, val) {
        if (map.has(key)) map.delete(key);
        map.set(key, val);
        if (map.size > limit) {
          const oldestKey = map.keys().next().value;
          map.delete(oldestKey);
        }
      },
    };
  }

  const searchCache = createLruCache(MAX_CACHE_ENTRIES);
  const reverseCache = createLruCache(MAX_CACHE_ENTRIES);
  const nearbyCache = createLruCache(MAX_CACHE_ENTRIES);
  const routeLegCache = createLruCache(MAX_CACHE_ENTRIES);

  function createAbortError() {
    if (typeof DOMException !== "undefined") {
      return new DOMException("Permintaan dibatalkan", "AbortError");
    }
    const err = new Error("Permintaan dibatalkan");
    err.name = "AbortError";
    return err;
  }

  function isAbortError(err) {
    return Boolean(err && (err.name === "AbortError" || err.code === 20));
  }

  /**
   * Fetches JSON with combined caller AbortSignal + explicit timeout cleanup.
   */
  async function fetchJsonWithTimeout(url, timeoutMs, externalSignal) {
    if (externalSignal && externalSignal.aborted) {
      throw createAbortError();
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();

    if (externalSignal) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const headers =
        typeof window === "undefined"
          ? { Accept: "application/json", "User-Agent": "TengahinPersonalApp/1.0 (local-audit)" }
          : { Accept: "application/json" };
      const response = await fetch(url, {
        signal: controller.signal,
        headers,
      });
      if (!response.ok) {
        const httpErr = new Error(`HTTP ${response.status}`);
        httpErr.status = response.status;
        throw httpErr;
      }
      return await response.json();
    } catch (err) {
      if (timedOut) {
        const timeoutErr = new Error("Waktu koneksi habis");
        timeoutErr.name = "TimeoutError";
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timerId);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  // Serialized rate-limiter queue for Nominatim (strictly >= 1.1s spacing between uncached network calls)
  let nominatimChain = Promise.resolve();
  let lastNominatimCallAt = 0;

  function scheduleNominatim(taskFn, signal) {
    const run = async () => {
      if (signal && signal.aborted) {
        throw createAbortError();
      }
      const elapsed = Date.now() - lastNominatimCallAt;
      const waitMs = Math.max(0, NOMINATIM_MIN_INTERVAL_MS - elapsed);
      if (waitMs > 0) {
        await new Promise((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(id);
            reject(createAbortError());
          };
          const id = setTimeout(() => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve();
          }, waitMs);
          if (signal) {
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }
        });
      }
      if (signal && signal.aborted) {
        throw createAbortError();
      }
      lastNominatimCallAt = Date.now();
      return taskFn();
    };

    const resultPromise = nominatimChain.then(run, run);
    // Keep queue alive regardless of individual task failure
    nominatimChain = resultPromise.catch(() => undefined);
    return resultPromise;
  }

  async function searchPlaces(query, signal) {
    const normalizedQuery = Validators.sanitizeLabel(query, "");
    if (normalizedQuery.length < 2) return [];

    const cacheKey = normalizedQuery.toLowerCase();
    const cached = searchCache.get(cacheKey);
    if (cached) return cached;

    const params = new URLSearchParams({
      q: normalizedQuery,
      format: "jsonv2",
      limit: "6",
      countrycodes: "id",
      addressdetails: "1",
      "accept-language": "id",
    });

    const rawData = await scheduleNominatim(
      () => fetchJsonWithTimeout(`${NOMINATIM_BASE}/search?${params.toString()}`, NOMINATIM_TIMEOUT_MS, signal),
      signal
    );

    const items = Validators.normalizeNominatimSearchItems(rawData, normalizedQuery);
    searchCache.set(cacheKey, items);
    return items;
  }

  function extractAreaName(address, fallback) {
    if (!address || typeof address !== "object") return fallback;
    const primary =
      address.suburb ||
      address.neighbourhood ||
      address.village ||
      address.quarter ||
      address.road ||
      address.town ||
      address.city_district ||
      address.county;
    const secondary =
      address.city_district ||
      address.municipality ||
      address.city ||
      address.town ||
      address.county ||
      address.state_district;

    if (primary && secondary && primary !== secondary) {
      return Validators.sanitizeLabel(`${primary}, ${secondary}`, fallback);
    }
    return Validators.sanitizeLabel(primary || secondary || "", fallback);
  }

  async function reverseGeocode(lat, lng, signal) {
    const fallback = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    if (!Validators.isValidCoordPair(lat, lng)) return fallback;

    const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    const cached = reverseCache.get(cacheKey);
    if (cached) return cached;

    const params = new URLSearchParams({
      lat: lat.toFixed(6),
      lon: lng.toFixed(6),
      format: "jsonv2",
      zoom: "15",
      addressdetails: "1",
      "accept-language": "id",
    });

    const data = await scheduleNominatim(
      () => fetchJsonWithTimeout(`${NOMINATIM_BASE}/reverse?${params.toString()}`, NOMINATIM_TIMEOUT_MS, signal),
      signal
    );

    const areaName = extractAreaName(data && data.address, fallback);
    reverseCache.set(cacheKey, areaName);
    return areaName;
  }

  /**
   * Searches nearby places around `center` within ~1.8 km radius on demand.
   */
  async function searchNearbyVenues(center, categoryKey, signal) {
    if (!center || !Validators.isValidCoordPair(center.lat, center.lng)) return [];
    const category = NEARBY_CATEGORIES[categoryKey] || NEARBY_CATEGORIES.cafe;

    const cacheKey = `${categoryKey}|${center.lat.toFixed(3)},${center.lng.toFixed(3)}`;
    const cached = nearbyCache.get(cacheKey);
    if (cached) return cached;

    // ~1.8 km bounding box
    const deltaLat = 0.016;
    const deltaLng = 0.016 / Math.max(0.2, Math.cos((center.lat * Math.PI) / 180));
    const viewbox = [
      (center.lng - deltaLng).toFixed(5),
      (center.lat + deltaLat).toFixed(5),
      (center.lng + deltaLng).toFixed(5),
      (center.lat - deltaLat).toFixed(5),
    ].join(",");

    const collected = [];
    for (let qIdx = 0; qIdx < category.queries.length; qIdx++) {
      const q = category.queries[qIdx];
      const params = new URLSearchParams({
        q,
        format: "jsonv2",
        limit: "8",
        bounded: "1",
        viewbox,
        addressdetails: "1",
        "accept-language": "id",
      });
      const raw = await scheduleNominatim(
        () => fetchJsonWithTimeout(`${NOMINATIM_BASE}/search?${params.toString()}`, NOMINATIM_TIMEOUT_MS, signal),
        signal
      );
      const parsed = Validators.normalizeNominatimSearchItems(raw, q);
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        if (categoryKey === "transit") {
          if (NON_TRANSIT_NAME_RE.test(item.name)) continue;
          if (item.category && !ALLOWED_TRANSIT_CATEGORIES.includes(item.category)) continue;
        }
        const distKm = Geometry.haversineKm(center, item);
        if (distKm > 2.4) continue;
        const itemLower = item.name.toLowerCase();
        const dupRadiusKm = categoryKey === "transit" ? 0.35 : 0.14;
        const dupIdx = collected.findIndex((c) => {
          const d = Geometry.haversineKm(c, item);
          if (d >= dupRadiusKm) return false;
          const cLower = c.name.toLowerCase();
          return cLower === itemLower || cLower.includes(itemLower) || itemLower.includes(cLower);
        });
        if (dupIdx === -1) {
          collected.push({
            ...item,
            distanceFromMidKm: distKm,
            categoryKey,
          });
        } else if (
          item.name.length > collected[dupIdx].name.length ||
          (item.name.length === collected[dupIdx].name.length &&
            distKm < collected[dupIdx].distanceFromMidKm)
        ) {
          collected[dupIdx] = {
            ...item,
            distanceFromMidKm: Math.min(distKm, collected[dupIdx].distanceFromMidKm),
            categoryKey,
          };
        }
      }
      if (collected.length >= 6) break;
    }

    collected.sort((a, b) => a.distanceFromMidKm - b.distanceFromMidKm);
    const trimmed = collected.slice(0, 8);
    nearbyCache.set(cacheKey, trimmed);
    return trimmed;
  }

  /**
   * Evaluates road candidates via OSRM Table API in 1 HTTP call to find:
   * - road-optimal Fair point (minimizes worst-case travel time)
   * - road-optimal Efficient point (minimizes pax-weighted total travel time)
   * - road-snapped Centroid point
   */
  async function evaluateRoadMatrix(origins, candidates, signal) {
    if (!Array.isArray(origins) || origins.length < 2 || !Array.isArray(candidates) || candidates.length === 0) {
      return null;
    }

    // OSRM public demo limit is 100 coordinates total
    const maxCandidates = Math.max(1, Math.min(candidates.length, 90 - origins.length));
    const trimmedCandidates = candidates.slice(0, maxCandidates);

    const allCoords = origins
      .map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`)
      .concat(trimmedCandidates.map((c) => `${c.lng.toFixed(6)},${c.lat.toFixed(6)}`))
      .join(";");

    const sourceIndices = origins.map((_, i) => i).join(";");
    const destIndices = trimmedCandidates.map((_, j) => origins.length + j).join(";");

    const url = `${OSRM_BASE}/table/v1/driving/${allCoords}?sources=${sourceIndices}&destinations=${destIndices}&annotations=duration,distance`;
    const body = await fetchJsonWithTimeout(url, OSRM_TABLE_TIMEOUT_MS, signal);

    if (
      !body ||
      body.code !== "Ok" ||
      !Array.isArray(body.durations) ||
      !Array.isArray(body.distances) ||
      body.durations.length !== origins.length ||
      body.distances.length !== origins.length
    ) {
      throw new Error("Respons matriks rute tidak valid");
    }

    const evaluated = [];
    for (let j = 0; j < trimmedCandidates.length; j++) {
      const cand = trimmedCandidates[j];
      const destMeta = Array.isArray(body.destinations) ? body.destinations[j] : null;

      // Ignore candidates that snapped >2.5 km away (e.g. across open water)
      if (destMeta && typeof destMeta.distance === "number" && destMeta.distance > 2500) {
        continue;
      }

      let snappedLat = cand.lat;
      let snappedLng = cand.lng;
      if (
        destMeta &&
        Array.isArray(destMeta.location) &&
        destMeta.location.length === 2 &&
        Validators.isValidCoordPair(destMeta.location[1], destMeta.location[0])
      ) {
        snappedLng = destMeta.location[0];
        snappedLat = destMeta.location[1];
      }

      const legs = [];
      let reachable = true;
      let maxDur = -Infinity;
      let minDur = Infinity;
      let totalWeightedDur = 0;
      let totalWeightedKm = 0;

      for (let i = 0; i < origins.length; i++) {
        const durSec = body.durations[i] ? body.durations[i][j] : null;
        const distM = body.distances[i] ? body.distances[i][j] : null;
        if (
          typeof durSec !== "number" ||
          !Number.isFinite(durSec) ||
          typeof distM !== "number" ||
          !Number.isFinite(distM)
        ) {
          reachable = false;
          break;
        }
        const durationMin = durSec / 60;
        const roadKm = distM / 1000;
        const pax = typeof origins[i].pax === "number" && origins[i].pax > 0 ? origins[i].pax : 1;

        if (durationMin > maxDur) maxDur = durationMin;
        if (durationMin < minDur) minDur = durationMin;
        totalWeightedDur += durationMin * pax;
        totalWeightedKm += roadKm * pax;

        legs.push({ roadKm, durationMin });
      }

      if (!reachable) continue;

      evaluated.push({
        tag: cand.tag || "",
        lat: snappedLat,
        lng: snappedLng,
        legs,
        maxDur,
        spreadDur: maxDur - minDur,
        totalWeightedDur,
        totalWeightedKm,
      });
    }

    if (evaluated.length === 0) {
      throw new Error("Tidak ada rute jalan darat yang menghubungkan semua titik");
    }

    // Best Fair on road: minimize max duration, tie-break by spread + weighted total
    let bestFair = evaluated[0];
    for (let i = 1; i < evaluated.length; i++) {
      const c = evaluated[i];
      const scoreC = c.maxDur + 0.08 * c.spreadDur + 0.02 * (c.totalWeightedDur / origins.length);
      const scoreBest =
        bestFair.maxDur +
        0.08 * bestFair.spreadDur +
        0.02 * (bestFair.totalWeightedDur / origins.length);
      if (scoreC < scoreBest) {
        bestFair = c;
      }
    }

    // Best Efficient on road: minimize pax-weighted total duration, tie-break by maxDur
    let bestEfficient = evaluated[0];
    for (let i = 1; i < evaluated.length; i++) {
      const c = evaluated[i];
      const scoreC = c.totalWeightedDur + 0.05 * c.maxDur;
      const scoreBest = bestEfficient.totalWeightedDur + 0.05 * bestEfficient.maxDur;
      if (scoreC < scoreBest) {
        bestEfficient = c;
      }
    }

    // Centroid on road: candidate tagged geo-centroid if reachable, else closest evaluated to geo-centroid
    const centroidCand =
      evaluated.find((e) => e.tag === "geo-centroid") || evaluated[0];
    const customCand = evaluated.find((e) => e.tag === "custom-target") || null;

    return {
      fair: { lat: bestFair.lat, lng: bestFair.lng, legs: bestFair.legs },
      efficient: {
        lat: bestEfficient.lat,
        lng: bestEfficient.lng,
        legs: bestEfficient.legs,
      },
      centroid: {
        lat: centroidCand.lat,
        lng: centroidCand.lng,
        legs: centroidCand.legs,
      },
      custom: customCand
        ? { lat: customCand.lat, lng: customCand.lng, legs: customCand.legs }
        : null,
      evaluatedCount: evaluated.length,
    };
  }

  async function fetchSingleRouteLeg(origin, target, signal) {
    const key = `${origin.lat.toFixed(5)},${origin.lng.toFixed(5)}->${target.lat.toFixed(5)},${target.lng.toFixed(5)}`;
    const cached = routeLegCache.get(key);
    if (cached) return cached;

    const coords = `${origin.lng.toFixed(6)},${origin.lat.toFixed(6)};${target.lng.toFixed(6)},${target.lat.toFixed(6)}`;
    const url = `${OSRM_BASE}/route/v1/driving/${coords}?overview=simplified&geometries=geojson`;
    const body = await fetchJsonWithTimeout(url, OSRM_ROUTE_TIMEOUT_MS, signal);

    if (
      !body ||
      body.code !== "Ok" ||
      !Array.isArray(body.routes) ||
      body.routes.length === 0
    ) {
      throw new Error("Rute tidak tersedia");
    }

    const route = body.routes[0];
    if (
      typeof route.distance !== "number" ||
      !Number.isFinite(route.distance) ||
      typeof route.duration !== "number" ||
      !Number.isFinite(route.duration)
    ) {
      throw new Error("Data rute tidak lengkap");
    }

    const rawCoords =
      route.geometry && Array.isArray(route.geometry.coordinates)
        ? route.geometry.coordinates
        : [];
    const latLngPath = [];
    for (let i = 0; i < rawCoords.length; i++) {
      const pair = rawCoords[i];
      if (Array.isArray(pair) && pair.length >= 2 && Validators.isValidCoordPair(pair[1], pair[0])) {
        latLngPath.push([pair[1], pair[0]]);
      }
    }

    const legResult = {
      roadKm: route.distance / 1000,
      durationMin: route.duration / 60,
      path: latLngPath,
    };
    routeLegCache.set(key, legResult);
    return legResult;
  }

  /**
   * Fetches actual road polylines + exact distances & durations from all origins to a specific target.
   */
  async function fetchRoutesToTarget(origins, target, signal) {
    if (!Array.isArray(origins) || origins.length === 0 || !target) return null;
    const legs = await Promise.all(
      origins.map((origin) => fetchSingleRouteLeg(origin, target, signal))
    );
    return legs;
  }

  return Object.freeze({
    NEARBY_CATEGORIES,
    isAbortError,
    searchPlaces,
    reverseGeocode,
    searchNearbyVenues,
    evaluateRoadMatrix,
    fetchRoutesToTarget,
  });
});
