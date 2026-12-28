/* In-app map, destination search, route planning and GPS ride recording.
   - Rides still start from scooter power use (index.html). GPS keeps a ride alive while you are moving, so coasting or
     regen braking on a downhill no longer ends the ride (see window.gpsMoving, used by autoPower in index.html).
   - Vector map: MapLibre GL + OpenStreetMap data (CARTO styles) and Esri imagery for satellite. Falls back to a flat canvas map. */
(function () {
  "use strict";
  const cv = document.getElementById("gmap");
  if (!cv || typeof R === "undefined" || typeof S === "undefined") return;
  const ctx = cv.getContext("2d");
  const el = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ---------- map sources ---------- */
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  const ESRI_ROADS = "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}";
  const ESRI_LABELS = "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}";
  const STY = {
    dark: "https://tiles.openfreemap.org/styles/dark",
    light: "https://tiles.openfreemap.org/styles/liberty",
    sat: {
      version: 8,
      sources: {
        sat: { type: "raster", tiles: [ESRI], tileSize: 256, maxzoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" },
        satr: { type: "raster", tiles: [ESRI_ROADS], tileSize: 256, maxzoom: 19 },
        satl: { type: "raster", tiles: [ESRI_LABELS], tileSize: 256, maxzoom: 19 }
      },
      layers: [
        { id: "sat", type: "raster", source: "sat" },
        { id: "sat-roads", type: "raster", source: "satr", paint: { "raster-opacity": 0.72 } },
        { id: "sat-labels", type: "raster", source: "satl" }
      ]
    }
  };
  const RAST = {
    dark: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png",
    light: "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}@2x.png",
    sat: ESRI
  };
  const CREDIT = { dark: "© OpenStreetMap contributors · OpenFreeMap", light: "© OpenStreetMap contributors · OpenFreeMap", sat: "Imagery © Esri, Maxar, Earthstar Geographics" };
  const HOUSE = '<svg viewBox="0 0 24 24"><path d="M4 11l8-6.5 8 6.5v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"/></svg>';
  const isLight = () => document.body.classList.contains("light");
  const kind = () => M.sat ? "sat" : isLight() ? "light" : "dark";

  const last0 = LS.get("lastPos", null);
  const M = { z: last0 ? 16 : 3.9, lat: last0 ? last0[0] : 22.5, lon: last0 ? last0[1] : 79, follow: true, pos: last0, view: null,
    hd: 0, sat: !!LS.get("mapSat", false), dest: null, from: null, nav: null, navInfo: null, needRoute: false };
  const T = { watch: null, pts: [], km: 0, vmax: 0, sp: 0, lastT: 0, fixT: 0, lastMoveT: 0, hist: [], acc: 0 };
  let navOn = false, navRide = false, stepIdx = 1, said = 0, lastStep = -1, offCnt = 0, pendingStart = false, navTotal = 0, navCum = [];
  // follow camera (Google-style: heading up, tilted, the arrow sits in the lower part of the screen)
  const CAM = { on: false, raf: 0, padH: 0, from: null, to: null, cur: null, t0: 0, dur: 1000, b0: 0, b1: 0, bear: 0, pitch: 0, z: 17, zT: 17, zoff: 0, lastFix: 0 };
  const PITCH = 0; // flat, so the dot is exactly where you are
  let GL = null, glReady = false, glEver = false, glTried = false, curKind = "", posEl = null, posMk = null, destEl = null, destMk = null, fromEl = null, fromMk = null, homeEl = null, homeMk = null, routing = false;
  let home = LS.get("home", null), pickHome = false, resumeT = 0, posArrow = false;
  const accent = () => getComputedStyle(document.body).getPropertyValue("--ac").trim() || "#3aa0ff";
  const visible = () => el("s-gps").classList.contains("a");
  const NAVC = "#ffb02e";

  /* ---------- projection ---------- */
  const W = z => 256 * Math.pow(2, z);
  const px = (lon, z) => (lon + 180) / 360 * W(z);
  const py = (lat, z) => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * W(z); };
  const lonOf = (x, z) => x / W(z) * 360 - 180;
  const latOf = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / W(z)))) * 180 / Math.PI;
  const hav = (a, b) => {
    const r = Math.PI / 180, dLa = (b[0] - a[0]) * r, dLo = (b[1] - a[1]) * r;
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLo / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(h));
  };
  const lerp = (a, b, k) => a + (b - a) * k;
  const norm360 = a => ((a % 360) + 360) % 360;
  const dAng = (a, b) => ((b - a + 540) % 360) - 180;           // shortest turn from a to b
  const bearing = (a, b) => {
    const r = Math.PI / 180, dl = (b[1] - a[1]) * r;
    const y = Math.sin(dl) * Math.cos(b[0] * r), x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos(dl);
    return norm360(Math.atan2(y, x) / r);
  };
  // the part of the planned route that is still ahead of you (the part behind is not drawn)
  const navLine = () => {
    const P = M.nav || [];
    if (!navOn || !M.navPos || !P.length) return P;
    return [M.navPos.pt].concat(P.slice(M.navPos.idx + 1));
  };

  /* ---------- flat canvas map (fallback) ---------- */
  const cache = new Map();
  let queued = false;
  const csched = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; draw(); }); };
  const sched = () => { if (GL) glSync(); else csched(); };
  function tile(k, z, x, y) {
    const key = k + z + "/" + x + "/" + y; let i = cache.get(key);
    if (!i) {
      i = new Image(); i.onload = csched;
      i.src = RAST[k].replace("{s}", "abcd"[(x + y) % 4]).replace("{z}", z).replace("{x}", x).replace("{y}", y);
      cache.set(key, i); if (cache.size > 260) cache.delete(cache.keys().next().value);
    }
    return i;
  }
  function path(pts, z, ox, oy) {
    ctx.beginPath(); pts.forEach((p, i) => { const x = px(p[1], z) - ox, y = py(p[0], z) - oy; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  }
  function draw() {
    const w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const k = kind();
    ctx.fillStyle = k === "light" ? "#e8ecf1" : "#0a0c0f"; ctx.fillRect(0, 0, w, h);
    const z = Math.round(M.z), n = 2 ** z, ox = px(M.lon, z) - w / 2, oy = py(M.lat, z) - h / 2;
    for (let ty = Math.floor(oy / 256); ty <= Math.floor((oy + h) / 256); ty++) {
      if (ty < 0 || ty >= n) continue;
      for (let tx = Math.floor(ox / 256); tx <= Math.floor((ox + w) / 256); tx++) {
        const i = tile(k, z, ((tx % n) + n) % n, ty);
        if (i.complete && i.naturalWidth) ctx.drawImage(i, tx * 256 - ox, ty * 256 - oy, 256, 256);
      }
    }
    const ac = accent();
    ctx.lineJoin = ctx.lineCap = "round";
    const ahead = navLine();
    if (ahead.length > 1) {
      path(ahead, z, ox, oy); ctx.strokeStyle = "#000000"; ctx.globalAlpha = 0.45; ctx.lineWidth = 11; ctx.stroke(); ctx.globalAlpha = 1;
      ctx.strokeStyle = NAVC; ctx.lineWidth = 6; ctx.stroke();
    }
    const pts = M.view || []; // only a saved ride is drawn; the ride you are on is recorded, not drawn
    if (pts.length > 1) {
      path(pts, z, ox, oy);
      ctx.strokeStyle = ac; ctx.shadowColor = ac; ctx.shadowBlur = 12; ctx.lineWidth = 5; ctx.stroke();
      ctx.shadowBlur = 0; ctx.strokeStyle = "#ffffffcc"; ctx.lineWidth = 1.5; ctx.stroke();
      if (M.view) [[pts[0], "#2fe06b"], [pts[pts.length - 1], "#ff5a5a"]].forEach(([p, c]) => {
        const x = px(p[1], z) - ox, y = py(p[0], z) - oy;
        ctx.beginPath(); ctx.arc(x, y, 6, 0, 7); ctx.fillStyle = c; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = "#000"; ctx.stroke();
      });
    }
    if (M.dest) {
      const x = px(M.dest.lon, z) - ox, y = py(M.dest.lat, z) - oy;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.fillStyle = "#ff5a5a"; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = "#fff"; ctx.stroke();
    }
    if (home) {
      const x = px(home.lon, z) - ox, y = py(home.lat, z) - oy;
      ctx.beginPath(); ctx.arc(x, y, 11, 0, 7); ctx.fillStyle = "#6c5ce7"; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = "#fff"; ctx.stroke();
      ctx.fillStyle = "#fff"; ctx.font = "bold 12px sans-serif"; ctx.textAlign = "center"; ctx.fillText("H", x, y + 4); ctx.textAlign = "left";
    }
    if (M.from) {
      const x = px(M.from.lon, z) - ox, y = py(M.from.lat, z) - oy;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, 7); ctx.fillStyle = "#2fe06b"; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = "#fff"; ctx.stroke();
    }
    if (M.pos && !M.view) {
      const x = px(M.pos[1], z) - ox, y = py(M.pos[0], z) - oy, pulse = 14 + 5 * Math.sin(Date.now() / 400);
      ctx.beginPath(); ctx.arc(x, y, pulse, 0, 7); ctx.fillStyle = ac + "33"; ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, 7, 0, 7); ctx.fillStyle = ac; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = "#fff"; ctx.stroke();
    }
    ctx.fillStyle = k === "light" ? "#00000099" : "#ffffff80"; ctx.font = "9px Roboto, sans-serif"; ctx.textAlign = "left";
    ctx.fillText(CREDIT[k], 10, h - (navOn ? 100 : 8)); // above the trip bar while navigating
  }

  /* ---------- vector map (MapLibre) ---------- */
  const emptyFC = () => ({ type: "FeatureCollection", features: [] });
  function circlePoly(ll, rMeters, steps = 28) {
    const k = Math.cos(ll[0] * Math.PI / 180) * 111320, coords = [];
    for (let i = 0; i <= steps; i++) {
      const a = i / steps * Math.PI * 2;
      coords.push([ll[1] + Math.cos(a) * rMeters / (k || 1), ll[0] + Math.sin(a) * rMeters / 111320]);
    }
    return { type: "Feature", geometry: { type: "Polygon", coordinates: [coords] } };
  }
  const BILINGUAL_TF = ["case", ["has", "name:nonlatin"], ["concat", ["get", "name:latin"], "\n", ["get", "name:nonlatin"]], ["coalesce", ["get", "name_en"], ["get", "name"]]];
  let glWait = 0, glErrT = 0, lpTimer = 0, lpStart = null;
  function initGL() {
    if (typeof maplibregl === "undefined") { // the library loads in the background after the app opens
      if (++glWait < 40) setTimeout(() => { if (visible() && !glTried) initGL(); }, 250); else glTried = true;
      return;
    }
    glTried = true;
    try {
      curKind = kind();
      GL = new maplibregl.Map({
        container: "mlmap",
        style: STY[curKind],
        center: [M.lon, M.lat],
        zoom: M.z,
        attributionControl: false,
        fadeDuration: 150,
        refreshExpiredTiles: false,
        maxTileCacheSize: 120,
        maxPitch: 60
      });
      GL.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-left");
    } catch (e) { GL = null; return; }
    el("mapcard").classList.add("gl");
    const box = el("mlmap");
    CAM.padH = box.clientHeight || 600;
    GL.on("style.load", () => { clearTimeout(glErrT); onStyle(); });
    GL.on("click", e => { if (pickHome) saveHome(e.lngLat.lat, e.lngLat.lng); });
    GL.on("webglcontextlost", () => glFallback());
    GL.on("error", ev => {
      // Ignore individual tile/glyph/sprite errors; only fall back if initial style fails outright.
      if (!glEver && ev && ev.error && !ev.tile && !glErrT) {
        glErrT = setTimeout(() => { if (!glEver) glFallback(); }, 6000);
      }
    });
    GL.on("dragstart", () => { M.follow = false; clearTimeout(resumeT); clearTimeout(lpTimer); });
    GL.on("dragend", () => { // while navigating, go back to following you a few seconds after you let go
      clearTimeout(resumeT); if (navOn) resumeT = setTimeout(() => { if (navOn && !M.follow) live(); }, 8000);
    });
    GL.on("zoomstart", () => clearTimeout(lpTimer));
    GL.on("zoom", e => {
      M.z = GL.getZoom();
      if (CAM.on && e && e.originalEvent) { CAM.z = M.z; CAM.zT = M.z; CAM.zoff = M.z - baseZ(T.sp); } // pinch while following
    });
    // Long-press anywhere on the map to drop a pin and route there (works even without typing)
    box.addEventListener("pointerdown", e => {
      if (pickHome || navOn || e.button > 0) return;
      lpStart = { x: e.clientX, y: e.clientY };
      clearTimeout(lpTimer);
      lpTimer = setTimeout(() => {
        lpTimer = 0; if (!GL || !glReady || !lpStart) return;
        const r = box.getBoundingClientRect(), ll = GL.unproject([lpStart.x - r.left, lpStart.y - r.top]);
        pickPoint(ll.lat, ll.lng);
      }, 550);
    }, { passive: true });
    box.addEventListener("pointermove", e => {
      if (lpStart && Math.hypot(e.clientX - lpStart.x, e.clientY - lpStart.y) > 10) { clearTimeout(lpTimer); lpStart = null; }
    }, { passive: true });
    ["pointerup", "pointercancel"].forEach(ev => box.addEventListener(ev, () => { clearTimeout(lpTimer); lpStart = null; }, { passive: true }));
    clearTimeout(glErrT);
    glErrT = setTimeout(() => { if (!glEver) glFallback(); }, 15000);
  }
  window.addEventListener("online", () => {
    if (!GL && typeof maplibregl !== "undefined" && visible()) { glTried = false; initGL(); }
  });
  function onStyle() { if (!GL) return; glReady = true; glEver = true; glLayers(); glSync(); }
  function glFallback() {
    clearTimeout(glErrT);
    if (!GL) return;
    try { GL.remove(); } catch (e) {}
    GL = null; glReady = false; el("mapcard").classList.remove("gl"); csched();
  }
  function addDarkDetails() {
    // OpenFreeMap's dark style omits parks and POIs; add them directly from the same vector source so all shops, hospitals, charging, transit and temples show cleanly.
    const st = GL.getStyle(), srcs = (st && st.sources) || {}, vs = Object.keys(srcs).find(k => srcs[k].type === "vector");
    if (!vs) return;
    const beforeLabel = (st.layers || []).find(l => l.type === "symbol")?.id;
    try {
      if (!GL.getLayer("dk-park")) {
        GL.addLayer({ id: "dk-park", type: "fill", source: vs, "source-layer": "park",
          filter: ["match", ["geometry-type"], ["MultiPolygon", "Polygon"], true, false],
          paint: { "fill-color": "#14261f", "fill-opacity": 0.6 } }, beforeLabel);
      }
      const poiPaint = { "text-color": "#c9d4e4", "text-halo-color": "#0c0f14", "text-halo-width": 1.2, "text-halo-blur": 0.4, "icon-opacity": 0.9 };
      if (!GL.getLayer("dk-poi-transit")) {
        GL.addLayer({ id: "dk-poi-transit", type: "symbol", source: vs, "source-layer": "poi", minzoom: 12.5,
          filter: ["match", ["get", "class"], ["airport", "bus", "rail"], true, false],
          layout: { "icon-image": ["to-string", ["get", "class"]], "icon-size": 0.72, "text-field": BILINGUAL_TF,
            "text-font": ["Noto Sans Regular"], "text-size": 11.5, "text-anchor": "left", "text-offset": [0.9, 0], "text-max-width": 9 },
          paint: { "text-color": "#8cc6ff", "text-halo-color": "#0c0f14", "text-halo-width": 1.2, "text-halo-blur": 0.4 } });
      }
      if (!GL.getLayer("dk-poi-top")) {
        GL.addLayer({ id: "dk-poi-top", type: "symbol", source: vs, "source-layer": "poi", minzoom: 14.5,
          filter: ["all", ["match", ["geometry-type"], ["MultiPoint", "Point"], true, false], [">=", ["get", "rank"], 1], ["<", ["get", "rank"], 7]],
          layout: { "icon-image": ["match", ["get", "subclass"], ["florist", "furniture"], ["get", "subclass"], ["get", "class"]],
            "icon-size": 0.85, "text-field": BILINGUAL_TF, "text-font": ["Noto Sans Regular"], "text-size": 11, "text-anchor": "top", "text-offset": [0, 0.7], "text-max-width": 8 },
          paint: poiPaint });
      }
      if (!GL.getLayer("dk-poi-more")) {
        GL.addLayer({ id: "dk-poi-more", type: "symbol", source: vs, "source-layer": "poi", minzoom: 16.5,
          filter: ["all", ["match", ["geometry-type"], ["MultiPoint", "Point"], true, false], [">=", ["get", "rank"], 7], ["<", ["get", "rank"], 25]],
          layout: { "icon-image": ["match", ["get", "subclass"], ["florist", "furniture"], ["get", "subclass"], ["get", "class"]],
            "icon-size": 0.78, "text-field": BILINGUAL_TF, "text-font": ["Noto Sans Regular"], "text-size": 10.5, "text-anchor": "top", "text-offset": [0, 0.65], "text-max-width": 8 },
          paint: poiPaint });
      }
    } catch (e) {}
  }
  function glLayers() {
    const c = accent(), rnd = { "line-cap": "round", "line-join": "round" };
    if (GL.getSource("route")) return; // layers already there
    for (const k in sent) delete sent[k];
    if (kind() === "dark") addDarkDetails();
    // Subtle 3D buildings on vector styles (kept light so mid-range phones stay smooth)
    try {
      if (kind() !== "sat" && !GL.getLayer("bld3d")) {
        const srcs = GL.getStyle().sources || {}, vs = Object.keys(srcs).find(k => srcs[k].type === "vector");
        if (vs) GL.addLayer({ id: "bld3d", type: "fill-extrusion", source: vs, "source-layer": "building", minzoom: 15,
          paint: { "fill-extrusion-color": kind() === "dark" ? "#1d2838" : "#cfd8e3", "fill-extrusion-height": ["coalesce", ["get", "render_height"], 7],
                   "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0], "fill-extrusion-opacity": 0.55 } });
      }
    } catch (e) {}
    try {
      GL.addSource("acc", { type: "geojson", data: emptyFC() });
      GL.addLayer({ id: "acc-fill", type: "fill", source: "acc", paint: { "fill-color": c, "fill-opacity": 0.14 } });
      GL.addLayer({ id: "acc-ring", type: "line", source: "acc", paint: { "line-color": c, "line-opacity": 0.45, "line-width": 1.2 } });
      GL.addSource("nav", { type: "geojson", data: emptyFC() });
      GL.addLayer({ id: "nav-case", type: "line", source: "nav", layout: rnd, paint: { "line-color": "#000000", "line-opacity": 0.55, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 5, 17, 13] } });
      GL.addLayer({ id: "nav", type: "line", source: "nav", layout: rnd, paint: { "line-color": NAVC, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3.5, 17, 8.5] } });
      GL.addSource("route", { type: "geojson", data: emptyFC() });
      GL.addLayer({ id: "route-glow", type: "line", source: "route", layout: rnd, paint: { "line-color": c, "line-width": 11, "line-blur": 8, "line-opacity": 0.65 } });
      GL.addLayer({ id: "route-main", type: "line", source: "route", layout: rnd, paint: { "line-color": c, "line-width": 4.5 } });
      GL.addLayer({ id: "route-core", type: "line", source: "route", layout: rnd, paint: { "line-color": "#ffffff", "line-width": 1.4, "line-opacity": 0.85 } });
      GL.addSource("ends", { type: "geojson", data: emptyFC() });
      GL.addLayer({ id: "ends", type: "circle", source: "ends", paint: { "circle-radius": 6.5, "circle-color": ["get", "c"], "circle-stroke-width": 2, "circle-stroke-color": "#000000" } });
    } catch (e) {}
    if (!posEl) {
      posEl = document.createElement("div"); posEl.className = "posdot";
      posMk = new maplibregl.Marker({ element: posEl, rotationAlignment: "map", pitchAlignment: "map" });
      destEl = document.createElement("div"); destEl.className = "destpin"; destMk = new maplibregl.Marker({ element: destEl });
      fromEl = document.createElement("div"); fromEl.className = "frompin"; fromMk = new maplibregl.Marker({ element: fromEl });
      homeEl = document.createElement("div"); homeEl.className = "homepin"; homeEl.innerHTML = HOUSE; homeMk = new maplibregl.Marker({ element: homeEl });
    }
  }
  const sent = {}, ARROW = '<svg viewBox="0 0 24 24"><path d="M12 2.5L20 21l-8-4.2L4 21z"/></svg>';
  let lastAc = "";
  function put(id, sig, data) { if (sent[id] === sig || !GL.getSource(id)) return; sent[id] = sig; GL.getSource(id).setData(data); }
  // arrow while you are being followed (riding or navigating), pulsing dot otherwise
  function setPuck() {
    if (!posEl) return;
    const a = chaseOn(); if (a === posArrow) return;
    posArrow = a; posEl.classList.toggle("posarrow", a); posEl.classList.toggle("posdot", !a); posEl.innerHTML = a ? ARROW : "";
  }
  function glSync() {
    if (!GL || !glReady || !visible()) return;
    const c = accent(), pts = M.view || [], ll = pts.map(q => [q[1], q[0]]); // saved rides only; the live trail is not drawn
    if (c !== lastAc) { lastAc = c; ["route-glow", "route-main", "acc-ring"].forEach(id => GL.getLayer(id) && GL.setPaintProperty(id, "line-color", c)); if (GL.getLayer("acc-fill")) GL.setPaintProperty("acc-fill", "fill-color", c); }
    const line = a => a.length > 1 ? { type: "Feature", geometry: { type: "LineString", coordinates: a } } : emptyFC();
    put("route", "v" + ll.length + (ll[0] || ""), line(ll));
    const ahead = navLine();
    put("nav", ahead.length + ":" + (ahead[0] || ""), line(ahead.map(q => [q[1], q[0]])));
    put("ends", "e" + ll.length + (ll[0] || ""), M.view && ll.length > 1 ? { type: "FeatureCollection", features: [
      { type: "Feature", properties: { c: "#2fe06b" }, geometry: { type: "Point", coordinates: ll[0] } },
      { type: "Feature", properties: { c: "#ff5a5a" }, geometry: { type: "Point", coordinates: ll[ll.length - 1] } }] } : emptyFC());
    const showAcc = M.pos && !M.view && T.acc >= 12 && T.acc <= 250 && !chaseOn();
    put("acc", showAcc ? M.pos[0].toFixed(5) + "," + M.pos[1].toFixed(5) + ":" + Math.round(T.acc) : "0", showAcc ? circlePoly(M.pos, T.acc) : emptyFC());
    if (M.pos && !M.view) {
      setPuck();
      if (!posEl.isConnected) { const q0 = M.snap ? M.snap.ll : M.pos; posMk.setLngLat([q0[1], q0[0]]); posMk.addTo(GL); }
      else if (!chaseOn()) posMk.setLngLat([M.pos[1], M.pos[0]]);
    } else if (posEl.isConnected) posMk.remove();
    if (M.dest) { destMk.setLngLat([M.dest.lon, M.dest.lat]); if (!destEl.isConnected) destMk.addTo(GL); }
    else if (destEl.isConnected) destMk.remove();
    if (home) { homeMk.setLngLat([home.lon, home.lat]); if (!homeEl.isConnected) homeMk.addTo(GL); }
    else if (homeEl.isConnected) homeMk.remove();
    if (M.from) { fromMk.setLngLat([M.from.lon, M.from.lat]); if (!fromEl.isConnected) fromMk.addTo(GL); }
    else if (fromEl.isConnected) fromMk.remove();
    if (M.follow && !M.view && M.pos && !chaseOn()) GL.easeTo({ center: [M.pos[1], M.pos[0]], duration: 800, essential: true });
  }

  /* ---------- Google-style follow camera ---------- */
  const baseZ = v => v > 45 ? 16.2 : v > 25 ? 16.8 : 17.4;       // zoom out a little when you go faster
  const clampZ = z => Math.max(12, Math.min(19, z));
  const chaseOn = () => !!(GL && glReady && M.follow && !M.view && (navOn || R.on || T.sp >= 3 || (T.lastMoveT && Date.now() - T.lastMoveT < 15000)));
  const camPad = () => ({ top: Math.round((CAM.padH || 600) * 0.18), bottom: 0, left: 0, right: 0 }); // arrow sits low on screen
  function chaseReset() { CAM.on = false; CAM.lastFix = 0; if (CAM.raf) { cancelAnimationFrame(CAM.raf); CAM.raf = 0; } }
  function camFix(ll, spd) {       // a new GPS fix: glide the camera and arrow there over about a second
    if (!chaseOn() || !visible()) return;
    const now = performance.now();
    if (!CAM.on) {                 // start from wherever the map is now
      const c = GL.getCenter(); CAM.cur = [c.lat, c.lng]; CAM.bear = GL.getBearing(); CAM.pitch = GL.getPitch(); CAM.z = GL.getZoom(); CAM.on = true; CAM.lastFix = 0;
    }
    CAM.from = CAM.cur || ll; CAM.to = ll; CAM.t0 = now;
    CAM.dur = CAM.lastFix ? Math.max(450, Math.min(1600, now - CAM.lastFix)) : 1000; CAM.lastFix = now;
    CAM.b0 = CAM.bear; CAM.b1 = CAM.bear + dAng(norm360(CAM.bear), M.hd);
    CAM.zT = clampZ(baseZ(spd) + CAM.zoff);
    if (posMk) posMk.setRotation(M.hd);
    if (!CAM.raf) CAM.raf = requestAnimationFrame(camStep);
  }
  function camKick() { if (chaseOn() && CAM.on && !CAM.raf) CAM.raf = requestAnimationFrame(camStep); }
  function camStep(t) {
    CAM.raf = 0;
    if (!chaseOn() || !visible()) { CAM.on = false; return; }
    const k = Math.min(1, (t - CAM.t0) / CAM.dur);
    const cur = [lerp(CAM.from[0], CAM.to[0], k), lerp(CAM.from[1], CAM.to[1], k)];
    CAM.cur = cur; CAM.bear = lerp(CAM.b0, CAM.b1, k);
    CAM.z += (CAM.zT - CAM.z) * 0.08; CAM.pitch += (PITCH - CAM.pitch) * 0.08;
    posMk.setLngLat([cur[1], cur[0]]);
    GL.jumpTo({ center: [cur[1], cur[0]], bearing: norm360(CAM.bear), pitch: CAM.pitch, zoom: CAM.z, padding: camPad() });
    if (k < 1 || Math.abs(CAM.zT - CAM.z) > 0.02 || Math.abs(PITCH - CAM.pitch) > 0.3) CAM.raf = requestAnimationFrame(camStep);
  }
  // map look follows the app theme and the satellite switch
  function applyKind() {
    const k = kind();
    el("mapcard").classList.toggle("sat", k === "sat");
    if (GL && glEver) { if (k !== curKind) {
        curKind = k; glReady = false;
        GL.setStyle(STY[k], { diff: false }); // full reload so the route layers are added again on the new style
        setTimeout(() => { if (GL && !glReady && GL.isStyleLoaded()) onStyle(); }, 2500); // safety net if style.load was missed
      } }
    else csched();
  }
  window.addEventListener("themechange", applyKind);

  /* ---------- view control ---------- */
  function center(lat, lon) {
    M.lat = lat; M.lon = lon;
    if (GL) { if (glReady) GL.easeTo({ center: [lon, lat], duration: 400 }); } else csched();
  }
  function fit(pts) {
    if (!pts || pts.length < 2) return;
    if (GL) {
      if (!glReady) return;
      const b = new maplibregl.LngLatBounds(); pts.forEach(q => b.extend([q[1], q[0]]));
      GL.fitBounds(b, { padding: { top: 90, bottom: 60, left: 50, right: 70 }, pitch: 0, bearing: 0, duration: 700, maxZoom: 17 }); return;
    }
    const w = cv.clientWidth - 70, h = cv.clientHeight - 150; if (w <= 0) return;
    let a = 90, b = -90, c = 180, d = -180;
    pts.forEach(p => { a = Math.min(a, p[0]); b = Math.max(b, p[0]); c = Math.min(c, p[1]); d = Math.max(d, p[1]); });
    let z = 18;
    while (z > 3 && (Math.abs(px(d, z) - px(c, z)) > w || Math.abs(py(a, z) - py(b, z)) > h)) z--;
    M.z = z; center((a + b) / 2, (c + d) / 2);
  }
  function live() {
    M.view = null; M.follow = true;
    if (GL && glReady && M.pos) {
      if (chaseOn()) { CAM.on = false; camFix(M.snap ? M.snap.ll : M.pos, T.sp); }
      else GL.easeTo({ center: [M.pos[1], M.pos[0]], zoom: Math.max(GL.getZoom(), 16), pitch: 0, bearing: 0, duration: 700 });
    } else if (M.pos) { M.z = Math.max(M.z, 16); center(M.pos[0], M.pos[1]); }
    sched(); setMsg(); renderList();
  }
  const zoom = d => {
    if (GL) {
      if (!glReady) return;
      if (chaseOn() && CAM.on) { CAM.zoff = Math.max(-4, Math.min(3, CAM.zoff + d)); CAM.zT = clampZ(baseZ(T.sp) + CAM.zoff); camKick(); return; } // keeps following you
      d > 0 ? GL.zoomIn() : GL.zoomOut(); return;
    }
    M.z = Math.max(3, Math.min(19, M.z + d)); csched();
  };
  el("m-in").onclick = () => zoom(1); el("m-out").onclick = () => zoom(-1); el("m-loc").onclick = live;
  el("m-sat").classList.toggle("on", M.sat);
  el("m-sat").onclick = () => { M.sat = !M.sat; LS.set("mapSat", M.sat); el("m-sat").classList.toggle("on", M.sat); applyKind(); };

  // canvas fallback: drag to pan, two fingers to zoom (MapLibre handles its own gestures)
  const ptr = new Map(); let pinch0 = 0;
  cv.addEventListener("pointerdown", e => { cv.setPointerCapture(e.pointerId); ptr.set(e.pointerId, e); pinch0 = 0; });
  cv.addEventListener("pointermove", e => {
    const o = ptr.get(e.pointerId); if (!o) return;
    if (ptr.size === 1) {
      const x = px(M.lon, M.z) - (e.clientX - o.clientX), y = py(M.lat, M.z) - (e.clientY - o.clientY);
      M.follow = false; M.lon = lonOf(x, M.z); M.lat = Math.max(-80, Math.min(80, latOf(y, M.z))); csched();
    } else if (ptr.size === 2) {
      ptr.set(e.pointerId, e); const [a, b] = [...ptr.values()], dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (!pinch0) pinch0 = dist; else if (dist / pinch0 > 1.5) { zoom(1); pinch0 = dist; } else if (dist / pinch0 < 0.67) { zoom(-1); pinch0 = dist; }
      return;
    }
    ptr.set(e.pointerId, e);
  });
  cv.addEventListener("click", e => {
    if (!pickHome || GL) return;
    const r = cv.getBoundingClientRect(), z = Math.round(M.z);
    saveHome(latOf(py(M.lat, z) - r.height / 2 + (e.clientY - r.top), z), lonOf(px(M.lon, z) - r.width / 2 + (e.clientX - r.left), z));
  });
  const up = e => { ptr.delete(e.pointerId); pinch0 = 0; };
  cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);

  /* ---------- from / to search and route (India first) ---------- */
  const q = el("m-q"), qf = el("m-from"), res = el("m-res"), xb = el("m-x");
  const INDIA = "68.1,6.7,97.5,37.2"; // covers all of India including Ladakh & J&K
  let timer = 0, found = [], active = "to";
  const fmtT = m => m >= 60 ? Math.floor(m / 60) + " h " + Math.round(m % 60) + " min" : Math.max(1, Math.round(m)) + " min";
  const fmtD = m => m < 1000 ? Math.round(m / 10) * 10 + " m" : (m < 10000 ? (m / 1000).toFixed(1) : Math.round(m / 1000)) + " km";
  const note = t => { res.innerHTML = '<div class="note" style="padding:12px 14px">' + t + "</div>"; res.hidden = false; };
  const near = () => M.pos ? "&lat=" + M.pos[0] + "&lon=" + M.pos[1] : "";
  const viewbox = () => M.pos ? `&viewbox=${(M.pos[1] - 0.5).toFixed(4)},${(M.pos[0] + 0.5).toFixed(4)},${(M.pos[1] + 0.5).toFixed(4)},${(M.pos[0] - 0.5).toFixed(4)}&bounded=0` : "";

  function fromPhoton(j) {
    const feats = j.features || [];
    const inOnly = feats.filter(f => !f.properties || !f.properties.countrycode || f.properties.countrycode === "IN");
    const use = inOnly.length ? inOnly : feats;
    return use.map(f => {
      const p = f.properties || {};
      const type = p.osm_value && !["yes", "unclassified"].includes(p.osm_value) ? p.osm_value.replace(/_/g, " ") : "";
      return {
        name: p.name || p.street || p.city || "Place",
        lat: f.geometry.coordinates[1],
        lon: f.geometry.coordinates[0],
        cc: p.countrycode || "",
        sub: [type, p.name && p.street ? p.street : null, p.district, p.city || p.county, p.state, p.postcode].filter(Boolean).join(", ")
      };
    });
  }
  function fromNominatim(a) {
    return (a || []).map(r => {
      const ad = r.address || {};
      const parts = String(r.display_name || "").split(", ");
      const sub = [
        r.type && !["yes", "administrative"].includes(r.type) ? r.type.replace(/_/g, " ") : "",
        ad.road || ad.neighbourhood || "",
        ad.suburb || ad.city_district || ad.village || ad.town || "",
        ad.city || ad.county || ad.state_district || "",
        ad.state || "",
        ad.postcode || ""
      ].filter(Boolean);
      return {
        name: r.name || parts[0] || "Place",
        lat: parseFloat(r.lat),
        lon: parseFloat(r.lon),
        cc: "IN",
        sub: sub.length ? [...new Set(sub)].join(", ") : parts.slice(1, 5).join(", ")
      };
    });
  }
  // Requests go through the app (proper User-Agent, no browser CORS limits). Plain fetch is only a fallback for desktop testing.
  const net = url => window.androidHttp ? window.androidHttp(url) :
    fetch(url).then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
  let seq = 0;
  async function search(v, deep) {
    const my = ++seq; note("Searching…");
    const vLow = v.toLowerCase();
    const photon = () => net("https://photon.komoot.io/api/?q=" + encodeURIComponent(v) + "&limit=10&lang=en&bbox=" + INDIA + near()).then(fromPhoton);
    const nomi = () => net("https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=in&limit=8&q=" + encodeURIComponent(v) + viewbox()).then(fromNominatim);
    const run = async f => { try { return { ok: true, v: await f() }; } catch (e) { return { ok: false, e }; } };
    // Enter asks both services in parallel; typing asks Photon first and augments with Nominatim when India matches are sparse
    let rs = deep ? await Promise.all([run(nomi), run(photon)]) : [await run(photon)];
    const phInCount = rs[0].ok ? rs[0].v.filter(x => !x.cc || x.cc === "IN").length : 0;
    if (!deep && (!rs[0].ok || phInCount < 3)) rs.push(await run(nomi));
    if (my !== seq) return;
    const all = rs.flatMap(r => r.ok ? r.v : []), err = rs.filter(r => !r.ok).map(r => r.e && r.e.message).filter(Boolean)[0];
    const seen = new Set();
    found = all.filter(x => {
      if (isNaN(x.lat) || isNaN(x.lon)) return false;
      const k = Math.round(x.lat * 2000) + "," + Math.round(x.lon * 2000); // ~55 m dedup
      if (seen.has(k)) return false; seen.add(k); return true;
    });
    const inMatches = found.filter(x => !x.cc || x.cc === "IN");
    if (inMatches.length) found = inMatches;
    if (M.pos) {
      found.forEach(x => { x.dm = hav(M.pos, [x.lat, x.lon]); });
      found.sort((a, b) => {
        const pa = a.name.toLowerCase().startsWith(vLow) ? 0 : 1, pb = b.name.toLowerCase().startsWith(vLow) ? 0 : 1;
        return (pa - pb) || (a.dm - b.dm);
      });
    }
    found = found.slice(0, 10);
    if (found.length) { showResults(); return; }
    if (err && rs.every(r => !r.ok)) note("Search failed: " + esc(err) + ". Check your internet and try again.");
    else note("No places found in India. Try a landmark, area, pin code or city.");
  }
  function showResults() {
    if (!found.length && active === "to") { res.hidden = true; return; }
    const mine = active === "from" ? '<button data-i="-1"><b>My location</b><small>Use GPS as the start</small></button>' : "";
    res.innerHTML = mine + found.map((f, i) => {
      const dm = f.dm != null ? f.dm : (M.pos ? hav(M.pos, [f.lat, f.lon]) : null);
      const dist = dm != null ? `<span style="float:right;color:var(--mut);font-size:12px;font-weight:400;margin-left:8px">${fmtD(dm)}</span>` : "";
      return `<button data-i="${i}"><b>${dist}${esc(f.name)}</b><small>${esc(f.sub)}</small></button>`;
    }).join("");
    res.hidden = false;
    res.querySelectorAll("button").forEach(b => b.onclick = () => choose(+b.dataset.i));
  }
  async function pickPoint(lat, lon) {
    const label = lat.toFixed(5) + ", " + lon.toFixed(5);
    const dest = { name: "Dropped pin", lat, lon, sub: label };
    useDest(dest);
    try {
      const r = await net(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}`);
      if (M.dest !== dest) return;
      const nm = r.name || String(r.display_name || "").split(", ")[0];
      if (nm) { dest.name = nm; q.value = nm; remember(dest); renderDest(); }
    } catch (e) {}
  }
  const recents = () => LS.get("recents", []);
  function remember(d) {
    const r = recents().filter(x => Math.abs(x.lat - d.lat) + Math.abs(x.lon - d.lon) > 0.0005);
    r.unshift({ name: d.name, lat: d.lat, lon: d.lon, sub: d.sub || "" }); LS.set("recents", r.slice(0, 8));
  }
  function choose(i) {
    res.hidden = true; document.activeElement && document.activeElement.blur();
    if (active === "from") {
      M.from = i < 0 ? null : found[i]; qf.value = M.from ? M.from.name : "";
    } else {
      M.dest = found[i]; q.value = M.dest.name; xb.hidden = false; remember(M.dest);
    }
    M.nav = null; M.navInfo = null; M.follow = false; M.view = null; renderDest();
    if (M.dest) routeTo(); else sched();
  }
  function useDest(d) {
    stopNav(false); M.dest = d; q.value = d.name; xb.hidden = false; res.hidden = true; M.nav = null; M.navInfo = null; M.steps = null;
    M.follow = false; M.view = null; routing = false; renderDest(); routeTo();
  }

  /* ----- Home shortcut ----- */
  const homeBtn = el("c-home"), editBtn = el("c-edit"), homeBox = el("m-home");
  function homeUI() { el("c-home-t").textContent = home ? "Home" : "Set home"; editBtn.hidden = !home; }
  function saveHome(lat, lon) {
    home = { name: "Home", lat, lon }; LS.set("home", home); pickHome = false; el("mapcard").classList.remove("picking");
    homeBox.hidden = true; homeUI(); renderDest(); sched(); setMsg("Home saved");
  }
  function openHome() {
    pickHome = false; el("mapcard").classList.remove("picking");
    el("h-t").textContent = home ? "Change your home" : "Set your home"; el("h-opts").hidden = false; el("h-rm").hidden = !home; homeBox.hidden = false;
  }
  homeBtn.onclick = () => {
    if (!home) { openHome(); return; }
    M.from = null; qf.value = ""; useDest({ name: "Home", lat: home.lat, lon: home.lon });
  };
  editBtn.onclick = openHome;
  el("h-here").onclick = () => { if (M.pos) saveHome(M.pos[0], M.pos[1]); else { el("h-t").textContent = "Waiting for GPS… try again in a moment"; oneShot(); } };
  el("h-pick").onclick = () => { pickHome = true; el("mapcard").classList.add("picking"); el("h-t").textContent = "Tap the map where your home is. Zoom in first for accuracy."; el("h-opts").hidden = true; };
  el("h-rm").onclick = () => { home = null; LS.set("home", null); homeBox.hidden = true; homeUI(); renderDest(); sched(); };
  el("h-x").onclick = () => { pickHome = false; el("mapcard").classList.remove("picking"); homeBox.hidden = true; };
  homeUI();
  function bind(inp, which) {
    inp.addEventListener("focus", () => { active = which; if (!inp.value.trim()) { found = recents(); showResults(); } });
    inp.addEventListener("input", () => {
      active = which; if (which === "to") xb.hidden = !inp.value;
      clearTimeout(timer); const v = inp.value.trim();
      if (v.length < 3) { if (!v) { found = recents(); showResults(); } else res.hidden = true; return; }
      timer = setTimeout(() => search(v, false), 300);
    });
  }
  bind(q, "to"); bind(qf, "from");
  el("m-form").addEventListener("submit", e => {
    e.preventDefault(); clearTimeout(timer);
    const inp = active === "from" ? qf : q, v = inp.value.trim();
    if (v.length >= 2) search(v, true); inp.blur();
  });
  xb.onclick = () => { q.value = ""; xb.hidden = true; res.hidden = true; clearDest(); };
  el("m-swap").onclick = () => {
    const here = M.pos ? { name: "My location", lat: M.pos[0], lon: M.pos[1] } : null;
    const a = M.from || here, b = M.dest; if (!b && !M.from) return;
    M.dest = a; M.from = b && b.name === "My location" ? null : b;
    q.value = M.dest ? M.dest.name : ""; qf.value = M.from ? M.from.name : ""; xb.hidden = !q.value;
    M.nav = null; M.navInfo = null; renderDest(); if (M.dest) routeTo(); else sched();
  };
  function clearDest() { stopNav(true); M.dest = null; M.nav = null; M.navInfo = null; M.steps = null; M.needRoute = false; renderDest(); sched(); }
  const startPt = () => M.from ? [M.from.lat, M.from.lon] : M.pos;

  /* ----- route + turn-by-turn instructions ----- */
  const lc = t => t.charAt(0).toLowerCase() + t.slice(1);
  const compass = b => ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"][Math.round(b / 45) % 8];
  const ordinal = n => ({ 1: "1st", 2: "2nd", 3: "3rd" }[n] || n + "th");
  // One entry per real manoeuvre. "Continue" and name-change steps are dropped, so the banner and the voice only talk about turns.
  function describe(st) {
    const m = st.maneuver || {}, t = m.type || "", mod = m.modifier || "", road = st.name || "";
    const onto = road ? " onto " + road : "", on = road ? " on " + road : "";
    const side = mod.includes("left") ? "left" : mod.includes("right") ? "right" : "";
    const slight = mod.startsWith("slight"), sharp = mod.startsWith("sharp");
    const icon = side ? (slight ? "bear" + side[0] : side) : "straight";
    if (t === "arrive") return { text: "Arrive at your destination" + (side ? " on your " + side : ""), icon: "arrive" };
    if (t === "depart") return { text: "Head " + (m.bearing_after != null ? compass(m.bearing_after) : "out") + on, icon: "straight" };
    if (t === "roundabout" || t === "rotary" || t === "roundabout turn") return { text: "At the roundabout take the " + (m.exit ? ordinal(m.exit) + " exit" : "exit") + onto, icon: "roundabout" };
    if (t === "exit roundabout" || t === "exit rotary") return null;
    if (mod === "uturn") return { text: "Make a U-turn" + onto, icon: "uturn" };
    if (t === "fork") return { text: "Keep " + (side || "straight") + " at the fork" + onto, icon };
    if (t === "merge") return { text: "Merge" + (side ? " " + side : "") + onto, icon };
    if (t === "on ramp" || t === "off ramp") return { text: "Take the ramp" + (side ? " on the " + side : "") + onto, icon };
    if (!side) return null;
    return { text: (slight ? "Bear " + side : sharp ? "Turn sharp " + side : "Turn " + side) + onto, icon };
  }
  function prepRoute(r) {
    M.nav = r.geometry.coordinates.map(c => [c[1], c[0]]); M.navInfo = { km: r.distance / 1000, min: r.duration / 60 };
    navCum = [0]; for (let k = 1; k < M.nav.length; k++) navCum.push(navCum[k - 1] + hav(M.nav[k - 1], M.nav[k]));
    navTotal = navCum[navCum.length - 1] || 1;
    const raw = (r.legs && r.legs[0] && r.legs[0].steps) || [];
    M.steps = raw.map(st => { const o = describe(st); return o && Object.assign({ loc: [st.maneuver.location[1], st.maneuver.location[0]] }, o); }).filter(Boolean);
    M.steps.forEach(st => { st.at = project(st.loc).along; });
    if (M.steps.length < 2) M.steps = [{ text: "Follow the route", icon: "straight", loc: M.nav[0], at: 0 }, { text: "Arrive at your destination", icon: "arrive", loc: M.nav[M.nav.length - 1], at: navTotal }];
    stepIdx = Math.min(1, M.steps.length - 1); said = 0; lastStep = -1; M.navPos = null; M.snap = null;
  }
  // a fresh GPS fix when the last one is old (the watch is off between rides); falls back to the old fix after 4 s
  const freshPos = () => new Promise(done => {
    if (!geo() || Date.now() - T.fixT < 15000) return done();
    const t = setTimeout(done, 4000);
    geo().getCurrentPosition(p => { clearTimeout(t); onPos(p); done(); }, () => { clearTimeout(t); done(); }, { enableHighAccuracy: true, timeout: 4000, maximumAge: 0 });
  });
  async function routeTo() {
    const d = M.dest; if (!d || routing) return;
    routing = true; if (!M.from) await freshPos();
    if (M.dest !== d) { routing = false; return; }
    const st = startPt();
    if (!st) { routing = false; M.needRoute = true; center(d.lat, d.lon); M.z = 13; oneShot(); renderDest(); return; }
    M.needRoute = false; renderDest();
    try {
      const coords = `${st[1]},${st[0]};${d.lon},${d.lat}`;
      const urls = [
        `https://router.project-osrm.org/route/v1/driving/${coords}?alternatives=false&overview=full&geometries=geojson&steps=true`,
        `https://routing.openstreetmap.de/routed-car/route/v1/driving/${coords}?alternatives=false&overview=full&geometries=geojson&steps=true`
      ];
      let route = null;
      for (const u of urls) {
        try {
          const j = await net(u);
          if (M.dest !== d) { routing = false; return; } // you picked another place or cleared it while this was loading
          if (j && j.code === "Ok" && j.routes && j.routes.length) { route = j.routes[0]; break; }
        } catch (e) {}
      }
      if (!route) throw new Error("no route");
      prepRoute(route);
    } catch (e) { M.nav = null; M.steps = null; M.navInfo = { err: true }; }
    routing = false; if (M.dest !== d) return; renderDest(); sched();
    if (M.nav && !navOn) fit(M.nav);
    if (pendingStart && M.nav) { pendingStart = false; startNav(); }
    if (pendingStart && !M.nav) pendingStart = false;
  }

  /* ----- voice (the phone's own text-to-speech through the app) ----- */
  const AB = window.AndroidBle;
  const nativeSay = !!(AB && AB.speak), canSay = nativeSay || "speechSynthesis" in window;
  let voice = LS.get("navVoice", true);
  function say(t) {
    if (!voice || !canSay) return;
    try {
      if (nativeSay) AB.speak(t);
      else { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(t); u.lang = "en-IN"; speechSynthesis.speak(u); }
    } catch (e) {}
  }
  function stopSay() { try { if (nativeSay && AB.stopSpeak) AB.stopSpeak(); else if (canSay) speechSynthesis.cancel(); } catch (e) {} }

  /* ----- navigation mode ----- */
  const ICONS = {
    straight: "M12 20V5M6 11l6-6 6 6", right: "M5 20v-6a4 4 0 0 1 4-4h10M14 5l5 5-5 5", left: "M19 20v-6a4 4 0 0 0-4-4H5M10 5L5 10l5 5",
    bearl: "M12 20v-8L6 6M11 6H6v5", bearr: "M12 20v-8l6-6M13 6h5v5",
    uturn: "M7 20V9a4 4 0 0 1 8 0v5M11 10l4 4 4-4", roundabout: "M12 20v-4M12 16a4 4 0 1 1 4-4M16 12l-2-3M16 12l3-1",
    arrive: "M12 21s-6-5.5-6-10a6 6 0 0 1 12 0c0 4.5-6 10-6 10zM12 11.5m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0"
  };
  const dist = m => m < 1000 ? Math.max(10, Math.round(m / 10) * 10) + " m" : (m / 1000).toFixed(1) + " km";
  const distWords = m => {
    if (m < 150) return Math.max(20, Math.round(m / 10) * 10) + " metres";
    if (m < 1000) return Math.round(m / 50) * 50 + " metres";
    const km = (m / 1000).toFixed(1).replace(".0", ""); return km === "1" ? "1 kilometre" : km + " kilometres";
  };
  function banner(st, d, nx) {
    el("n-d").textContent = d < 20 ? "Now" : dist(d); el("n-t").textContent = st.text;
    el("n-n").textContent = nx ? "Then " + lc(nx.text) : "";
    el("n-ic").innerHTML = '<svg viewBox="0 0 24 24"><path d="' + (ICONS[st.icon] || ICONS.straight) + '"/></svg>';
  }
  // nearest point on the route: how far away from it, how far along it (metres), which segment, and the road's direction there
  function project(ll) {
    const k = Math.cos(ll[0] * Math.PI / 180), P = M.nav; let best = { off: 1e9, along: 0, idx: 0, pt: P[0], hd: 0 };
    for (let a = 0; a < P.length - 1; a++) {
      const ax = (P[a][1] - ll[1]) * k * 111320, ay = (P[a][0] - ll[0]) * 111320, bx = (P[a + 1][1] - ll[1]) * k * 111320, by = (P[a + 1][0] - ll[0]) * 111320;
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1, t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
      const off = Math.hypot(ax + t * dx, ay + t * dy);
      if (off < best.off) best = { off, along: navCum[a] + t * Math.sqrt(len2), idx: a, hd: bearing(P[a], P[a + 1]),
        pt: [P[a][0] + (P[a + 1][0] - P[a][0]) * t, P[a][1] + (P[a + 1][1] - P[a][1]) * t] };
    }
    return best;
  }
  function afterLayout() { // the map card changes size when navigation starts or ends
    requestAnimationFrame(() => { CAM.padH = el("mlmap").clientHeight || CAM.padH; if (GL && glReady) GL.resize(); if (!GL) csched(); });
    setTimeout(() => { CAM.padH = el("mlmap").clientHeight || CAM.padH; if (GL && glReady) GL.resize(); sched(); }, 350);
  }
  function startNav() {
    if (!M.dest) return;
    if (M.from) { M.from = null; qf.value = ""; M.nav = null; M.navInfo = null; pendingStart = true; renderDest(); routeTo(); return; }
    if (!M.nav || !M.steps || !M.steps.length) { pendingStart = true; M.nav = null; M.navInfo = null; renderDest(); routeTo(); return; }
    navOn = true; offCnt = 0; M.follow = true; M.view = null; stepIdx = Math.min(1, M.steps.length - 1); said = 0; lastStep = -1;
    CAM.zoff = 0; chaseReset();
    if (document.activeElement) document.activeElement.blur();
    document.body.classList.add("navfull");
    el("mapcard").classList.add("nav"); el("m-nav").hidden = false; el("n-bar").hidden = false; res.hidden = true;
    try { if (AB && AB.setBackIntercept) AB.setBackIntercept(true); } catch (e) {}
    navRide = false; if (!R.on) { window.rideStart(false); navRide = true; }
    watchStart();
    afterLayout();
    let first = "Starting navigation. " + M.steps[stepIdx].text + ".";
    if (M.pos) {
      const p0 = project(M.pos); if (p0.off < 60) M.hd = p0.hd;
      const d0 = Math.max(0, M.steps[stepIdx].at - p0.along);
      if (d0 > 40 && M.steps[stepIdx].icon !== "arrive") first = "Starting navigation. In " + distWords(d0) + ", " + lc(M.steps[stepIdx].text) + ".";
      let k0 = 0; while (k0 < 3 && d0 <= TH[k0]) k0++; said = k0; lastStep = stepIdx; // this line already covers the nearer announcements
    }
    live();
    say(first);
    renderDest(); if (M.pos) navTick(M.pos);
  }
  function stopNav(endRide) {
    const was = navOn; navOn = false; offCnt = 0; pendingStart = false; M.live = null; M.navPos = null; M.snap = null; clearTimeout(resumeT);
    document.body.classList.remove("navfull");
    el("mapcard").classList.remove("nav"); el("m-nav").hidden = true; el("n-bar").hidden = true;
    try { if (AB && AB.setBackIntercept) AB.setBackIntercept(false); } catch (e) {}
    stopSay();
    if (endRide && navRide && R.on) window.rideStop();
    navRide = false; chaseReset();
    if (!R.on && !visible()) watchStop();
    if (was) { afterLayout(); if (GL && glReady && !chaseOn()) GL.easeTo({ pitch: 0, bearing: 0, duration: 600 }); }
    renderDest();
  }
  function arrive() { stopNav(true); say("You have arrived."); setMsg("You have arrived"); }
  const TH = [500, 150, 40]; // metres before a turn at which it is announced
  function announce(st, d, k, soon) {
    if (st.icon === "arrive" && k >= 3) return; // arrive() says that one
    let t = k >= 3 ? st.text : st.icon === "arrive" ? "Your destination is " + distWords(d) + " ahead" : "In " + distWords(d) + ", " + lc(st.text);
    if (soon && k >= 2) t += ", then " + lc(soon.text); // heads-up when the next turn follows closely
    say(t + ".");
  }
  let lastRetry = 0;
  function navTick(ll) {
    if (!navOn || !M.dest) return;
    if (!M.nav || M.nav.length < 2 || !M.steps) { // route lost (a reroute failed): try again
      if (!routing && Date.now() - lastRetry > 8000) { lastRetry = Date.now(); routeTo(); }
      return;
    }
    const pr = project(ll), left = Math.max(0, navTotal - pr.along);
    M.navPos = { idx: pr.idx, pt: pr.pt };
    M.snap = pr.off < 30 ? { ll: pr.pt, hd: pr.hd } : null; // sit on the road, face along it
    M.live = { left: left / 1000, min: M.navInfo.min * left / navTotal };
    if (pr.off > 70) {
      if (++offCnt >= 3 && !routing) { offCnt = 0; say("Rerouting."); setMsg("Rerouting…"); M.nav = null; routeTo(); return; }
    } else offCnt = 0;
    while (stepIdx < M.steps.length - 1 && pr.along > M.steps[stepIdx].at + 12) stepIdx++; // the turn is behind you
    if (stepIdx !== lastStep) { lastStep = stepIdx; said = 0; }
    const st = M.steps[stepIdx], d = Math.max(0, st.at - pr.along), nx = M.steps[stepIdx + 1];
    const soon = nx && nx.at - st.at < 400 ? nx : null;
    banner(st, d, soon);
    let k = said; while (k < 3 && d <= TH[k]) k++;
    if (k > said) { said = k; announce(st, d, k, soon); }
    renderDest();
    if (left < 50) arrive();
  }
  el("n-v").onclick = () => {
    voice = !voice; LS.set("navVoice", voice); el("n-v").classList.toggle("off", !voice);
    if (voice) say("Voice guidance on."); else stopSay();
  };
  el("n-v").classList.toggle("off", !voice); if (!canSay) el("n-v").hidden = true;
  el("nb-end").onclick = () => stopNav(true);
  window.onBackKey = () => { // called by the app when Back is pressed during navigation
    if (!navOn) return false;
    if (confirm("End navigation?")) stopNav(true);
    return true;
  };

  function renderDest() {
    const box = el("m-dest"); box.hidden = !M.dest; if (!M.dest) return;
    const i = M.navInfo, L = M.live;
    const arr = L ? new Date(Date.now() + L.min * 6e4).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    const meta = navOn && L ? `${L.left.toFixed(1)} km left · ${fmtT(L.min)} · arrive ${arr}` :
      i && i.err ? "Could not plan a route. Check your internet." : i ? `${i.km.toFixed(1)} km · about ${fmtT(i.min)} by road` :
      M.needRoute ? "Waiting for GPS to plan the route…" : "Planning route…";
    if (navOn) { el("nb-a").textContent = L ? fmtT(L.min) : "--"; el("nb-s").textContent = L ? `${L.left.toFixed(1)} km · arrive ${arr}` : "Getting your position…"; }
    const btns = navOn ? '<button class="mini end" id="d-end">End ride</button>' :
      '<button class="go" id="d-go">Start ride</button><button class="mini" id="d-re">Update</button><button class="mini" id="d-x">Clear</button>';
    const isHome = home && Math.abs(home.lat - M.dest.lat) + Math.abs(home.lon - M.dest.lon) < 0.0004;
    box.innerHTML = `<div class="dd"><b>${esc((M.from ? M.from.name : "My location") + " → " + M.dest.name)}</b><span class="meta">${esc(meta)}</span></div><div class="dbtn">${btns}</div>${navOn || isHome ? "" : '<div class="dbtn"><button class="mini" id="d-home">Save as Home</button></div>'}`;
    const b = id => el(id);
    if (navOn) b("d-end").onclick = () => stopNav(true);
    else {
      if (el("d-home")) el("d-home").onclick = () => saveHome(M.dest.lat, M.dest.lon);
      b("d-go").onclick = startNav;
      b("d-re").onclick = () => { M.nav = null; M.navInfo = null; routing = false; renderDest(); routeTo(); };
      b("d-x").onclick = () => { q.value = ""; qf.value = ""; M.from = null; xb.hidden = true; clearDest(); };
    }
  }

  /* ---------- text ---------- */
  function setMsg(t) {
    const m = el("m-msg"); m.textContent = t || (R.on ? "Recording your route" : M.pos ? "GPS ready" : "Waiting for GPS…");
    m.classList.toggle("on", !!R.on);
  }
  const card = (k, v, u) => `<div><div class="k">${k}</div><div class="v">${v == null ? '<span class="na">N/A</span>' : v + " <small>" + u + "</small>"}</div></div>`;
  function stats() {
    const sec = R.on ? (Date.now() - R.t0) / 1000 : 0, avg = R.on && sec > 15 ? T.km / (sec / 3600) : 0;
    el("m-spd").textContent = T.sp >= 1 ? Math.round(T.sp) : 0;
    el("m-grid").innerHTML = card("Distance", R.on ? T.km.toFixed(2) : null, "km") + card("Average", avg ? avg.toFixed(1) : null, "km/h") +
      card("Top speed", R.on && T.vmax ? Math.round(T.vmax) : null, "km/h");
    el("m-loc").classList.toggle("attn", (navOn || R.on) && !M.follow && !M.view);
  }

  /* ---------- GPS ---------- */
  function onPos(p) {
    const c = p.coords, ll = [c.latitude, c.longitude], acc = Math.round(c.accuracy || 0);
    if (acc > 180) {
      T.acc = acc;
      setMsg("GPS weak (±" + acc + " m) — turn on Precise location");
      return;
    }
    T.acc = acc;
    const now = Date.now();
    const prevFix = T.hist.length ? T.hist[T.hist.length - 1] : null;
    M.pos = ll; LS.set("lastPos", ll); T.fixT = now;
    let v = c.speed != null && !isNaN(c.speed) ? c.speed * 3.6 : null;
    if (v == null && prevFix && acc <= 60) {
      const dh = hav(prevFix.ll, ll), dt = (now - prevFix.t) / 1000;
      if (dt >= 0.5 && dh >= Math.max(4, acc * 0.35) && dh / dt < 50) v = dh / dt * 3.6;
    }
    T.hist.push({ t: now, ll }); while (T.hist.length && now - T.hist[0].t > 45000) T.hist.shift();
    if (v != null && v >= 3 && v < 140) T.lastMoveT = now;
    else if (prevFix && acc <= 60 && hav(prevFix.ll, ll) >= Math.max(8, acc * 0.5)) T.lastMoveT = now;
    // Strict filtering only for recorded ride distance/route so stationary drift and coarse fixes don't corrupt rides
    if (R.on && acc <= 35) {
      const lp = T.pts[T.pts.length - 1];
      if (!lp) { T.pts.push(ll); T.lastT = p.timestamp; }
      else {
        const d = hav(lp, ll), dt = Math.max(1, (p.timestamp - T.lastT) / 1000);
        const minD = (v != null && v >= 2) ? 5 : Math.max(6, Math.min(15, acc * 0.5));
        if (d >= minD && d / dt < 50) { T.pts.push(ll); T.km += d / 1000; if (v == null) v = d / dt * 3.6; T.lastT = p.timestamp; }
      }
      if (v != null && v < 140 && v > T.vmax) T.vmax = v;
    }
    T.sp = v != null && v >= 1 ? v : 0;
    if (M.needRoute && M.dest) routeTo();
    if (navOn && acc <= 80) navTick(ll); else if (!navOn) M.snap = null;
    // heading: the GPS heading while moving, else the direction between fixes; on the planned road, the road's direction
    const pf = T.hist.length > 1 ? T.hist[T.hist.length - 2].ll : null;
    let hd = c.heading != null && !isNaN(c.heading) && (c.speed || 0) > 1.5 ? c.heading : (pf && hav(pf, ll) >= 8 ? bearing(pf, ll) : null);
    if (M.snap && T.sp >= 3) hd = M.snap.hd;
    if (hd != null) M.hd = norm360(M.hd + dAng(M.hd, hd) * 0.5);
    if (GL) { sched(); if (chaseOn()) camFix(M.snap ? M.snap.ll : ll, T.sp); }
    else if (M.follow && !M.view) center(ll[0], ll[1]); else csched();
    const weakNote = acc > 100 ? " · turn on Precise location" : "";
    setMsg(R.on ? "Recording your route · GPS ±" + acc + " m" + weakNote : acc > 100 ? "GPS ±" + acc + " m" + weakNote : null);
  }
  function onErr(e) { setMsg(e.code === 1 ? "Location is off for this app. Allow it in Settings." : "Searching for GPS…"); }
  const geo = () => navigator.geolocation;
  const GO = { enableHighAccuracy: true, maximumAge: 1000, timeout: 25000 };
  function oneShot() { if (geo()) geo().getCurrentPosition(onPos, onErr, { enableHighAccuracy: true, timeout: 15000, maximumAge: 15000 }); }
  function watchStart() { if (geo() && T.watch == null) T.watch = geo().watchPosition(onPos, onErr, GO); }
  function watchStop() { if (T.watch != null) { geo().clearWatch(T.watch); T.watch = null; } }

  // True while the bike is running/coasting (speed, path distance, or recent movement in the last 60 s).
  // Used so letting off the throttle or regen braking downhill never stops the ride or the map.
  window.gpsMoving = function () {
    if (navOn) return true;
    const now = Date.now();
    if (!T.fixT || now - T.fixT > 60000) return false;
    if (T.sp >= 3) return true;
    if (T.lastMoveT && now - T.lastMoveT < 60000) return true;
    const h = T.hist;
    if (h.length > 1) {
      let path = 0;
      for (let i = 1; i < h.length; i++) { const d = hav(h[i - 1].ll, h[i].ll); if (d >= 3) path += d; }
      if (path >= 15 || hav(h[0].ll, h[h.length - 1].ll) >= 15) return true;
    }
    return false;
  };

  /* ---------- hook the existing ride start / stop ---------- */
  const startOrig = window.rideStart, stopOrig = window.rideStop;
  window.rideStart = function (auto, t0) {
    const was = R.on; startOrig(auto, t0);
    if (!was && R.on) {
      Object.assign(T, { pts: [], km: 0, vmax: 0, lastT: 0 }); M.view = null;
      if (!M.dest) { M.follow = true; if (M.pos) { M.z = 17; center(M.pos[0], M.pos[1]); } }
      watchStart();
      setMsg();
    }
  };
  window.rideStop = function (end) {
    const was = R.on, n = S.rides.length; stopOrig(end);
    if (!was) return;
    const keepMoving = navOn || (T.sp >= 3 && Date.now() - T.fixT < 15000);
    // Keep GPS alive while turn-by-turn navigation, moving, or the Ride tab is still open
    if (!keepMoving && !visible()) watchStop();
    if (S.rides.length > n) {
      const r = S.rides[S.rides.length - 1];
      r.km = Math.round(T.km * 100) / 100; r.vmax = Math.round(T.vmax); r.route = thin(T.pts);
      S.rides.forEach((x, i) => { if (i < S.rides.length - 60) delete x.route; }); // keep routes for the latest 60 rides
      LS.set("rides", S.rides);
    }
    if (!keepMoving) { T.sp = 0; chaseReset(); }
    setMsg(); stats(); renderList(); sched();
    if (GL && glReady && !keepMoving) GL.easeTo({ pitch: 0, bearing: 0, duration: 700 });
  };
  function thin(a, max = 700) {
    const r = q => [+q[0].toFixed(5), +q[1].toFixed(5)];
    if (a.length <= max) return a.map(r);
    const s = a.length / max, o = []; for (let i = 0; i < max; i++) o.push(r(a[Math.floor(i * s)])); o.push(r(a[a.length - 1])); return o;
  }

  /* ---------- saved rides ---------- */
  function renderList() {
    const list = S.rides.map((r, i) => ({ r, i })).filter(x => x.r.route && x.r.route.length > 1).reverse().slice(0, 15);
    el("m-list").innerHTML = list.length ? list.map(({ r, i }) => {
      const d = new Date(r.t), min = Math.max(1, Math.round((r.dur || 0) / 60)), avg = r.km && r.dur ? (r.km / (r.dur / 3600)).toFixed(0) : "–";
      return `<button class="ride" data-i="${i}"><span><b>${(r.km || 0).toFixed(1)} km</b><small>${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} · ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small></span>` +
        `<span class="rr">${min} min · ${avg} km/h avg${r.mode ? " · " + esc(r.mode) : ""}</span></button>`;
    }).join("") : '<div class="note">Your rides with a route appear here. Tap one to see it on the map.</div>';
    el("m-list").querySelectorAll(".ride").forEach(b => b.onclick = () => {
      const r = S.rides[+b.dataset.i]; M.view = r.route; M.follow = false; fit(r.route); sched();
      setMsg("Saved ride. Tap the target button to go back to live."); el("mapcard").scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  /* ---------- lifecycle ---------- */
  let shown = false, tk = 0;
  setInterval(() => {
    const vis = visible() && !document.hidden;
    if (vis && !shown) {
      shown = true;
      if (!glTried) setTimeout(() => { if (visible() && !glTried) initGL(); }, 250);
      if (GL && glReady) { CAM.padH = el("mlmap").clientHeight || CAM.padH; GL.resize(); glSync(); }
      else draw();
      setMsg(); renderList(); renderDest();
      watchStart();
    }
    if (!vis && shown) {
      shown = false;
      if (!R.on && !navOn) watchStop();
    }
    if (vis && ++tk % 4 === 0) stats();
  }, 300);
  addEventListener("resize", () => { CAM.padH = el("mlmap").clientHeight || CAM.padH; if (GL && glReady) GL.resize(); sched(); });
  setMsg(); stats(); renderList();
})();
