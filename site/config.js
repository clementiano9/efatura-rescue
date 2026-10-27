var CHROME_WEB_STORE_URL = "";

(function () {
  if (!CHROME_WEB_STORE_URL) return;
  document.querySelectorAll("[data-store]").forEach(function (el) {
    el.href = CHROME_WEB_STORE_URL;
    el.target = "_blank";
    el.rel = "noopener";
    el.classList.remove("is-soon");
    el.removeAttribute("aria-disabled");
    el.removeAttribute("tabindex");
    var l = el.querySelector(".lbl");
    if (l && el.dataset.live) l.textContent = el.dataset.live;
  });
  document.querySelectorAll("[data-soon-only]").forEach(function (el) { el.hidden = true; });
})();
