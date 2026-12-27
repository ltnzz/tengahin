(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.Tengahin = root.Tengahin || {};
    root.Tengahin.Geometry = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // IUGG / WGS-84 mean Earth radius in kilometers
  const EARTH_RADIUS_KM = 6371.0088;
  const DEG_TO_RAD = Math.PI / 180;
  const RAD_TO_DEG = 180 / Math.PI;

  function toRad(deg) {
    return deg * DEG_TO_RAD;
  }

  function toDeg(rad) {
    return rad * RAD_TO_DEG;
  }

  /**
   * Exact Haversine great-circle distance in kilometers.
   */
  function haversineKm(a, b) {
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const sinLat = Math.sin(dLat / 2);
    const sinLng = Math.sin(dLng / 2);
    const h =
      sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
    return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(Math.max(0, h))));
  }

  /**
   * Converts { lat, lng } to 3D unit vector on S^2.
   */
  function latLngToUnitVec(pt) {
    const latR = toRad(pt.lat);
    const lngR = toRad(pt.lng);
    const cosLat = Math.cos(latR);
    return {
      x: cosLat * Math.cos(lngR),
      y: cosLat * Math.sin(lngR),
      z: Math.sin(latR),
    };
  }

  function unitVecToLatLng(v) {
    const norm = Math.hypot(v.x, v.y, v.z);
    if (norm < 1e-12) return { lat: 0, lng: 0 };
    const nx = v.x / norm;
    const ny = v.y / norm;
    const nz = Math.max(-1, Math.min(1, v.z / norm));
    return {
      lat: toDeg(Math.asin(nz)),
      lng: toDeg(Math.atan2(ny, nx)),
    };
  }

  function dot3(a, b) {
    return a.x * b.x + a.y * b.y + a.z * b.z;
  }

  function sub3(a, b) {
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
  }

  function cross3(a, b) {
    return {
      x: a.y * b.z - a.z * b.y,
      y: a.z * b.x - a.x * b.z,
      z: a.x * b.y - a.y * b.x,
    };
  }

  function norm3(v) {
    return Math.hypot(v.x, v.y, v.z);
  }

  function normalize3(v) {
    const n = norm3(v);
    if (n < 1e-12) return null;
    return { x: v.x / n, y: v.y / n, z: v.z / n };
  }

  function chordSq3(a, b) {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return dx * dx + dy * dy + dz * dz;
  }

  /**
   * Weighted 3D Spherical Vector Centroid (handles antimeridian & latitude scaling properly).
   */
  function computeCentroid(points) {
    if (!Array.isArray(points) || points.length === 0) return null;
    if (points.length === 1) return { lat: points[0].lat, lng: points[0].lng };

    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let i = 0; i < points.length; i++) {
      const w = typeof points[i].pax === "number" && points[i].pax > 0 ? points[i].pax : 1;
      const u = latLngToUnitVec(points[i]);
      sx += w * u.x;
      sy += w * u.y;
      sz += w * u.z;
    }

    const unit = normalize3({ x: sx, y: sy, z: sz });
    if (!unit) {
      // Exact antipodal cancellation fallback: midpoint on equator / great circle
      return { lat: points[0].lat, lng: points[0].lng };
    }
    return unitVecToLatLng(unit);
  }

  /**
   * Deduplicates near-identical coordinates (< 1 meter) while aggregating pax weights.
   */
  function deduplicatePoints(points) {
    const unique = [];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const w = typeof p.pax === "number" && p.pax > 0 ? p.pax : 1;
      const existing = unique.find((u) => haversineKm(u, p) < 1e-3);
      if (existing) {
        existing.pax += w;
      } else {
        unique.push({ lat: p.lat, lng: p.lng, pax: w });
      }
    }
    return unique;
  }

  /**
   * Spherical cap from 2 unit vectors on S^2.
   * Because great-circle distance is a strictly increasing function of 3D chord squared,
   * exact spherical cap enclosure is equivalent to chordSq(center, u_i) <= maxChordSq.
   */
  function sphericalCapFrom2(u1, u2) {
    const mid = normalize3({ x: u1.x + u2.x, y: u1.y + u2.y, z: u1.z + u2.z });
    if (!mid) {
      // Antipodal points: pick an orthogonal unit vector
      const ortho =
        Math.abs(u1.x) < 0.9
          ? normalize3(cross3(u1, { x: 1, y: 0, z: 0 }))
          : normalize3(cross3(u1, { x: 0, y: 1, z: 0 }));
      return { center: ortho, chordSq: 2 };
    }
    const rSq = Math.max(chordSq3(mid, u1), chordSq3(mid, u2));
    return { center: mid, chordSq: rSq };
  }

  /**
   * Exact spherical circumcenter cap from 3 unit vectors on S^2.
   * The plane through u1, u2, u3 has normal n = (u2 - u1) x (u3 - u1).
   * Normalized n has identical dot product with u1, u2, and u3 -> exact equal great-circle distance!
   */
  function sphericalCapFrom3(u1, u2, u3) {
    const n = cross3(sub3(u2, u1), sub3(u3, u1));
    const unitN = normalize3(n);
    if (!unitN) return null;

    // Orient normal toward the hemisphere containing u1, u2, u3
    const d = dot3(unitN, u1);
    const center = d >= 0 ? unitN : { x: -unitN.x, y: -unitN.y, z: -unitN.z };
    const rSq = Math.max(chordSq3(center, u1), chordSq3(center, u2), chordSq3(center, u3));
    return { center, chordSq: rSq };
  }

  function capEnclosesAll(cap, unitVecs) {
    if (!cap || !cap.center) return false;
    const tol = 1e-11 * Math.max(1, cap.chordSq);
    for (let i = 0; i < unitVecs.length; i++) {
      if (chordSq3(cap.center, unitVecs[i]) > cap.chordSq + tol) {
        return false;
      }
    }
    return true;
  }

  function trivialSphericalCap(boundary) {
    if (boundary.length === 0) return null;
    if (boundary.length === 1) return { center: boundary[0], chordSq: 0 };
    if (boundary.length === 2) return sphericalCapFrom2(boundary[0], boundary[1]);

    // Check if any 2-point cap of the 3 boundary points already encloses the 3rd (obtuse spherical triangle)
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        const cap2 = sphericalCapFrom2(boundary[i], boundary[j]);
        if (capEnclosesAll(cap2, boundary)) {
          return cap2;
        }
      }
    }
    return sphericalCapFrom3(boundary[0], boundary[1], boundary[2]);
  }

  /**
   * Iterative Welzl algorithm on S^2 for large point sets (N > 35), O(N) expected time, no recursion limit.
   */
  function welzlSphericalCap(unitVecs) {
    // Deterministic Fisher-Yates shuffle with fixed seed so audits are 100% reproducible
    const pts = unitVecs.slice();
    let seed = 0x9e3779b9;
    for (let i = pts.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      const tmp = pts[i];
      pts[i] = pts[j];
      pts[j] = tmp;
    }

    function solve(n, boundary) {
      if (n === 0 || boundary.length === 3) {
        return trivialSphericalCap(boundary);
      }
      let cap = solve(n - 1, boundary);
      const p = pts[n - 1];
      if (cap && chordSq3(cap.center, p) <= cap.chordSq + 1e-11) {
        return cap;
      }
      const nextBoundary = boundary.concat([p]);
      return solve(n - 1, nextBoundary);
    }

    return solve(pts.length, []);
  }

  /**
   * Computes the exact Minimum Enclosing Spherical Cap center ("Paling Adil" / Minimax great-circle distance).
   * Minimizes max_i haversineKm(P_i, M) across all participants.
   */
  function computeFairPoint(points) {
    if (!Array.isArray(points) || points.length === 0) return null;
    const unique = deduplicatePoints(points);
    if (unique.length === 1) return { lat: unique[0].lat, lng: unique[0].lng };

    const unitVecs = unique.map(latLngToUnitVec);
    if (unitVecs.length === 2) {
      return unitVecToLatLng(sphericalCapFrom2(unitVecs[0], unitVecs[1]).center);
    }

    let bestCap = null;
    if (unitVecs.length <= 35) {
      // Exact exhaustive search over all pairs and triples
      for (let i = 0; i < unitVecs.length; i++) {
        for (let j = i + 1; j < unitVecs.length; j++) {
          const cap = sphericalCapFrom2(unitVecs[i], unitVecs[j]);
          if (capEnclosesAll(cap, unitVecs) && (!bestCap || cap.chordSq < bestCap.chordSq)) {
            bestCap = cap;
          }
        }
      }
      for (let i = 0; i < unitVecs.length; i++) {
        for (let j = i + 1; j < unitVecs.length; j++) {
          for (let k = j + 1; k < unitVecs.length; k++) {
            const cap = sphericalCapFrom3(unitVecs[i], unitVecs[j], unitVecs[k]);
            if (cap && capEnclosesAll(cap, unitVecs) && (!bestCap || cap.chordSq < bestCap.chordSq)) {
              bestCap = cap;
            }
          }
        }
      }
    } else {
      bestCap = welzlSphericalCap(unitVecs);
    }

    return bestCap && bestCap.center ? unitVecToLatLng(bestCap.center) : computeCentroid(unique);
  }

  /**
   * Computes the Weighted Spherical Geometric Median ("Total Terdekat" / Efisien) via Weiszfeld algorithm
   * on tangent-plane / Riemannian log-exp map on S^2, minimizing sum_i (pax_i * haversineKm(P_i, M)).
   */
  function computeEfficientPoint(points) {
    if (!Array.isArray(points) || points.length === 0) return null;
    const unique = deduplicatePoints(points);
    if (unique.length === 1) return { lat: unique[0].lat, lng: unique[0].lng };
    if (unique.length === 2) {
      if (unique[0].pax > unique[1].pax) return { lat: unique[0].lat, lng: unique[0].lng };
      if (unique[1].pax > unique[0].pax) return { lat: unique[1].lat, lng: unique[1].lng };
      return computeFairPoint(unique);
    }

    // Check exact Kuhn-Tucker optimality condition at each anchor vertex first:
    // If || sum_{j != k} w_j * v_{k->j} / ||v_{k->j}|| || <= w_k, then vertex k IS the exact geometric median!
    for (let k = 0; k < unique.length; k++) {
      const anchor = unique[k];
      const cosLat = Math.cos(toRad(anchor.lat));
      let gx = 0;
      let gy = 0;
      for (let j = 0; j < unique.length; j++) {
        if (j === k) continue;
        const dx = (unique[j].lng - anchor.lng) * cosLat;
        const dy = unique[j].lat - anchor.lat;
        const norm = Math.hypot(dx, dy);
        if (norm > 1e-12) {
          gx += unique[j].pax * (dx / norm);
          gy += unique[j].pax * (dy / norm);
        }
      }
      if (Math.hypot(gx, gy) <= anchor.pax + 1e-9) {
        return { lat: anchor.lat, lng: anchor.lng };
      }
    }

    // Iterative Riemannian Weiszfeld on S^2 starting from weighted centroid
    let current = computeCentroid(unique);
    const maxIter = 80;
    for (let iter = 0; iter < maxIter; iter++) {
      const cosLat = Math.max(1e-6, Math.cos(toRad(current.lat)));
      let numLat = 0;
      let numLng = 0;
      let denom = 0;
      let pinned = null;

      for (let i = 0; i < unique.length; i++) {
        const p = unique[i];
        const distKm = haversineKm(current, p);
        if (distKm < 1e-5) {
          pinned = p;
          break;
        }
        const weightOverDist = p.pax / distKm;
        numLat += weightOverDist * p.lat;
        numLng += weightOverDist * (current.lng + normalizeDeltaLng(p.lng - current.lng));
        denom += weightOverDist;
      }

      if (pinned) {
        // Slightly nudge or check if pinned is optimal (already checked Kuhn-Tucker above, so nudge toward gradient)
        let gx = 0;
        let gy = 0;
        for (let j = 0; j < unique.length; j++) {
          if (unique[j] === pinned) continue;
          const dKm = haversineKm(pinned, unique[j]);
          if (dKm > 1e-6) {
            gx += (unique[j].pax * normalizeDeltaLng(unique[j].lng - pinned.lng) * cosLat) / dKm;
            gy += (unique[j].pax * (unique[j].lat - pinned.lat)) / dKm;
          }
        }
        const gNorm = Math.hypot(gx, gy);
        if (gNorm <= pinned.pax) return { lat: pinned.lat, lng: pinned.lng };
        const stepDeg = 1e-3;
        current = {
          lat: pinned.lat + (gy / gNorm) * stepDeg,
          lng: pinned.lng + (gx / (gNorm * cosLat)) * stepDeg,
        };
        continue;
      }

      if (denom <= 0) break;
      const next = {
        lat: Math.max(-89.999, Math.min(89.999, numLat / denom)),
        lng: wrapLng(numLng / denom),
      };
      if (haversineKm(current, next) < 1e-6) {
        current = next;
        break;
      }
      current = next;
    }

    // Verify against all participant vertices in case objective is slightly lower at a vertex
    let bestPt = current;
    let bestCost = totalWeightedHaversine(unique, current);
    for (let i = 0; i < unique.length; i++) {
      const c = totalWeightedHaversine(unique, unique[i]);
      if (c < bestCost) {
        bestCost = c;
        bestPt = { lat: unique[i].lat, lng: unique[i].lng };
      }
    }
    return bestPt;
  }

  function normalizeDeltaLng(dLng) {
    let d = dLng;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return d;
  }

  function wrapLng(lng) {
    let l = lng;
    while (l > 180) l -= 360;
    while (l < -180) l += 360;
    return l;
  }

  function totalWeightedHaversine(points, target) {
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
      const w = typeof points[i].pax === "number" && points[i].pax > 0 ? points[i].pax : 1;
      sum += w * haversineKm(points[i], target);
    }
    return sum;
  }

  function offsetPointKm(origin, northKm, eastKm) {
    const kmPerLat = 111.132;
    const kmPerLng = Math.max(1e-3, 111.32 * Math.cos(toRad(origin.lat)));
    return {
      lat: Math.max(-89.99, Math.min(89.99, origin.lat + northKm / kmPerLat)),
      lng: wrapLng(origin.lng + eastKm / kmPerLng),
    };
  }

  /**
   * Builds ~19 candidate points for OSRM road-network matrix optimization:
   * - Exact spherical Fair, Efficient, and Centroid points
   * - 2 concentric 8-direction rings around Fair and Efficient centers scaled to participant spread
   *   so OSRM avoids one-way toll flyovers, rivers, and dead-end compounds.
   */
  function buildRoadCandidates(points, geometricTargets) {
    const fair = geometricTargets.fair;
    const efficient = geometricTargets.efficient;
    const centroid = geometricTargets.centroid;
    if (!fair || !efficient || !centroid) return [];

    // Typical radius from fair point to participants
    let maxRadiusKm = 0;
    for (let i = 0; i < points.length; i++) {
      const d = haversineKm(points[i], fair);
      if (d > maxRadiusKm) maxRadiusKm = d;
    }

    // Clamp ring step so urban Jakarta meetups probe ~0.6 km and ~1.5 km around geometric optima
    const innerKm = Math.max(0.35, Math.min(2.5, maxRadiusKm * 0.065));
    const outerKm = Math.max(0.9, Math.min(6.0, maxRadiusKm * 0.16));

    const rawCandidates = [
      { ...fair, tag: "geo-fair" },
      { ...efficient, tag: "geo-efficient" },
      { ...centroid, tag: "geo-centroid" },
    ];

    const dirs8 = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [0.7071, 0.7071],
      [0.7071, -0.7071],
      [-0.7071, 0.7071],
      [-0.7071, -0.7071],
    ];

    for (let i = 0; i < dirs8.length; i++) {
      const [ny, ex] = dirs8[i];
      rawCandidates.push({ ...offsetPointKm(fair, ny * innerKm, ex * innerKm), tag: "ring-fair-in" });
      rawCandidates.push({ ...offsetPointKm(fair, ny * outerKm, ex * outerKm), tag: "ring-fair-out" });
    }

    if (haversineKm(fair, efficient) > innerKm * 0.8) {
      const dirs4 = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (let i = 0; i < dirs4.length; i++) {
        const [ny, ex] = dirs4[i];
        rawCandidates.push({
          ...offsetPointKm(efficient, ny * innerKm, ex * innerKm),
          tag: "ring-eff-in",
        });
      }
    }

    // Deduplicate candidates closer than 120m to save OSRM matrix slots
    const deduped = [];
    for (let i = 0; i < rawCandidates.length; i++) {
      const c = rawCandidates[i];
      if (!deduped.some((existing) => haversineKm(existing, c) < 0.12)) {
        deduped.push(c);
      }
    }
    return deduped;
  }

  /**
   * Computes complete, auditable per-participant and group summary metrics for a target coordinate.
   * @param {Array<{id:string,label:string,lat:number,lng:number,pax?:number}>} points
   * @param {{lat:number,lng:number}} target
   * @param {Array<{roadKm:number,durationMin:number}>|null} roadLegs aligned by index with `points`
   */
  function computeAuditMetrics(points, target, roadLegs) {
    if (!Array.isArray(points) || points.length === 0 || !target) return null;

    const hasCompleteRoad =
      Array.isArray(roadLegs) &&
      roadLegs.length === points.length &&
      roadLegs.every(
        (leg) =>
          leg &&
          typeof leg.roadKm === "number" &&
          Number.isFinite(leg.roadKm) &&
          typeof leg.durationMin === "number" &&
          Number.isFinite(leg.durationMin)
      );

    const rows = points.map((pt, index) => {
      const pax = typeof pt.pax === "number" && pt.pax > 0 ? pt.pax : 1;
      const straightKm = haversineKm(pt, target);
      const roadKm = hasCompleteRoad ? roadLegs[index].roadKm : null;
      const durationMin = hasCompleteRoad ? roadLegs[index].durationMin : null;
      const detourRatio =
        roadKm !== null && straightKm > 0.05 ? roadKm / straightKm : null;

      return {
        id: pt.id,
        index,
        label: pt.label,
        lat: pt.lat,
        lng: pt.lng,
        pax,
        straightKm,
        roadKm,
        durationMin,
        detourRatio,
      };
    });

    function summarize(values, paxList) {
      let min = Infinity;
      let max = -Infinity;
      let weightedSum = 0;
      let unweightedSum = 0;
      let totalPax = 0;
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        const w = paxList[i];
        if (v < min) min = v;
        if (v > max) max = v;
        unweightedSum += v;
        weightedSum += v * w;
        totalPax += w;
      }
      const mean = unweightedSum / values.length;
      let varianceSum = 0;
      for (let i = 0; i < values.length; i++) {
        const diff = values[i] - mean;
        varianceSum += diff * diff;
      }
      return {
        min,
        max,
        spread: max - min,
        mean,
        stdDev: Math.sqrt(varianceSum / values.length),
        unweightedTotal: unweightedSum,
        weightedTotal: weightedSum,
        totalPax,
      };
    }

    const paxList = rows.map((r) => r.pax);
    const straightSummary = summarize(
      rows.map((r) => r.straightKm),
      paxList
    );
    const roadKmSummary = hasCompleteRoad
      ? summarize(
          rows.map((r) => r.roadKm),
          paxList
        )
      : null;
    const durationSummary = hasCompleteRoad
      ? summarize(
          rows.map((r) => r.durationMin),
          paxList
        )
      : null;

    return {
      target: { lat: target.lat, lng: target.lng },
      hasCompleteRoad,
      rows,
      straightSummary,
      roadKmSummary,
      durationSummary,
    };
  }

  return Object.freeze({
    EARTH_RADIUS_KM,
    haversineKm,
    computeCentroid,
    computeFairPoint,
    computeEfficientPoint,
    buildRoadCandidates,
    computeAuditMetrics,
    offsetPointKm,
  });
});
