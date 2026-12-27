(() => {
  "use strict";

  const { Validators, Geometry, Services } = window.Tengahin;

  const STORAGE_KEY_FAVORITES = "tengahin:favorites:v2";
  const STORAGE_KEY_POINTS = "tengahin:points:v2";
  const LEGACY_KEY_FAVORITES = "tengahin:favorites:v1";
  const LEGACY_KEY_POINTS = "tengahin:points:v1";

  const DEFAULT_CENTER = [-6.225, 106.82];
  const DEFAULT_ZOOM = 12;
  const MARKER_TONE_COUNT = 8;

  const SAMPLE_POINTS = Object.freeze([
    { label: "Monas", lat: -6.17539, lng: 106.82715, pax: 1 },
    { label: "Blok M", lat: -6.24418, lng: 106.79825, pax: 1 },
    { label: "Kelapa Gading", lat: -6.15738, lng: 106.90811, pax: 1 },
  ]);

  const MODE_META = Object.freeze({
    fair: {
      badge: "Titik Paling Adil",
      badgeClass: "badge-fair",
      toneClass: "midpoint-tone-fair",
      tokenVar: "--fair",
      symbol: "◎",
      shortLabel: "Adil",
      descRoad:
        "Meminimalkan waktu tempuh jalan terjauh (minimax) supaya tidak ada satu orang yang kejauhan sendiri.",
      descStraight:
        "Meminimalkan jarak lurus terjauh di permukaan bola bumi (Minimum Enclosing Spherical Cap).",
    },
    efficient: {
      badge: "Titik Total Terdekat",
      badgeClass: "badge-efficient",
      toneClass: "midpoint-tone-efficient",
      tokenVar: "--efficient",
      symbol: "∑",
      shortLabel: "Terdekat",
      descRoad:
        "Meminimalkan total akumulasi waktu tempuh jalan seluruh peserta (memperhitungkan jumlah orang per titik).",
      descStraight:
        "Meminimalkan total jarak lurus seluruh peserta (Weighted Spherical Geometric Median / Weiszfeld).",
    },
    centroid: {
      badge: "Titik Rata-rata",
      badgeClass: "badge-centroid",
      toneClass: "midpoint-tone-centroid",
      tokenVar: "--centroid",
      symbol: "≈",
      shortLabel: "Rata-rata",
      descRoad:
        "Titik rata-rata vektor koordinat peserta yang ditempelkan (snapped) ke jalan terdekat.",
      descStraight:
        "Rata-rata vektor 3D koordinat bola bumi (bisa condong ke sisi yang pesertanya lebih banyak).",
    },
    custom: {
      badge: "Titik Uji Manual",
      badgeClass: "badge-custom",
      toneClass: "midpoint-tone-custom",
      tokenVar: "--custom",
      symbol: "★",
      shortLabel: "Uji Manual",
      descRoad:
        "Menguji lokasi pilihanmu (tempat terdekat atau klik peta) dengan rute jalan nyata dari tiap peserta.",
      descStraight:
        "Menguji lokasi pilihanmu (tempat terdekat atau klik peta) dengan jarak lurus dari tiap peserta.",
    },
  });

  function createId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `pt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function loadJsonStorage(primaryKey, legacyKey) {
    try {
      const raw = localStorage.getItem(primaryKey) || (legacyKey ? localStorage.getItem(legacyKey) : null);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function saveJsonStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }

  function getThemeToken(varName) {
    return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  }

  async function copyTextSafely(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fall through to execCommand fallback for file:// contexts
      }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.className = "sr-clipboard-fallback";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    } finally {
      document.body.removeChild(ta);
    }
    return ok;
  }

  // Hydrate initial state from URL params first (if present), else validated localStorage
  const urlScenario = Validators.decodeScenarioParams(window.location.search, createId);
  const storedPoints = Validators.normalizePointsList(
    loadJsonStorage(STORAGE_KEY_POINTS, LEGACY_KEY_POINTS),
    createId
  );
  const storedFavorites = Validators.normalizeFavoritesList(
    loadJsonStorage(STORAGE_KEY_FAVORITES, LEGACY_KEY_FAVORITES)
  );

  const state = {
    points: urlScenario ? urlScenario.points : storedPoints,
    favorites: storedFavorites,
    mode: urlScenario ? urlScenario.mode : "fair",
    lastAutoMode: urlScenario && urlScenario.mode !== "custom" ? urlScenario.mode : "fair",
    metric: urlScenario ? urlScenario.metric : "road",
    customTarget: urlScenario ? urlScenario.customTarget : null,
    isPickingCustomOnMap: false,

    // Calculated targets
    geoTargets: { fair: null, efficient: null, centroid: null },
    roadMatrix: null, // { fair, efficient, centroid, custom, evaluatedCount }
    activeRouteLegs: null, // [{ roadKm, durationMin, path }]
    customRouteLegs: null, // cached road legs for customTarget
    isCalculatingRoad: false,
    roadFallbackNote: "",

    placeNames: {
      fair: "",
      efficient: "",
      centroid: "",
      custom: "",
    },

    // Search combobox transient state
    searchResults: [],
    activeSearchIndex: -1,

    // Nearby discovery transient state
    nearbyCategory: "",
    nearbyAnchor: null,
    nearbyItems: [],
    isLoadingNearby: false,
  };

  let calcGeneration = 0;
  let calcAbortController = null;
  let searchAbortController = null;
  let nearbyAbortController = null;
  let searchDebounceTimer = null;
  let copyFeedbackTimer = null;
  const pinReverseControllers = new Map();

  // DOM Elements
  const mapStageEl = document.querySelector(".map-stage");
  const searchInput = document.getElementById("search-input");
  const searchResultsEl = document.getElementById("search-results");
  const searchSpinner = document.getElementById("search-spinner");
  const btnMyGps = document.getElementById("btn-my-gps");
  const btnPickCustomMap = document.getElementById("btn-pick-custom-map");
  const mapClickHintEl = document.getElementById("map-click-hint");
  const statusBanner = document.getElementById("status-banner");
  const pointCountEl = document.getElementById("point-count");
  const pointsListEl = document.getElementById("points-list");
  const emptyPointsEl = document.getElementById("empty-points");
  const btnSample = document.getElementById("btn-sample");
  const btnReset = document.getElementById("btn-reset");
  const btnShareLink = document.getElementById("btn-share-link");

  const resultSectionEl = document.getElementById("result-section");
  const metricRoadBtn = document.getElementById("metric-road");
  const metricStraightBtn = document.getElementById("metric-straight");
  const modeFairBtn = document.getElementById("mode-fair");
  const modeEfficientBtn = document.getElementById("mode-efficient");
  const modeCentroidBtn = document.getElementById("mode-centroid");

  const customTargetBarEl = document.getElementById("custom-target-bar");
  const customTargetNameEl = document.getElementById("custom-target-name");
  const btnClearCustom = document.getElementById("btn-clear-custom");
  const legendCustomEl = document.getElementById("legend-custom");

  const modeDescriptionEl = document.getElementById("mode-description");
  const routeStatusNoteEl = document.getElementById("route-status-note");
  const resultBadgeEl = document.getElementById("result-badge");
  const resultSpreadEl = document.getElementById("result-spread");
  const resultPlaceEl = document.getElementById("result-place");
  const resultCoordsEl = document.getElementById("result-coords");
  const kpiMaxEl = document.getElementById("kpi-max");
  const kpiMeanEl = document.getElementById("kpi-mean");
  const kpiTotalEl = document.getElementById("kpi-total");
  const distanceListEl = document.getElementById("distance-list");

  const btnOpenGmaps = document.getElementById("btn-open-gmaps");
  const btnFindCafe = document.getElementById("btn-find-cafe");
  const btnCopyWa = document.getElementById("btn-copy-wa");
  const copyFeedbackEl = document.getElementById("copy-feedback");

  const nearbyCategoryBar = document.getElementById("nearby-category-bar");
  const nearbySpinner = document.getElementById("nearby-spinner");
  const nearbyListEl = document.getElementById("nearby-list");
  const nearbyEmptyEl = document.getElementById("nearby-empty");

  const auditBasisTextEl = document.getElementById("audit-basis-text");
  const auditMethodsTbody = document.getElementById("audit-methods-tbody");
  const auditLegsTbody = document.getElementById("audit-legs-tbody");
  const btnCopyAudit = document.getElementById("btn-copy-audit");

  const favoritesListEl = document.getElementById("favorites-list");
  const favCountEl = document.getElementById("fav-count");
  const emptyFavoritesEl = document.getElementById("empty-favorites");

  // Leaflet Map
  const map = L.map("map", { zoomControl: true }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);

  const routeLayer = L.layerGroup().addTo(map);
  const participantLayer = L.layerGroup().addTo(map);
  const midpointLayer = L.layerGroup().addTo(map);

  // --- Formatting Helpers ---
  function formatCoords(lat, lng) {
    return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  }

  function formatKm(km) {
    return `${km.toFixed(1).replace(".", ",")} km`;
  }

  function formatMin(min) {
    if (min < 1) return "<1 mnt";
    return `${Math.round(min)} mnt`;
  }

  function formatMinPrecise(min) {
    return `${min.toFixed(1).replace(".", ",")} mnt`;
  }

  function createSafeTooltipNode(text) {
    const span = document.createElement("span");
    span.textContent = text;
    return span;
  }

  function showError(msg) {
    statusBanner.textContent = msg;
    statusBanner.hidden = false;
  }

  function clearError() {
    statusBanner.hidden = true;
    statusBanner.textContent = "";
  }

  function showCopyFeedback(msg) {
    copyFeedbackEl.textContent = msg;
    copyFeedbackEl.hidden = false;
    clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = setTimeout(() => {
      copyFeedbackEl.hidden = true;
    }, 2600);
  }

  function syncUrlAndStorage() {
    saveJsonStorage(STORAGE_KEY_POINTS, state.points);
    try {
      const qs = Validators.encodeScenarioParams(state);
      const nextUrl = qs
        ? `${window.location.pathname}?${qs}`
        : window.location.pathname;
      window.history.replaceState(null, "", nextUrl);
    } catch {
      // Ignore replaceState restrictions on strict file:// sandboxes
    }
  }

  // --- Target & Leg Resolution ---
  function getTargetForMode(modeKey) {
    if (modeKey === "custom") {
      return state.customTarget;
    }
    if (state.metric === "road" && state.roadMatrix && state.roadMatrix[modeKey]) {
      return {
        lat: state.roadMatrix[modeKey].lat,
        lng: state.roadMatrix[modeKey].lng,
      };
    }
    return state.geoTargets[modeKey] || null;
  }

  function getActiveTarget() {
    return getTargetForMode(state.mode);
  }

  function getLegsForMode(modeKey) {
    if (state.metric !== "road") return null;
    if (modeKey === state.mode && state.activeRouteLegs) {
      return state.activeRouteLegs;
    }
    if (modeKey === "custom" && state.customRouteLegs) {
      return state.customRouteLegs;
    }
    if (state.roadMatrix && state.roadMatrix[modeKey]) {
      return state.roadMatrix[modeKey].legs;
    }
    return null;
  }

  function resetNearbyIfAnchorMoved(nextTarget) {
    if (!state.nearbyAnchor || !nextTarget) {
      clearNearbyState();
      return;
    }
    if (Geometry.haversineKm(state.nearbyAnchor, nextTarget) > 0.12) {
      clearNearbyState();
    }
  }

  function clearNearbyState() {
    if (nearbyAbortController) {
      nearbyAbortController.abort();
      nearbyAbortController = null;
    }
    state.nearbyCategory = "";
    state.nearbyAnchor = null;
    state.nearbyItems = [];
    state.isLoadingNearby = false;
    renderNearby();
  }

  // --- Core Calculation Pipeline ---
  async function recalculate(options = { fitBounds: false }) {
    calcGeneration += 1;
    const gen = calcGeneration;

    if (calcAbortController) {
      calcAbortController.abort();
    }
    calcAbortController = new AbortController();
    const { signal } = calcAbortController;

    state.roadMatrix = null;
    state.activeRouteLegs = null;
    state.customRouteLegs = null;
    state.roadFallbackNote = "";
    state.isCalculatingRoad = false;

    syncUrlAndStorage();

    if (state.points.length < 2) {
      state.geoTargets = { fair: null, efficient: null, centroid: null };
      state.placeNames = { fair: "", efficient: "", centroid: "", custom: "" };
      clearNearbyState();
      renderPoints();
      renderResult();
      renderMap(options.fitBounds);
      return;
    }

    // 1. Instant exact spherical geometry (0ms, works offline)
    state.geoTargets = {
      fair: Geometry.computeFairPoint(state.points),
      efficient: Geometry.computeEfficientPoint(state.points),
      centroid: Geometry.computeCentroid(state.points),
    };

    if (state.mode === "custom" && !state.customTarget) {
      state.mode = state.lastAutoMode;
    }

    state.placeNames = {
      fair: "",
      efficient: "",
      centroid: "",
      custom: state.customTarget ? state.customTarget.label : "",
    };

    const initialTarget = getActiveTarget();
    resetNearbyIfAnchorMoved(initialTarget);

    if (state.metric === "road") {
      state.isCalculatingRoad = true;
    }

    renderPoints();
    renderResult();
    renderMap(options.fitBounds);

    // 2. If metric === "road", evaluate OSRM road candidate matrix + active route polylines
    if (state.metric === "road") {
      const pointsSnapshot = state.points.map((p) => ({ ...p }));
      try {
        const candidates = Geometry.buildRoadCandidates(pointsSnapshot, state.geoTargets);
        if (state.customTarget) {
          candidates.push({
            lat: state.customTarget.lat,
            lng: state.customTarget.lng,
            tag: "custom-target",
          });
        }
        const roadMatrix = await Services.evaluateRoadMatrix(pointsSnapshot, candidates, signal);
        if (gen !== calcGeneration || signal.aborted) return;

        state.roadMatrix = roadMatrix;
        if (roadMatrix && roadMatrix.custom) {
          state.customRouteLegs = roadMatrix.custom.legs;
        }
        const nextActiveTarget = getActiveTarget();
        resetNearbyIfAnchorMoved(nextActiveTarget);

        if (nextActiveTarget) {
          const routeLegs = await Services.fetchRoutesToTarget(
            pointsSnapshot,
            nextActiveTarget,
            signal
          );
          if (gen !== calcGeneration || signal.aborted) return;
          state.activeRouteLegs = routeLegs;
          if (state.mode === "custom") {
            state.customRouteLegs = routeLegs;
          }
        }
        state.isCalculatingRoad = false;
        renderResult();
        renderMap(false);
      } catch (err) {
        if (Services.isAbortError(err) || gen !== calcGeneration) return;
        state.isCalculatingRoad = false;
        state.roadMatrix = null;
        state.activeRouteLegs = null;
        state.roadFallbackNote =
          "Layanan rute jalan (OSRM) tidak terjangkau atau titik tidak terhubung jalan darat. Menampilkan hitungan Garis Lurus Bola Bumi.";
        renderResult();
        renderMap(false);
      }
    }

    // 3. Reverse geocode active target area name (and secondary auto modes when distinct)
    await refreshPlaceNameForCurrentMode(gen, signal);
  }

  async function refreshActiveRoutesAndName() {
    if (
      state.points.length >= 2 &&
      state.metric === "road" &&
      !state.roadMatrix &&
      !state.roadFallbackNote
    ) {
      await recalculate({ fitBounds: false });
      return;
    }

    calcGeneration += 1;
    const gen = calcGeneration;
    if (calcAbortController) {
      calcAbortController.abort();
    }
    calcAbortController = new AbortController();
    const { signal } = calcAbortController;

    state.activeRouteLegs = null;
    const activeTarget = getActiveTarget();
    resetNearbyIfAnchorMoved(activeTarget);
    syncUrlAndStorage();

    if (!activeTarget || state.points.length < 2) {
      renderResult();
      renderMap(false);
      return;
    }

    if (state.metric === "road" && !state.roadFallbackNote) {
      state.isCalculatingRoad = true;
      renderResult();
      renderMap(false);
      try {
        const pointsSnapshot = state.points.map((p) => ({ ...p }));
        const legs = await Services.fetchRoutesToTarget(pointsSnapshot, activeTarget, signal);
        if (gen !== calcGeneration || signal.aborted) return;
        state.activeRouteLegs = legs;
        if (state.mode === "custom") {
          state.customRouteLegs = legs;
        }
      } catch (err) {
        if (Services.isAbortError(err) || gen !== calcGeneration) return;
        state.activeRouteLegs = null;
      } finally {
        if (gen === calcGeneration) {
          state.isCalculatingRoad = false;
        }
      }
    }

    renderResult();
    renderMap(false);
    await refreshPlaceNameForCurrentMode(gen, signal);
  }

  async function refreshPlaceNameForCurrentMode(gen, signal) {
    const activeMode = state.mode;
    const target = getActiveTarget();
    if (!target) return;

    if (activeMode === "custom" && state.customTarget && state.customTarget.label) {
      state.placeNames.custom = state.customTarget.label;
      renderResult();
      return;
    }

    if (state.placeNames[activeMode]) return;

    try {
      const areaName = await Services.reverseGeocode(target.lat, target.lng, signal);
      if (gen !== calcGeneration || signal.aborted) return;
      state.placeNames[activeMode] = areaName;
      renderResult();
    } catch (err) {
      if (Services.isAbortError(err) || gen !== calcGeneration) return;
      state.placeNames[activeMode] = formatCoords(target.lat, target.lng);
      renderResult();
    }
  }

  // --- Mutations ---
  function addParticipantPoint(label, lat, lng, pax = 1, fitBounds = true) {
    if (!Validators.isValidCoordPair(lat, lng)) return null;
    if (state.points.length >= Validators.MAX_POINTS) {
      showError(`Maksimal ${Validators.MAX_POINTS} lokasi peserta.`);
      return null;
    }
    clearError();
    const pt = Validators.normalizePoint(
      { id: createId(), label, lat, lng, pax },
      state.points.length,
      createId
    );
    if (!pt) return null;
    state.points.push(pt);
    recalculate({ fitBounds });
    return pt;
  }

  function setCustomMeetingTarget(label, lat, lng, fitBounds = false) {
    if (!Validators.isValidCoordPair(lat, lng)) return;
    clearError();
    state.customTarget = Validators.normalizeCustomTarget({ label, lat, lng });
    state.customRouteLegs = null;
    state.placeNames.custom = state.customTarget.label;
    state.mode = "custom";
    setPickingCustomMode(false);
    if (state.points.length >= 2) {
      refreshActiveRoutesAndName();
      if (fitBounds) {
        renderMap(true);
      }
    } else {
      syncUrlAndStorage();
      renderMap(fitBounds);
    }
  }

  function clearCustomMeetingTarget() {
    state.customTarget = null;
    state.customRouteLegs = null;
    state.placeNames.custom = "";
    if (state.mode === "custom") {
      state.mode = state.lastAutoMode || "fair";
    }
    refreshActiveRoutesAndName();
  }

  function setPickingCustomMode(enabled) {
    state.isPickingCustomOnMap = Boolean(enabled);
    btnPickCustomMap.setAttribute("aria-pressed", String(state.isPickingCustomOnMap));
    btnPickCustomMap.textContent = state.isPickingCustomOnMap
      ? "Klik Peta... (Batal)"
      : "Uji Titik Manual";
    mapStageEl.classList.toggle("is-picking-custom", state.isPickingCustomOnMap);
    mapClickHintEl.textContent = state.isPickingCustomOnMap
      ? "Klik titik mana saja di peta untuk menguji lokasi ketemuan manual."
      : "Klik peta untuk menambah lokasi. Geser pin untuk koreksi posisi.";
  }

  function removePoint(id) {
    const ctrl = pinReverseControllers.get(id);
    if (ctrl) {
      ctrl.abort();
      pinReverseControllers.delete(id);
    }
    state.points = state.points.filter((p) => p.id !== id);
    recalculate({ fitBounds: false });
  }

  function updatePointLabel(id, nextLabel) {
    const target = state.points.find((p) => p.id === id);
    if (!target) return;
    target.label = Validators.sanitizeLabel(nextLabel, target.label);
    syncUrlAndStorage();
    renderPoints();
    renderResult();
    renderMap(false);
  }

  function updatePointPax(id, rawPax) {
    const target = state.points.find((p) => p.id === id);
    if (!target) return;
    const nextPax = Validators.sanitizePax(rawPax);
    if (target.pax === nextPax) return;
    target.pax = nextPax;
    recalculate({ fitBounds: false });
  }

  function isFavorite(point) {
    const key = Validators.makeFavoriteKey(point.label, point.lat, point.lng);
    return state.favorites.some((f) => f.key === key);
  }

  function toggleFavorite(point) {
    const key = Validators.makeFavoriteKey(point.label, point.lat, point.lng);
    const idx = state.favorites.findIndex((f) => f.key === key);
    if (idx >= 0) {
      state.favorites.splice(idx, 1);
    } else {
      state.favorites.unshift({
        key,
        label: point.label,
        lat: point.lat,
        lng: point.lng,
      });
    }
    saveJsonStorage(STORAGE_KEY_FAVORITES, state.favorites);
    renderPoints();
    renderFavorites();
  }

  // --- Rendering ---
  function hideSearchResults() {
    searchResultsEl.hidden = true;
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.removeAttribute("aria-activedescendant");
    state.activeSearchIndex = -1;
  }

  function renderSearchResults() {
    searchResultsEl.replaceChildren();

    if (state.searchResults.length === 0) {
      const li = document.createElement("li");
      li.className = "search-option-empty";
      li.textContent = "Lokasi tidak ditemukan. Coba kata kunci lain atau tempel koordinat.";
      searchResultsEl.appendChild(li);
      searchResultsEl.hidden = false;
      searchInput.setAttribute("aria-expanded", "true");
      searchInput.removeAttribute("aria-activedescendant");
      return;
    }

    state.searchResults.forEach((item, idx) => {
      const li = document.createElement("li");
      const optId = `search-opt-${idx}`;
      li.id = optId;
      li.setAttribute("role", "option");
      const isSelected = idx === state.activeSearchIndex;
      li.setAttribute("aria-selected", String(isSelected));
      li.className = `search-option${isSelected ? " is-active" : ""}`;

      const name = document.createElement("span");
      name.className = "search-result-name";
      name.textContent = item.isDirectCoord ? `Tambah koordinat: ${item.name}` : item.name;
      li.appendChild(name);

      if (item.meta) {
        const meta = document.createElement("span");
        meta.className = "search-result-meta";
        meta.textContent = item.meta;
        li.appendChild(meta);
      }

      li.addEventListener("mousedown", (e) => {
        // Prevent input blur before selection fires
        e.preventDefault();
      });
      li.addEventListener("click", () => selectSearchItem(item));

      searchResultsEl.appendChild(li);
    });

    searchResultsEl.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
    if (state.activeSearchIndex >= 0) {
      searchInput.setAttribute("aria-activedescendant", `search-opt-${state.activeSearchIndex}`);
    } else {
      searchInput.removeAttribute("aria-activedescendant");
    }
  }

  function selectSearchItem(item) {
    if (!item) return;
    if (state.isPickingCustomOnMap) {
      setCustomMeetingTarget(item.name, item.lat, item.lng, true);
    } else {
      addParticipantPoint(item.name, item.lat, item.lng, 1, true);
    }
    searchInput.value = "";
    state.searchResults = [];
    hideSearchResults();
  }

  function renderPoints() {
    pointCountEl.textContent = String(state.points.length);
    pointsListEl.replaceChildren();
    emptyPointsEl.hidden = state.points.length > 0;

    state.points.forEach((pt, idx) => {
      const toneIndex = idx % MARKER_TONE_COUNT;
      const li = document.createElement("li");
      li.className = "point-item";

      const dotBtn = document.createElement("button");
      dotBtn.type = "button";
      dotBtn.className = `point-dot marker-tone-${toneIndex}`;
      dotBtn.textContent = String(idx + 1);
      dotBtn.title = `Fokus peta ke ${pt.label}`;
      dotBtn.setAttribute("aria-label", `Fokus peta ke ${pt.label}`);
      dotBtn.addEventListener("click", () => {
        map.setView([pt.lat, pt.lng], Math.max(map.getZoom(), 14));
      });

      const body = document.createElement("div");
      body.className = "point-body";

      const labelInput = document.createElement("input");
      labelInput.type = "text";
      labelInput.className = "point-label-input";
      labelInput.value = pt.label;
      labelInput.maxLength = 80;
      labelInput.setAttribute("aria-label", `Nama lokasi ${idx + 1}`);
      labelInput.addEventListener("change", () => updatePointLabel(pt.id, labelInput.value));

      const coords = document.createElement("span");
      coords.className = "point-coords";
      coords.textContent = formatCoords(pt.lat, pt.lng);

      body.appendChild(labelInput);
      body.appendChild(coords);

      const paxWrap = document.createElement("div");
      paxWrap.className = "pax-control";
      paxWrap.title = "Jumlah orang berangkat dari titik ini";

      const paxInput = document.createElement("input");
      paxInput.type = "number";
      paxInput.min = String(Validators.MIN_PAX);
      paxInput.max = String(Validators.MAX_PAX);
      paxInput.value = String(pt.pax);
      paxInput.className = "pax-input";
      paxInput.setAttribute("aria-label", `Jumlah orang di ${pt.label}`);
      paxInput.addEventListener("change", () => {
        const clean = Validators.sanitizePax(paxInput.value);
        paxInput.value = String(clean);
        updatePointPax(pt.id, clean);
      });

      const paxUnit = document.createElement("span");
      paxUnit.className = "pax-unit";
      paxUnit.textContent = "org";

      paxWrap.appendChild(paxInput);
      paxWrap.appendChild(paxUnit);

      const actions = document.createElement("div");
      actions.className = "point-actions";

      const faved = isFavorite(pt);
      const favBtn = document.createElement("button");
      favBtn.type = "button";
      favBtn.className = `icon-btn${faved ? " is-fav" : ""}`;
      favBtn.title = faved ? "Hapus dari favorit" : "Simpan ke favorit";
      favBtn.setAttribute("aria-label", favBtn.title);
      favBtn.textContent = faved ? "★" : "☆";
      favBtn.addEventListener("click", () => toggleFavorite(pt));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn is-danger";
      delBtn.title = `Hapus ${pt.label}`;
      delBtn.setAttribute("aria-label", delBtn.title);
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => removePoint(pt.id));

      actions.appendChild(favBtn);
      actions.appendChild(delBtn);

      li.appendChild(dotBtn);
      li.appendChild(body);
      li.appendChild(paxWrap);
      li.appendChild(actions);
      pointsListEl.appendChild(li);
    });
  }

  function renderFavorites() {
    favCountEl.textContent = String(state.favorites.length);
    favoritesListEl.replaceChildren();
    emptyFavoritesEl.hidden = state.favorites.length > 0;

    state.favorites.forEach((fav) => {
      const chip = document.createElement("span");
      chip.className = "fav-chip";

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "fav-chip-add";
      addBtn.textContent = `+ ${fav.label}`;
      addBtn.title = `Tambahkan ${fav.label}`;
      addBtn.addEventListener("click", () => addParticipantPoint(fav.label, fav.lat, fav.lng, 1, true));

      const remBtn = document.createElement("button");
      remBtn.type = "button";
      remBtn.className = "fav-chip-remove";
      remBtn.textContent = "×";
      remBtn.setAttribute("aria-label", `Hapus favorit ${fav.label}`);
      remBtn.addEventListener("click", () => {
        state.favorites = state.favorites.filter((f) => f.key !== fav.key);
        saveJsonStorage(STORAGE_KEY_FAVORITES, state.favorites);
        renderPoints();
        renderFavorites();
      });

      chip.appendChild(addBtn);
      chip.appendChild(remBtn);
      favoritesListEl.appendChild(chip);
    });
  }

  function renderResult() {
    const activeTarget = getActiveTarget();
    if (!activeTarget || state.points.length < 2) {
      resultSectionEl.hidden = true;
      legendCustomEl.hidden = !state.customTarget;
      return;
    }

    resultSectionEl.hidden = false;

    // Metric radio buttons
    const isRoadMetric = state.metric === "road";
    metricRoadBtn.classList.toggle("is-active", isRoadMetric);
    metricRoadBtn.setAttribute("aria-checked", String(isRoadMetric));
    metricStraightBtn.classList.toggle("is-active", !isRoadMetric);
    metricStraightBtn.setAttribute("aria-checked", String(!isRoadMetric));

    // Mode radio buttons
    [
      [modeFairBtn, "fair"],
      [modeEfficientBtn, "efficient"],
      [modeCentroidBtn, "centroid"],
    ].forEach(([btn, key]) => {
      const active = state.mode === key;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
    });

    // Custom target banner
    const hasCustom = Boolean(state.customTarget);
    legendCustomEl.hidden = !hasCustom;
    if (state.mode === "custom" && state.customTarget) {
      customTargetBarEl.hidden = false;
      customTargetNameEl.textContent = state.customTarget.label;
    } else {
      customTargetBarEl.hidden = true;
    }

    const meta = MODE_META[state.mode] || MODE_META.fair;
    const legs = getLegsForMode(state.mode);
    const audit = Geometry.computeAuditMetrics(state.points, activeTarget, legs);
    const usingRoadData = isRoadMetric && audit.hasCompleteRoad;

    modeDescriptionEl.textContent = isRoadMetric ? meta.descRoad : meta.descStraight;

    if (state.isCalculatingRoad) {
      routeStatusNoteEl.textContent = "Menghitung rute & waktu tempuh jalan nyata (OSRM)...";
      routeStatusNoteEl.hidden = false;
    } else if (isRoadMetric && state.roadFallbackNote) {
      routeStatusNoteEl.textContent = state.roadFallbackNote;
      routeStatusNoteEl.hidden = false;
    } else {
      routeStatusNoteEl.hidden = true;
    }

    resultBadgeEl.className = `badge ${meta.badgeClass}`;
    resultBadgeEl.textContent = meta.badge;

    const areaText =
      state.placeNames[state.mode] ||
      (state.isCalculatingRoad ? "Menghitung area..." : formatCoords(activeTarget.lat, activeTarget.lng));
    resultPlaceEl.textContent = areaText;
    resultCoordsEl.textContent = formatCoords(activeTarget.lat, activeTarget.lng);

    if (usingRoadData) {
      const dur = audit.durationSummary;
      const rkm = audit.roadKmSummary;
      resultSpreadEl.textContent = `Selisih ${formatMin(dur.spread)} (${formatKm(rkm.spread)})`;
      kpiMaxEl.textContent = `${formatMin(dur.max)} · ${formatKm(rkm.max)}`;
      kpiMeanEl.textContent = `${formatMin(dur.mean)} · ${formatKm(rkm.mean)}`;
      kpiTotalEl.textContent = `${formatMin(dur.weightedTotal)} (${dur.totalPax} org)`;
    } else {
      const st = audit.straightSummary;
      resultSpreadEl.textContent = `Selisih ${formatKm(st.spread)}`;
      kpiMaxEl.textContent = formatKm(st.max);
      kpiMeanEl.textContent = formatKm(st.mean);
      kpiTotalEl.textContent = `${formatKm(st.weightedTotal)} (${st.totalPax} org)`;
    }

    // Distance list sorted ascending by primary metric (road duration if available, else straight km)
    const sortedRows = audit.rows.slice().sort((a, b) => {
      if (usingRoadData) return a.durationMin - b.durationMin;
      return a.straightKm - b.straightKm;
    });

    distanceListEl.replaceChildren();
    sortedRows.forEach((row) => {
      const toneIndex = row.index % MARKER_TONE_COUNT;
      const li = document.createElement("li");
      li.className = "distance-item";

      const nameWrap = document.createElement("span");
      nameWrap.className = "distance-name-wrap";

      const dot = document.createElement("span");
      dot.className = `distance-dot marker-tone-${toneIndex}`;

      const name = document.createElement("span");
      name.className = "distance-name";
      name.textContent = row.label;

      nameWrap.appendChild(dot);
      nameWrap.appendChild(name);

      if (row.pax > 1) {
        const paxTag = document.createElement("span");
        paxTag.className = "distance-pax-tag";
        paxTag.textContent = `(${row.pax} org)`;
        nameWrap.appendChild(paxTag);
      }

      const rightWrap = document.createElement("div");
      rightWrap.className = "distance-right";

      const metricsCol = document.createElement("div");
      metricsCol.className = "distance-metrics";

      const primarySpan = document.createElement("span");
      primarySpan.className = "distance-primary";
      const secondarySpan = document.createElement("span");
      secondarySpan.className = "distance-secondary";

      if (usingRoadData) {
        primarySpan.textContent = `${formatMin(row.durationMin)} · ${formatKm(row.roadKm)}`;
        secondarySpan.textContent = `lurus ${formatKm(row.straightKm)}`;
        metricsCol.appendChild(primarySpan);
        metricsCol.appendChild(secondarySpan);
      } else {
        primarySpan.textContent = `${formatKm(row.straightKm)} (lurus)`;
        metricsCol.appendChild(primarySpan);
      }

      const dirLink = document.createElement("a");
      dirLink.className = "route-link";
      dirLink.target = "_blank";
      dirLink.rel = "noopener noreferrer";
      dirLink.href = `https://www.google.com/maps/dir/?api=1&origin=${row.lat.toFixed(
        6
      )},${row.lng.toFixed(6)}&destination=${activeTarget.lat.toFixed(
        6
      )},${activeTarget.lng.toFixed(6)}&travelmode=driving`;
      dirLink.textContent = "Rute ↗";
      dirLink.title = `Buka navigasi Google Maps dari ${row.label}`;
      dirLink.setAttribute("aria-label", `Buka navigasi Google Maps dari ${row.label}`);

      rightWrap.appendChild(metricsCol);
      rightWrap.appendChild(dirLink);

      li.appendChild(nameWrap);
      li.appendChild(rightWrap);
      distanceListEl.appendChild(li);
    });

    const destParam = `${activeTarget.lat.toFixed(6)},${activeTarget.lng.toFixed(6)}`;
    btnOpenGmaps.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      destParam
    )}`;
    btnFindCafe.href = `https://www.google.com/maps/search/cafe+restoran/@${activeTarget.lat.toFixed(
      6
    )},${activeTarget.lng.toFixed(6)},15z`;

    renderAuditTables(audit, usingRoadData);
  }

  function renderAuditTables(activeAudit, usingRoadData) {
    const evalCount = state.roadMatrix ? state.roadMatrix.evaluatedCount : 0;
    auditBasisTextEl.textContent = usingRoadData
      ? `Basis aktif: Jaringan Jalan OSRM v1 (driving, ${evalCount} kandidat jalan dievaluasi) + referensi Haversine WGS-84 (R = ${Geometry.EARTH_RADIUS_KM} km).`
      : `Basis aktif: Geometri Bola Bumi WGS-84 (Haversine R = ${Geometry.EARTH_RADIUS_KM} km, tanpa estimasi jalan).`;

    auditMethodsTbody.replaceChildren();
    const candidateModes = ["fair", "efficient", "centroid"];
    if (state.customTarget) candidateModes.push("custom");

    const candidateAudits = candidateModes
      .map((mKey) => {
        const target = getTargetForMode(mKey);
        if (!target) return null;
        return {
          mKey,
          audit: Geometry.computeAuditMetrics(state.points, target, getLegsForMode(mKey)),
        };
      })
      .filter(Boolean);

    const compareOnRoad =
      state.metric === "road" && candidateAudits.every((entry) => entry.audit.hasCompleteRoad);

    candidateAudits.forEach(({ mKey, audit: mAudit }) => {
      const tr = document.createElement("tr");
      if (mKey === state.mode) tr.className = "audit-row-active";

      const tdName = document.createElement("td");
      tdName.textContent = MODE_META[mKey].shortLabel;

      const tdMax = document.createElement("td");
      tdMax.className = "num";
      const tdSpread = document.createElement("td");
      tdSpread.className = "num";
      const tdTotal = document.createElement("td");
      tdTotal.className = "num";
      const tdStd = document.createElement("td");
      tdStd.className = "num";

      if (compareOnRoad) {
        const d = mAudit.durationSummary;
        tdMax.textContent = formatMinPrecise(d.max);
        tdSpread.textContent = formatMinPrecise(d.spread);
        tdTotal.textContent = formatMinPrecise(d.weightedTotal);
        tdStd.textContent = formatMinPrecise(d.stdDev);
      } else {
        const s = mAudit.straightSummary;
        tdMax.textContent = formatKm(s.max);
        tdSpread.textContent = formatKm(s.spread);
        tdTotal.textContent = formatKm(s.weightedTotal);
        tdStd.textContent = formatKm(s.stdDev);
      }

      tr.appendChild(tdName);
      tr.appendChild(tdMax);
      tr.appendChild(tdSpread);
      tr.appendChild(tdTotal);
      tr.appendChild(tdStd);
      auditMethodsTbody.appendChild(tr);
    });

    auditLegsTbody.replaceChildren();
    activeAudit.rows.forEach((row) => {
      const tr = document.createElement("tr");

      const tdLoc = document.createElement("td");
      tdLoc.textContent = row.label;

      const tdPax = document.createElement("td");
      tdPax.className = "num";
      tdPax.textContent = String(row.pax);

      const tdStraight = document.createElement("td");
      tdStraight.className = "num";
      tdStraight.textContent = formatKm(row.straightKm);

      const tdRoad = document.createElement("td");
      tdRoad.className = "num";
      tdRoad.textContent = row.roadKm !== null ? formatKm(row.roadKm) : "-";

      const tdTime = document.createElement("td");
      tdTime.className = "num";
      tdTime.textContent = row.durationMin !== null ? formatMinPrecise(row.durationMin) : "-";

      const tdRatio = document.createElement("td");
      tdRatio.className = "num";
      tdRatio.textContent =
        row.detourRatio !== null ? `${row.detourRatio.toFixed(2).replace(".", ",")}×` : "-";

      tr.appendChild(tdLoc);
      tr.appendChild(tdPax);
      tr.appendChild(tdStraight);
      tr.appendChild(tdRoad);
      tr.appendChild(tdTime);
      tr.appendChild(tdRatio);
      auditLegsTbody.appendChild(tr);
    });
  }

  function renderNearby() {
    Array.from(nearbyCategoryBar.querySelectorAll(".chip-btn")).forEach((btn) => {
      const isSelected = btn.dataset.category === state.nearbyCategory;
      btn.classList.toggle("is-active", isSelected);
      btn.setAttribute("aria-pressed", String(isSelected));
    });

    nearbySpinner.hidden = !state.isLoadingNearby;
    nearbyListEl.replaceChildren();

    if (!state.nearbyCategory) {
      nearbyListEl.hidden = true;
      nearbyEmptyEl.hidden = false;
      nearbyEmptyEl.textContent =
        "Pilih kategori di atas untuk mencari stasiun/halte, kafe, restoran, atau mal di sekitar titik ketemuan.";
      return;
    }

    if (state.isLoadingNearby) {
      nearbyListEl.hidden = true;
      nearbyEmptyEl.hidden = false;
      nearbyEmptyEl.textContent = "Mencari tempat terdekat...";
      return;
    }

    if (state.nearbyItems.length === 0) {
      nearbyListEl.hidden = true;
      nearbyEmptyEl.hidden = false;
      nearbyEmptyEl.textContent =
        "Belum ketemu di data OpenStreetMap radius ~1,8 km. Gunakan tombol 'Kafe Sekitar (GMaps)' di atas untuk pencarian lebih lengkap.";
      return;
    }

    nearbyEmptyEl.hidden = true;
    nearbyListEl.hidden = false;

    state.nearbyItems.forEach((venue) => {
      const li = document.createElement("li");
      li.className = "nearby-item";

      const info = document.createElement("div");
      info.className = "nearby-info";

      const nameEl = document.createElement("span");
      nameEl.className = "nearby-name";
      nameEl.textContent = venue.name;

      const metaEl = document.createElement("span");
      metaEl.className = "nearby-meta";
      const distText =
        venue.distanceFromMidKm < 1
          ? `${Math.round(venue.distanceFromMidKm * 1000)} m dari titik tengah`
          : `${formatKm(venue.distanceFromMidKm)} dari titik tengah`;
      metaEl.textContent = venue.meta ? `${distText} · ${venue.meta}` : distText;

      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const pickBtn = document.createElement("button");
      pickBtn.type = "button";
      pickBtn.className = "btn btn-outline btn-xs";
      pickBtn.textContent = "Pilih Titik Ini";
      pickBtn.addEventListener("click", () => {
        setCustomMeetingTarget(venue.name, venue.lat, venue.lng, false);
      });

      li.appendChild(info);
      li.appendChild(pickBtn);
      nearbyListEl.appendChild(li);
    });
  }

  function renderMap(fitBounds = false) {
    routeLayer.clearLayers();
    participantLayer.clearLayers();
    midpointLayer.clearLayers();

    const boundsCoords = [];

    // 1. Participant markers (XSS-safe DOM elements + safe Tooltip DOM node)
    state.points.forEach((pt, idx) => {
      const toneIndex = idx % MARKER_TONE_COUNT;
      boundsCoords.push([pt.lat, pt.lng]);

      const markerEl = document.createElement("div");
      markerEl.className = `pin-marker marker-tone-${toneIndex}`;
      markerEl.textContent = String(idx + 1);

      const icon = L.divIcon({
        className: "",
        html: markerEl,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });

      const marker = L.marker([pt.lat, pt.lng], { icon, draggable: true }).addTo(participantLayer);
      const tooltipLabel = pt.pax > 1 ? `${pt.label} (${pt.pax} org)` : pt.label;
      marker.bindTooltip(createSafeTooltipNode(tooltipLabel), {
        direction: "top",
        offset: [0, -14],
      });

      marker.on("dragend", () => {
        const pos = marker.getLatLng();
        pt.lat = pos.lat;
        pt.lng = pos.lng;
        recalculate({ fitBounds: false });
      });
    });

    // 2. Route lines + Midpoint markers
    const activeTarget = getActiveTarget();
    if (activeTarget && state.points.length >= 2) {
      const hasRoadPaths =
        state.metric === "road" &&
        Array.isArray(state.activeRouteLegs) &&
        state.activeRouteLegs.length === state.points.length;

      state.points.forEach((pt, idx) => {
        const toneVar = `--marker-${idx % MARKER_TONE_COUNT}`;
        const strokeColor = getThemeToken(toneVar) || getThemeToken("--primary");
        const leg = hasRoadPaths ? state.activeRouteLegs[idx] : null;

        if (leg && Array.isArray(leg.path) && leg.path.length >= 2) {
          L.polyline(leg.path, {
            color: strokeColor,
            weight: 3.5,
            opacity: 0.78,
          }).addTo(routeLayer);
        } else {
          L.polyline(
            [
              [pt.lat, pt.lng],
              [activeTarget.lat, activeTarget.lng],
            ],
            {
              color: strokeColor,
              weight: 2.5,
              opacity: 0.68,
              dashArray: "6 6",
            }
          ).addTo(routeLayer);
        }
      });

      const modesToDraw = ["centroid", "efficient", "fair"];
      if (state.customTarget) modesToDraw.push("custom");

      modesToDraw.forEach((mKey) => {
        const coord = getTargetForMode(mKey);
        if (!coord) return;
        const mMeta = MODE_META[mKey];
        const isActive = state.mode === mKey;

        const pinDiv = document.createElement("div");
        pinDiv.className = `midpoint-marker ${mMeta.toneClass}${isActive ? "" : " is-inactive"}`;
        pinDiv.textContent = mMeta.symbol;

        const icon = L.divIcon({
          className: "",
          html: pinDiv,
          iconSize: isActive ? [34, 34] : [22, 22],
          iconAnchor: isActive ? [17, 17] : [11, 11],
        });

        const marker = L.marker([coord.lat, coord.lng], {
          icon,
          draggable: mKey === "custom",
          zIndexOffset: isActive ? 600 : 250,
        }).addTo(midpointLayer);

        marker.bindTooltip(createSafeTooltipNode(mMeta.badge), {
          direction: "top",
          offset: [0, -16],
        });

        if (!isActive) {
          marker.on("click", () => {
            if (mKey !== "custom") state.lastAutoMode = mKey;
            state.mode = mKey;
            refreshActiveRoutesAndName();
          });
        }

        if (mKey === "custom") {
          marker.on("dragend", () => {
            const pos = marker.getLatLng();
            setCustomMeetingTarget("Titik Uji Geser", pos.lat, pos.lng, false);
          });
        }

        boundsCoords.push([coord.lat, coord.lng]);
      });
    } else if (state.customTarget) {
      const c = state.customTarget;
      const pinDiv = document.createElement("div");
      pinDiv.className = "midpoint-marker midpoint-tone-custom";
      pinDiv.textContent = MODE_META.custom.symbol;
      const icon = L.divIcon({
        className: "",
        html: pinDiv,
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      });
      L.marker([c.lat, c.lng], { icon }).addTo(midpointLayer);
      boundsCoords.push([c.lat, c.lng]);
    }

    if (fitBounds && boundsCoords.length > 0) {
      if (boundsCoords.length === 1) {
        map.setView(boundsCoords[0], 13);
      } else {
        map.fitBounds(boundsCoords, { padding: [46, 46], maxZoom: 14 });
      }
    }
  }

  // --- Search & Input Events ---
  async function runPlaceSearchNow(rawQuery) {
    const trimmed = rawQuery.trim();
    if (trimmed.length < 2) {
      state.searchResults = [];
      hideSearchResults();
      return;
    }

    // Direct coordinate or Google Maps URL parsing (instant, 0 network calls)
    const parsedDirect = Validators.parseCoordinateOrMapsInput(trimmed);
    if (parsedDirect) {
      if (searchAbortController) searchAbortController.abort();
      searchSpinner.hidden = true;
      state.searchResults = [
        {
          name: parsedDirect.label,
          meta: `Koordinat langsung (${formatCoords(parsedDirect.lat, parsedDirect.lng)})`,
          lat: parsedDirect.lat,
          lng: parsedDirect.lng,
          isDirectCoord: true,
        },
      ];
      state.activeSearchIndex = 0;
      renderSearchResults();
      return;
    }

    if (searchAbortController) {
      searchAbortController.abort();
    }
    searchAbortController = new AbortController();
    searchSpinner.hidden = false;
    clearError();

    try {
      const results = await Services.searchPlaces(trimmed, searchAbortController.signal);
      state.searchResults = results;
      state.activeSearchIndex = results.length > 0 ? 0 : -1;
      renderSearchResults();
    } catch (err) {
      if (Services.isAbortError(err)) return;
      showError("Pencarian lokasi gagal. Coba lagi, tempel koordinat, atau klik langsung di peta.");
      hideSearchResults();
    } finally {
      searchSpinner.hidden = true;
    }
  }

  searchInput.addEventListener("input", () => {
    const q = searchInput.value.trim();
    clearTimeout(searchDebounceTimer);
    if (q.length < 2) {
      if (searchAbortController) searchAbortController.abort();
      searchSpinner.hidden = true;
      state.searchResults = [];
      hideSearchResults();
      return;
    }

    // Instant feedback if coordinates / Google Maps URL pasted
    if (Validators.parseCoordinateOrMapsInput(q)) {
      runPlaceSearchNow(q);
      return;
    }

    searchDebounceTimer = setTimeout(() => {
      runPlaceSearchNow(q);
    }, 340);
  });

  searchInput.addEventListener("keydown", async (e) => {
    if (e.key === "ArrowDown" && !searchResultsEl.hidden && state.searchResults.length > 0) {
      e.preventDefault();
      state.activeSearchIndex = (state.activeSearchIndex + 1) % state.searchResults.length;
      renderSearchResults();
    } else if (e.key === "ArrowUp" && !searchResultsEl.hidden && state.searchResults.length > 0) {
      e.preventDefault();
      state.activeSearchIndex =
        (state.activeSearchIndex - 1 + state.searchResults.length) % state.searchResults.length;
      renderSearchResults();
    } else if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(searchDebounceTimer);

      if (!searchResultsEl.hidden && state.searchResults.length > 0) {
        const idx = state.activeSearchIndex >= 0 ? state.activeSearchIndex : 0;
        selectSearchItem(state.searchResults[idx]);
        return;
      }

      const q = searchInput.value.trim();
      if (q.length >= 2) {
        await runPlaceSearchNow(q);
        if (state.searchResults.length > 0) {
          selectSearchItem(state.searchResults[0]);
        }
      }
    } else if (e.key === "Escape") {
      hideSearchResults();
    }
  });

  document.addEventListener("click", (e) => {
    if (!searchInput.contains(e.target) && !searchResultsEl.contains(e.target)) {
      hideSearchResults();
    }
  });

  btnMyGps.addEventListener("click", () => {
    clearError();
    if (!navigator.geolocation) {
      showError("Browser ini tidak mendukung fitur Geolocation GPS.");
      return;
    }
    btnMyGps.disabled = true;
    btnMyGps.textContent = "Mencari GPS...";
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        btnMyGps.disabled = false;
        btnMyGps.textContent = "+ Lokasi Saya (GPS)";
        addParticipantPoint("Lokasi Saya", pos.coords.latitude, pos.coords.longitude, 1, true);
      },
      () => {
        btnMyGps.disabled = false;
        btnMyGps.textContent = "+ Lokasi Saya (GPS)";
        showError("Izin lokasi ditolak atau sinyal GPS tidak tersedia.");
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
    );
  });

  btnPickCustomMap.addEventListener("click", () => {
    setPickingCustomMode(!state.isPickingCustomOnMap);
  });

  btnClearCustom.addEventListener("click", () => {
    clearCustomMeetingTarget();
  });

  map.on("click", async (e) => {
    clearError();
    const { lat, lng } = e.latlng;

    if (state.isPickingCustomOnMap) {
      setCustomMeetingTarget("Titik Pilihan Peta", lat, lng, false);
      try {
        const area = await Services.reverseGeocode(lat, lng);
        if (
          state.customTarget &&
          Geometry.haversineKm(state.customTarget, { lat, lng }) < 0.03 &&
          state.customTarget.label === "Titik Pilihan Peta"
        ) {
          state.customTarget.label = area;
          state.placeNames.custom = area;
          syncUrlAndStorage();
          renderResult();
        }
      } catch {
        // Keep default custom label when offline
      }
      return;
    }

    const tempLabel = `Titik ${state.points.length + 1}`;
    const created = addParticipantPoint(tempLabel, lat, lng, 1, false);
    if (!created) return;

    const pinController = new AbortController();
    pinReverseControllers.set(created.id, pinController);

    try {
      const area = await Services.reverseGeocode(lat, lng, pinController.signal);
      const livePoint = state.points.find((p) => p.id === created.id);
      if (
        livePoint &&
        livePoint.label === tempLabel &&
        Geometry.haversineKm(livePoint, { lat, lng }) < 0.03
      ) {
        livePoint.label = Validators.sanitizeLabel(area.split(",")[0], tempLabel);
        syncUrlAndStorage();
        renderPoints();
        renderResult();
        renderMap(false);
      }
    } catch {
      // Keep fallback label when reverse geocoding is aborted or offline
    } finally {
      pinReverseControllers.delete(created.id);
    }
  });

  // Segmented Radio Groups (Click + ArrowLeft/ArrowRight keyboard support)
  function bindRadioGroup(buttons, onSelect) {
    buttons.forEach((btn, idx) => {
      btn.addEventListener("click", () => onSelect(btn));
      btn.addEventListener("keydown", (e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") {
          e.preventDefault();
          const next = buttons[(idx + 1) % buttons.length];
          next.focus();
          onSelect(next);
        } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
          e.preventDefault();
          const prev = buttons[(idx - 1 + buttons.length) % buttons.length];
          prev.focus();
          onSelect(prev);
        }
      });
    });
  }

  bindRadioGroup([metricRoadBtn, metricStraightBtn], (btn) => {
    const nextMetric = Validators.normalizeMetric(btn.dataset.metric);
    if (state.metric === nextMetric) return;
    state.metric = nextMetric;
    recalculate({ fitBounds: false });
  });

  bindRadioGroup([modeFairBtn, modeEfficientBtn, modeCentroidBtn], (btn) => {
    const nextMode = Validators.normalizeMode(btn.dataset.mode, false);
    state.lastAutoMode = nextMode;
    if (state.mode === nextMode) return;
    state.mode = nextMode;
    refreshActiveRoutesAndName();
  });

  // Nearby Venue Discovery
  nearbyCategoryBar.addEventListener("click", async (e) => {
    const btn = e.target.closest(".chip-btn");
    if (!btn) return;
    const cat = btn.dataset.category;
    if (!cat) return;

    if (state.nearbyCategory === cat && !state.isLoadingNearby) {
      clearNearbyState();
      return;
    }

    const activeTarget = getActiveTarget();
    if (!activeTarget) return;

    if (nearbyAbortController) {
      nearbyAbortController.abort();
    }
    nearbyAbortController = new AbortController();
    const { signal } = nearbyAbortController;

    state.nearbyCategory = cat;
    state.nearbyAnchor = { lat: activeTarget.lat, lng: activeTarget.lng };
    state.nearbyItems = [];
    state.isLoadingNearby = true;
    renderNearby();

    try {
      const items = await Services.searchNearbyVenues(activeTarget, cat, signal);
      if (signal.aborted) return;
      state.nearbyItems = items;
    } catch (err) {
      if (Services.isAbortError(err)) return;
      state.nearbyItems = [];
    } finally {
      if (!signal.aborted) {
        state.isLoadingNearby = false;
        renderNearby();
      }
    }
  });

  // Sample, Reset, Share, WA Copy, Audit Copy
  btnSample.addEventListener("click", () => {
    clearError();
    state.customTarget = null;
    if (state.mode === "custom") state.mode = "fair";
    state.points = SAMPLE_POINTS.map((p) => ({
      id: createId(),
      label: p.label,
      lat: p.lat,
      lng: p.lng,
      pax: p.pax,
    }));
    recalculate({ fitBounds: true });
  });

  btnReset.addEventListener("click", () => {
    pinReverseControllers.forEach((ctrl) => ctrl.abort());
    pinReverseControllers.clear();
    state.points = [];
    state.customTarget = null;
    state.mode = "fair";
    state.lastAutoMode = "fair";
    setPickingCustomMode(false);
    clearError();
    recalculate({ fitBounds: false });
    map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  });

  btnShareLink.addEventListener("click", async () => {
    if (state.points.length === 0) {
      showError("Tambahkan lokasi terlebih dahulu sebelum menyalin link skenario.");
      return;
    }
    syncUrlAndStorage();
    const qs = Validators.encodeScenarioParams(state);
    const fullUrl = `${window.location.origin !== "null" ? window.location.origin : ""}${window.location.pathname}?${qs}`;
    const ok = await copyTextSafely(fullUrl);
    if (ok) {
      if (!resultSectionEl.hidden) {
        showCopyFeedback("Link skenario tersalin ke clipboard.");
      }
    } else {
      showError("Gagal menyalin link otomatis.");
    }
  });

  btnCopyWa.addEventListener("click", async () => {
    const activeTarget = getActiveTarget();
    if (!activeTarget || state.points.length < 2) return;

    const meta = MODE_META[state.mode] || MODE_META.fair;
    const legs = getLegsForMode(state.mode);
    const audit = Geometry.computeAuditMetrics(state.points, activeTarget, legs);
    const usingRoad = state.metric === "road" && audit.hasCompleteRoad;
    const placeName =
      state.placeNames[state.mode] || formatCoords(activeTarget.lat, activeTarget.lng);

    const participantLines = audit.rows
      .slice()
      .sort((a, b) => (usingRoad ? a.durationMin - b.durationMin : a.straightKm - b.straightKm))
      .map((r) => {
        const paxSuffix = r.pax > 1 ? ` (${r.pax} org)` : "";
        if (usingRoad) {
          return `- ${r.label}${paxSuffix}: ~${formatMin(r.durationMin)} (${formatKm(r.roadKm)} jalan / ${formatKm(r.straightKm)} lurus)`;
        }
        return `- ${r.label}${paxSuffix}: ${formatKm(r.straightKm)} (garis lurus)`;
      })
      .join("\n");

    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${activeTarget.lat.toFixed(
      6
    )},${activeTarget.lng.toFixed(6)}`;

    const summaryText = [
      `*Tengahin — ${meta.badge}*`,
      `Area: ${placeName}`,
      `Koordinat: ${formatCoords(activeTarget.lat, activeTarget.lng)}`,
      `Basis: ${usingRoad ? "Rute Jalan OSRM (estimasi normal tanpa macet)" : "Garis Lurus Bola Bumi"}`,
      "",
      "Rincian tiap lokasi:",
      participantLines,
      "",
      `Google Maps: ${mapsUrl}`,
    ].join("\n");

    const ok = await copyTextSafely(summaryText);
    if (ok) {
      showCopyFeedback("Ringkasan WhatsApp tersalin ke clipboard.");
    } else {
      showError("Gagal menyalin otomatis ke clipboard.");
    }
  });

  btnCopyAudit.addEventListener("click", async () => {
    const activeTarget = getActiveTarget();
    if (!activeTarget || state.points.length < 2) return;

    const candidateComparison = {};
    ["fair", "efficient", "centroid", "custom"].forEach((mKey) => {
      const t = getTargetForMode(mKey);
      if (!t) return;
      candidateComparison[mKey] = Geometry.computeAuditMetrics(
        state.points,
        t,
        getLegsForMode(mKey)
      );
    });

    const auditPayload = {
      generatedAt: new Date().toISOString(),
      activeMode: state.mode,
      activeMetric: state.metric,
      earthRadiusKm: Geometry.EARTH_RADIUS_KM,
      roadCandidatesEvaluated: state.roadMatrix ? state.roadMatrix.evaluatedCount : 0,
      roadFallbackNote: state.roadFallbackNote || null,
      participants: state.points,
      activePlaceName: state.placeNames[state.mode] || null,
      candidates: candidateComparison,
    };

    const ok = await copyTextSafely(JSON.stringify(auditPayload, null, 2));
    if (ok) {
      showCopyFeedback("JSON Audit lengkap tersalin ke clipboard.");
    } else {
      showError("Gagal menyalin JSON Audit.");
    }
  });

  // Boot
  renderFavorites();
  renderNearby();
  recalculate({ fitBounds: state.points.length > 0 });
})();
