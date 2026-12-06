/* Liquid-glass bottom bar: a glowing glass bubble slides to the active tab; taps get a springy press. */
(function () {
  "use strict";
  const nav = document.getElementById("nav"); if (!nav) return;
  const ind = document.createElement("i"); ind.id = "navInd"; nav.prepend(ind);
  let first = true;
  function place() {
    const a = nav.querySelector("button.a"); if (!a) { ind.style.opacity = 0; return; }
    const n = nav.getBoundingClientRect(), r = a.getBoundingClientRect();
    ind.style.opacity = 1;
    if (first) { ind.style.transition = "none"; }
    ind.style.width = r.width + "px"; ind.style.transform = "translateX(" + (r.left - n.left) + "px)";
    if (first) { void ind.offsetWidth; ind.style.transition = ""; first = false; }
  }
  new MutationObserver(() => requestAnimationFrame(place)).observe(nav, { subtree: true, attributes: true, attributeFilter: ["class"], childList: true });
  window.addEventListener("resize", place); setTimeout(place, 50); setTimeout(place, 400);
  // squish while pressed (glass feels like it gives under the finger)
  nav.addEventListener("pointerdown", e => { const b = e.target.closest("button"); if (b) { b.classList.add("pr"); ind.classList.add("pr"); } });
  const up = () => { nav.querySelectorAll(".pr").forEach(x => x.classList.remove("pr")); ind.classList.remove("pr"); };
  ["pointerup", "pointercancel", "pointerleave"].forEach(ev => nav.addEventListener(ev, up));
})();
