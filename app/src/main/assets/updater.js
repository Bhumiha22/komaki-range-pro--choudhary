/* Smart in-app update: checks the app's GitHub release, downloads the new APK and opens the installer.
   Same signing key => Android installs it over this app and every saved ride, setting and Home stays. */
(function () {
  "use strict";
  const B = window.AndroidBle; if (!B || !B.checkUpdate) return;
  if (B.canUpdate && !B.canUpdate()) { const bb = document.getElementById("bUpdate"); if (bb) bb.style.display = "none"; return; } // Play Store build updates through Play
  const $ = s => document.querySelector(s);
  let info = null, busy = false, manual = false;

  const bar = document.createElement("div");
  bar.id = "updBar"; bar.hidden = true;
  bar.innerHTML = '<div class="ut"><b id="updT">Update ready</b><span id="updS"></span><i id="updP"><u></u></i></div><button type="button" id="updGo">Update</button><button type="button" id="updX" aria-label="Later">&times;</button>';
  document.body.appendChild(bar);
  const T = $("#updT"), S = $("#updS"), P = $("#updP u"), GO = $("#updGo");
  const note = t => { const e = $("#updMsg"); if (e) e.textContent = t; };

  function show(t, s, go) { T.textContent = t; S.textContent = s || ""; GO.hidden = !go; bar.hidden = false; $("#updP").style.display = "none"; }

  window.__upd = txt => {
    let r; try { r = JSON.parse(txt); } catch (e) { return; }
    if (!r.ok) { if (manual) note("Could not check: " + r.err); manual = false; return; }
    info = r;
    if (r.newer) {
      const mb = r.size ? " · " + (r.size / 1048576).toFixed(1) + " MB" : "";
      show("New version available", (r.notes || "Build " + r.build) + mb + " · your data is kept", true);
      note("Update available: build " + r.build);
    } else if (manual) note("You are on the latest version (build " + r.current + ").");
    manual = false;
    LS.set("updChecked", Date.now());
  };
  window.__updProg = p => { $("#updP").style.display = "block"; P.style.width = p + "%"; S.textContent = "Downloading " + p + "%"; };
  window.__updReady = ok => {
    busy = false;
    if (ok) { T.textContent = "Installer opened"; S.textContent = "Tap Install. Your data stays."; GO.hidden = false; GO.textContent = "Install again"; }
    else { T.textContent = "Allow installs"; S.textContent = "Turn on 'Allow from this source', come back and tap Update."; GO.hidden = false; GO.textContent = "Update"; }
  };
  window.__updErr = m => { busy = false; show("Update failed", m, true); };

  GO.onclick = () => {
    if (busy || !info) return;
    if (GO.textContent === "Install again" || GO.textContent === "Update" && T.textContent === "Allow installs") { try { B.installUpdate(); } catch (e) {} return; }
    busy = true; GO.hidden = true; T.textContent = "Downloading update"; S.textContent = "Starting…"; $("#updP").style.display = "block"; P.style.width = "0%";
    try { B.downloadUpdate(info.url); } catch (e) { window.__updErr(String(e)); }
  };
  $("#updX").onclick = () => { bar.hidden = true; };

  function check(isManual) { manual = !!isManual; if (isManual) note("Checking…"); try { B.checkUpdate(); } catch (e) {} }
  const btn = $("#bUpdate"); if (btn) btn.onclick = () => check(true);

  // On launch (after the page settles) and every 6 hours while the app stays open
  setTimeout(() => check(false), 4000);
  setInterval(() => check(false), 6 * 3600 * 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - (LS.get("updChecked", 0)) > 3600 * 1000) check(false); });
})();
