/* First-run setup, simple mode and self-calibrating range.
   - Asked once: battery capacity. Everything is stored on this phone only.
   - Normal users see a clean app; manual / testing controls (Advanced, manual ride, manual connect, per-mode range boxes)
     are hidden and everything runs in the background. Tap the app version 7 times in Settings to reveal them.
   - Range is calculated from the capacity, then re-learned from the rider's own rides. */
(function () {
  "use strict";
  const WHKM = { Eco: 21.4, Normal: 25.9, Sport: 33.3 }; // typical Wh per km for each mode, from the company's claimed ranges
  const $ = s => document.querySelector(s);
  const raw = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };

  // An install that already has the owner's data keeps everything visible and is never asked again.
  if (raw("onboarded") === null && (raw("dev") !== null || raw("rides") || raw("cap") !== null || raw("home"))) {
    LS.set("onboarded", true); if (raw("dev") === null) LS.set("dev", true);
  }
  const isDev = () => LS.get("dev", false) === true;
  function applyMode() { document.body.classList.toggle("dev", isDev()); }

  // mark the manual / testing controls
  function tag() {
    const mark = e => e && e.classList.add("adv");
    [...document.querySelectorAll("#s-ble details.cat")].forEach(d => { if (/Advanced/.test((d.querySelector("summary") || {}).textContent || "")) mark(d); });
    mark($("#dRide")); mark($("#bConn") && $("#bConn").parentElement); mark($("#s-an"));
    ["#rEco", "#rNormal", "#rSport"].forEach(s => mark($(s) && $(s).closest(".fld")));
    mark($("#bRated") && $("#bRated").nextElementSibling && null);
    const rn = [...document.querySelectorAll("#s-ble .note")].find(n => /company claim/.test(n.textContent)); mark(rn);
  }
  const css = document.createElement("style");
  css.textContent = "body:not(.dev) .adv{display:none!important}" +
    "#welcome{position:fixed;inset:0;z-index:90;display:flex;align-items:flex-end;justify-content:center;background:#0009;padding:16px;padding-bottom:calc(16px + var(--sab,0px))}" +
    "#welcome .box{width:100%;max-width:460px;border-radius:30px;padding:22px 20px 18px;color:var(--tx);background:linear-gradient(160deg,#ffffff1c,#ffffff0a),var(--card);box-shadow:inset 0 1.5px 0 #ffffff40,0 30px 60px -20px #000;animation:wel .5s cubic-bezier(.2,.9,.3,1.1)}" +
    "body.light #welcome .box{background:linear-gradient(160deg,#ffffffee,#ffffffc8)}" +
    "#welcome h2{margin:0 0 6px;font-size:22px;letter-spacing:-.01em}#welcome p{margin:0 0 14px;color:var(--mut);font-size:14px;line-height:1.45}" +
    "#welcome .f{display:flex;gap:10px;margin:8px 0}#welcome label{flex:1;font-size:12px;color:var(--mut)}" +
    "#welcome input{width:100%;box-sizing:border-box;margin-top:4px;padding:13px 14px;font:inherit;font-size:17px;border-radius:16px;border:0;color:var(--tx);background:#ffffff14;box-shadow:inset 0 1px 0 #ffffff22}" +
    "body.light #welcome input{background:#ffffffb0}" +
    "#welcome .big{width:100%;margin-top:12px;padding:15px;border:0;border-radius:18px;font:inherit;font-weight:600;font-size:16px;color:#fff;background:var(--ac)}" +
    "#welcome .sk{display:block;margin:10px auto 0;background:none;border:0;color:var(--mut);font:inherit;font-size:13px}" +
    "#welcome #wcalc{color:var(--mut);font-size:13px;min-height:18px;margin-top:2px}" +
    "@keyframes wel{from{transform:translateY(40px);opacity:0}to{transform:none;opacity:1}}";
  document.head.appendChild(css);

  function derive(cap) { return { Eco: Math.round(cap / WHKM.Eco), Normal: Math.round(cap / WHKM.Normal), Sport: Math.round(cap / WHKM.Sport) }; }
  function setCap(cap, fromUser) {
    S.cap = cap; LS.set("cap", cap);
    if (!LS.get("manualRated", false)) { S.rated = derive(cap); LS.set("rated70m", S.rated); ["Eco", "Normal", "Sport"].forEach(k => { const i = $("#r" + k); if (i) i.value = S.rated[k]; }); }
    const c = $("#cap"); if (c) c.value = cap;
    try { render(true); } catch (e) {}
  }

  function welcome() {
    const w = document.createElement("div"); w.id = "welcome";
    let sug = ""; try { if (J && J.info && J.info.nom && J.info.volt) sug = Math.round(J.info.nom * J.info.volt); } catch (e) {}
    w.innerHTML = '<div class="box"><h2>Welcome</h2><p>One quick question, asked only once. Tell the app your scooter battery and it works out your range by itself, then keeps learning from your rides. Everything stays on this phone.</p>' +
      '<div class="f"><label>Battery capacity (Wh)<input id="wWh" type="number" inputmode="decimal" placeholder="e.g. 1500" value="' + sug + '"></label></div>' +
      '<div style="font-size:12px;color:var(--mut);margin:6px 0">Not sure? Enter what is printed on the battery:</div>' +
      '<div class="f"><label>Volts<input id="wV" type="number" inputmode="decimal" placeholder="60"></label><label>Amp-hours<input id="wA" type="number" inputmode="decimal" placeholder="25"></label></div>' +
      '<div id="wcalc"></div><button class="big" id="wGo">Start</button><button class="sk" id="wSkip">Skip, I will set it later</button></div>';
    document.body.appendChild(w);
    const wh = $("#wWh"), v = $("#wV"), a = $("#wA"), out = $("#wcalc");
    const upd = () => { if (+v.value > 0 && +a.value > 0) wh.value = Math.round(+v.value * +a.value); const c = +wh.value; out.textContent = c > 0 ? "Estimated range about " + Math.round(c / WHKM.Normal) + " km in Normal mode" : ""; };
    [wh, v, a].forEach(i => i.addEventListener("input", upd)); upd();
    const done = cap => { LS.set("onboarded", true); if (cap > 0) setCap(cap, true); w.remove(); };
    $("#wGo").onclick = () => { const c = +wh.value; if (!(c >= 200 && c <= 20000)) { out.textContent = "Please enter a capacity between 200 and 20000 Wh."; return; } done(c); };
    $("#wSkip").onclick = () => done(0);
  }

  // learn from real rides: re-fit the per-mode range to the rider's own Wh per km
  let lastN = -1;
  function calibrate() {
    if (LS.get("manualRated", false)) return;
    const rs = (S.rides || []).filter(r => r && r.km >= 2 && r.wh > 0 && r.wh / r.km > 5 && r.wh / r.km < 80);
    if (rs.length === lastN || rs.length < 3) { lastN = rs.length; return; } lastN = rs.length;
    const whkm = rs.reduce((a, r) => a + r.wh, 0) / rs.reduce((a, r) => a + r.km, 0), n = S.cap / whkm;
    S.rated = { Normal: Math.round(n), Eco: Math.round(n * WHKM.Normal / WHKM.Eco), Sport: Math.round(n * WHKM.Normal / WHKM.Sport) };
    LS.set("rated70m", S.rated); LS.set("autoCal", Date.now());
    try { render(true); } catch (e) {}
  }

  // changing the capacity in Settings re-derives the ranges (unless the owner set them by hand)
  const br = $("#bRated");
  if (br) br.addEventListener("click", () => { if (isDev()) { LS.set("manualRated", true); } else setCap(+$("#cap").value || S.cap); });

  // secret switch: tap the version line 7 times
  const ver = $("#appVer"); let taps = 0, tt;
  if (ver) ver.addEventListener("click", () => {
    taps++; clearTimeout(tt); tt = setTimeout(() => taps = 0, 2000);
    if (taps >= 7) { taps = 0; const on = !isDev(); LS.set("dev", on); applyMode(); ver.textContent = on ? "Advanced tools are ON (tap 7 times to hide)" : "Advanced tools hidden"; }
  });

  tag(); applyMode();
  setInterval(calibrate, 20000); setTimeout(calibrate, 3000);
  if (raw("onboarded") === null) setTimeout(welcome, 600);
})();
