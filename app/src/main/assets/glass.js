/* Liquid-glass bottom bar: a glowing glass bubble slides to the active tab; taps get a springy press. */
(function () {
  "use strict";
  const nav = document.getElementById("nav"); if (!nav) return;
  const ind = document.createElement("i"); ind.id = "navInd"; nav.prepend(ind);
  let first = true;
  function place() {
    let a = nav.querySelector("button.a");
    if (!a) { // first launch: highlight the tab of the screen that is showing
      const sec = document.querySelector("section.a"), id = sec ? sec.id.slice(2) : "dash";
      a = nav.querySelector('button[data-t="' + (id === "an" ? "ble" : id) + '"]'); if (a) a.classList.add("a");
    }
    if (!a) { ind.style.opacity = 0; return; }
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

  // Same glass bubble for every segmented switch (Auto / Eco / Normal / Sport, theme...)
  document.querySelectorAll(".pills").forEach(box => {
    const bub = document.createElement("i"); bub.className = "pInd"; box.prepend(bub);
    let init = true;
    const put = () => {
      const a = box.querySelector("button.a"), w = box.clientWidth; if (!a || !w) { bub.style.opacity = 0; return; }
      bub.style.opacity = 1; if (init) bub.style.transition = "none";
      bub.style.width = a.offsetWidth + "px"; bub.style.height = a.offsetHeight + "px";
      bub.style.transform = "translate(" + a.offsetLeft + "px," + a.offsetTop + "px)";
      if (init) { void bub.offsetWidth; bub.style.transition = ""; init = false; }
    };
    new MutationObserver(() => requestAnimationFrame(put)).observe(box, { subtree: true, attributes: true, attributeFilter: ["class"] });
    if (window.ResizeObserver) new ResizeObserver(put).observe(box);
    box.addEventListener("pointerdown", e => { const b = e.target.closest("button"); if (b) b.classList.add("pr"); });
    ["pointerup", "pointercancel", "pointerleave"].forEach(ev => box.addEventListener(ev, () => box.querySelectorAll(".pr").forEach(x => x.classList.remove("pr"))));
    setTimeout(put, 60);
  });
})();
