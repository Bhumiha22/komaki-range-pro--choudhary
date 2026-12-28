/* Smart in-app update: checks the app's GitHub release, downloads the new APK and opens Android's installer.
   Same signing key => Android installs it over this app and every saved ride, setting and Home stays. */
(function () {
  "use strict";
  const B = window.AndroidBle;
  if (!B || !B.checkUpdate) return;
  if (B.canUpdate && !B.canUpdate()) {
    const bb = document.getElementById("bUpdate");
    if (bb) bb.style.display = "none";
    return; // Play Store build updates through Play
  }

  const $ = s => document.querySelector(s);
  const CHECK_EVERY_MS = 30 * 60 * 1000;
  const RESUME_AFTER_MS = 15 * 60 * 1000;

  // explicit states: "idle" | "available" | "downloading" | "perm" | "ready"
  let info = null, state = "idle", checking = false, manual = false, lastOk = false;

  const bar = document.createElement("div");
  bar.id = "updBar";
  bar.hidden = true;
  bar.innerHTML = '<div class="ut"><b id="updT">Update ready</b><span id="updS"></span><i id="updP"><u></u></i></div><button type="button" id="updGo">Update</button><button type="button" id="updX" aria-label="Later">&times;</button>';
  document.body.appendChild(bar);

  const T = $("#updT"), S = $("#updS"), P = $("#updP u"), GO = $("#updGo"), PR = $("#updP");
  const note = t => { const e = $("#updMsg"); if (e) e.textContent = t; };

  function show(title, sub, goLabel) {
    T.textContent = title;
    S.textContent = sub || "";
    GO.hidden = !goLabel;
    if (goLabel) GO.textContent = goLabel;
    PR.style.display = "none";
    bar.hidden = false;
  }

  window.__upd = txt => {
    checking = false;
    let r;
    try { r = JSON.parse(txt); } catch (e) { manual = false; return; }
    if (!r.ok) {
      lastOk = false;
      if (manual) note("Could not check: " + r.err);
      manual = false;
      return;
    }
    lastOk = true;
    LS.set("updChecked", Date.now());
    info = r;
    if (r.newer) {
      if (state === "idle" || state === "available") {
        state = "available";
        const mb = r.size ? " · " + (r.size / 1048576).toFixed(1) + " MB" : "";
        show("New version available", (r.notes || "Build " + r.build) + mb + " · your data is kept", "Update");
      }
      note("Update available: build " + r.build);
    } else if (manual) {
      note("You are on the latest version (build " + r.current + ").");
    }
    manual = false;
  };

  window.__updProg = p => {
    state = "downloading";
    PR.style.display = "block";
    P.style.width = p + "%";
    S.textContent = "Downloading " + p + "%";
  };

  window.__updReady = ok => {
    if (ok) {
      state = "ready";
      show("Installer opened", "Tap Install. Your data stays.", "Install again");
    } else {
      state = "perm";
      show("Allow installs", "Turn on 'Allow from this source', come back and tap Update.", "Update");
    }
  };

  window.__updErr = m => {
    state = "available";
    show("Update failed", m, "Retry");
  };

  GO.onclick = () => {
    if (state === "downloading" || !info) return;
    if (state === "ready" || state === "perm") {
      try { B.installUpdate(); } catch (e) { window.__updErr(String(e)); }
      return;
    }
    state = "downloading";
    GO.hidden = true;
    T.textContent = "Downloading update";
    S.textContent = "Starting…";
    PR.style.display = "block";
    P.style.width = "0%";
    try { B.downloadUpdate(info.url); } catch (e) { window.__updErr(String(e)); }
  };

  $("#updX").onclick = () => { bar.hidden = true; };

  function check(isManual) {
    if (checking || state === "downloading") return;
    checking = true;
    manual = !!isManual;
    if (isManual) note("Checking…");
    try { B.checkUpdate(); } catch (e) { checking = false; manual = false; }
  }

  const btn = $("#bUpdate");
  if (btn) btn.onclick = () => check(true);

  // Check on launch, when coming back online, when resuming after a gap (or after an offline failure), and every 30 min.
  setTimeout(() => check(false), 3000);
  setInterval(() => { if (navigator.onLine !== false) check(false); }, CHECK_EVERY_MS);
  window.addEventListener("online", () => check(false));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && (!lastOk || Date.now() - LS.get("updChecked", 0) > RESUME_AFTER_MS)) {
      check(false);
    }
  });
})();
