/* Scooter voice assistant (polished, clear female TTS via AndroidBle):
   - On connect: greets you, announces battery %, approx Normal-mode range, low-battery reminder (<20%), and any battery issues.
   - Low charge (<20% and <=10%): reminds you to charge while not plugged in.
   - Charger plugged in: announces how long until full charge (after current settles) and any battery issues.
   - 100% charged while plugged in: reminds you that charging is complete.
   - Battery protection faults: speaks new issues clearly without repeating every second. */
(function () {
  "use strict";
  const B = window.AndroidBle;
  const $ = s => document.querySelector(s);

  const toggle = $("#voiceAlerts");
  const testBtn = $("#bTestVoice");
  let enabled = LS.get("voiceAlerts", true);
  if (toggle) {
    toggle.checked = enabled;
    toggle.onchange = () => {
      enabled = toggle.checked;
      LS.set("voiceAlerts", enabled);
      if (!enabled) stopAll();
    };
  }

  function speak(text, queue) {
    if (!text) return;
    try {
      if (B && B.speakQueued && queue) B.speakQueued(text);
      else if (B && B.speak) B.speak(text);
      else if ("speechSynthesis" in window) {
        if (!queue) speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = "en-IN";
        u.rate = 0.90;
        u.pitch = 1.0;
        speechSynthesis.speak(u);
      }
    } catch (e) {}
  }

  function stopAll() {
    try {
      if (B && B.stopSpeak) B.stopSpeak();
      else if ("speechSynthesis" in window) speechSynthesis.cancel();
    } catch (e) {}
  }

  function say(text, queue) {
    if (!enabled) return;
    speak(text, queue);
  }

  function fmtTimeWords(min) {
    const m = Math.max(1, Math.round(min));
    const h = Math.floor(m / 60), rm = m % 60;
    const hw = h === 1 ? "1 hour" : h + " hours";
    const mw = rm === 1 ? "1 minute" : rm + " minutes";
    if (h > 0 && rm > 0) return hw + " and " + mw;
    if (h > 0) return hw;
    return mw;
  }

  function normalRangeKm(soc) {
    const ratedN = (typeof S !== "undefined" && S.rated && S.rated.Normal) || 58;
    return Math.max(0, Math.round((soc / 100) * ratedN));
  }

  function faultNames(prot) {
    if (!prot || typeof PROT === "undefined") return [];
    return PROT.filter((_, k) => (prot >> k) & 1);
  }

  function welcomeMsg(soc, km) {
    return "Welcome back. Your Komaki X 1 is at " + soc + " percent battery. Estimated range is about " + km + " kilometres in Normal mode.";
  }

  function faultMsg(fs) {
    return fs.length ? " Attention. Battery issue detected: " + fs.join(", ") + ". Please check your scooter." : "";
  }

  if (testBtn) {
    testBtn.onclick = () => {
      const i = typeof J !== "undefined" && !S.sim_on ? J.info : null;
      if (i) {
        const soc = Math.round(i.soc), km = normalRangeKm(soc);
        let msg = welcomeMsg(soc, km);
        if (soc < 20 && i.cur <= 0.2) msg += " Please plug in the charger soon, as your battery is low.";
        msg += faultMsg(faultNames(i.prot));
        speak(msg, false);
      } else {
        speak("Welcome back. Your Komaki X 1 voice alerts are ready.", false);
      }
    };
  }

  // state for one connection / charge session
  let wasBle = false, prevInfoT = 0, welcomed = false;
  let low20 = false, low10 = false;
  let wasChg = false, chgTimer = 0, chgSaid = false, fullSaid = false;
  let lastProt = 0;

  function resetConn() {
    welcomed = false;
    low20 = false;
    low10 = false;
    wasChg = false;
    chgSaid = false;
    fullSaid = false;
    lastProt = 0;
    clearTimeout(chgTimer);
    chgTimer = 0;
  }

  function announcePlugIn() {
    chgTimer = 0;
    if (typeof S === "undefined" || !S.ble || S.sim_on || !J.info) return;
    if (window.gpsMoving && window.gpsMoving()) return;
    if (!(C.on && !C.idle)) return;
    const soc = Math.round(J.info.soc);
    const eta = typeof chgEta === "function" ? chgEta() : null;
    let msg;
    if (soc >= 100 || eta === 0) {
      msg = "Charger connected. Your Komaki X 1 is already fully charged. You can unplug the charger.";
      fullSaid = true;
    } else if (eta != null && eta >= 1) {
      msg = "Charger connected. Your battery is at " + soc + " percent. It will be fully charged in about " + fmtTimeWords(eta) + ".";
    } else {
      msg = "Charger connected. Your battery is at " + soc + " percent. Estimating the time to full charge.";
    }
    msg += faultMsg(faultNames(J.info.prot));
    chgSaid = true;
    say(msg, true);
  }

  function tick() {
    if (typeof S === "undefined" || typeof J === "undefined" || typeof C === "undefined") return;
    if (S.sim_on) return;

    if (!S.ble) {
      if (wasBle) resetConn();
      wasBle = false;
      prevInfoT = J.info ? J.info.t : 0;
      return;
    }
    if (!wasBle) {
      wasBle = true;
      resetConn();
    }

    const i = J.info;
    if (!i || i.t <= prevInfoT) return; // wait for a fresh live packet from this connection

    const soc = Math.round(i.soc);
    const moving = !!(window.gpsMoving && window.gpsMoving());
    const charging = i.cur > 0.2 && !moving && C.on && !C.idle;
    const prot = i.prot || 0;
    const fs = faultNames(prot);

    // 1. Welcome announcement on connect (once per connection)
    if (!welcomed) {
      welcomed = true;
      lastProt = prot;
      let msg = welcomeMsg(soc, normalRangeKm(soc));
      if (charging) {
        const eta = typeof chgEta === "function" ? chgEta() : null;
        if (soc >= 100 || eta === 0) {
          msg += " Your scooter is already fully charged. Please unplug the charger.";
          fullSaid = true;
        } else if (eta != null && eta >= 1) {
          msg += " Charging now. Full charge in about " + fmtTimeWords(eta) + ".";
        } else {
          msg += " Charging now.";
        }
        chgSaid = true;
      } else if (soc < 20) {
        msg += " Please plug in the charger soon, as your battery is low.";
        low20 = true;
        if (soc <= 10) low10 = true;
      }
      msg += faultMsg(fs);
      wasChg = charging;
      say(msg, false);
      return;
    }

    // 2. Battery fault / protection alerts (speak only newly appeared faults)
    const newMask = prot & ~lastProt;
    lastProt = prot;
    if (newMask) {
      const nfs = faultNames(newMask);
      if (nfs.length) say(faultMsg(nfs).trim(), true);
    }

    // 3. Charger plugged in / unplugged
    if (charging && !wasChg) {
      wasChg = true;
      chgSaid = false;
      fullSaid = false;
      clearTimeout(chgTimer);
      // Wait 6 s so charge current settles before announcing ETA (and ignore brief regen)
      chgTimer = setTimeout(announcePlugIn, 6000);
    } else if (!charging && wasChg) {
      wasChg = false;
      chgSaid = false;
      fullSaid = false;
      clearTimeout(chgTimer);
      chgTimer = 0;
    }

    // 4. Full charge reminder when charger is plugged in and battery hits 100%
    if (charging) {
      if (soc >= 100 && !fullSaid) {
        fullSaid = true;
        clearTimeout(chgTimer);
        chgTimer = 0;
        say("Charging complete. Your Komaki X 1 is now 100 percent charged. Please unplug the charger.", true);
      } else if (soc < 98) {
        fullSaid = false;
      }
      low20 = false;
      low10 = false;
      return;
    }

    // 5. Low battery reminders (only when not charging)
    if (soc >= 25) {
      low20 = false;
      low10 = false;
    } else if (soc <= 10 && !low10) {
      low10 = true;
      low20 = true;
      say("Warning. Your battery is very low at " + soc + " percent. Please charge as soon as possible.", true);
    } else if (soc < 20 && !low20) {
      low20 = true;
      say("Reminder. Your battery is low at " + soc + " percent. Please plug in the charger soon.", true);
    }
  }

  setInterval(tick, 1000);
})();
