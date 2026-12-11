/* Smart Vision — interface extras: live captions, presenter mode,
 * eyes-closed mode and display settings. app.js calls UI.onShow / UI.onHeard /
 * UI.onHearing; everything else here is self-contained.
 */
"use strict";

const UI = (() => {
  const $ = (id) => document.getElementById(id);
  const ui = {
    capYou: $("cap-you"), capVision: $("cap-vision"),
    live: $("live-badge"), mode: $("mode-label"),
    btnPresent: $("btn-present"), presentExit: $("present-exit"),
    btnEyes: $("btn-eyes"), eyes: $("eyes"), eyesTimer: $("eyes-timer"), eyesYou: $("eyes-you"),
    eyesVision: $("eyes-vision"), eyesExit: $("eyes-exit"),
    btnSettings: $("btn-settings"), settings: $("settings"),
    largeText: $("large-text"), highContrast: $("high-contrast"),
  };
  let youTimer, eyesStarted = 0, eyesTick;

  /* ---------------- captions ---------------- */

  function setYou(text) {
    ui.capYou.textContent = text;
    ui.capYou.hidden = !text;
    ui.eyesYou.textContent = text ? `“${text}”` : "";
    clearTimeout(youTimer);
    if (text) youTimer = setTimeout(() => { ui.capYou.hidden = true; }, 15000);
  }

  function onShow(text) {
    // Quoted text is what the user is saying (interim transcript), not an answer.
    if (/^“.*”$/s.test(text.trim())) return onHearing(text.trim().slice(1, -1));
    ui.capVision.textContent = text;
    ui.capVision.hidden = !text;
    ui.eyesVision.textContent = text;
  }

  function onHeard(text) { setYou(text); }
  function onHearing(text) { setYou(text + "…"); }

  /* ---------------- presenter mode ---------------- */

  function setPresenting(on) {
    if (on && document.body.classList.contains("eyes-on")) setEyes(false);
    document.body.classList.toggle("presenting", on);
    ui.btnPresent.setAttribute("aria-pressed", String(on));
    ui.presentExit.hidden = !on;
    if (on) {
      switchView("assist");
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  /* ---------------- eyes-closed mode ---------------- */

  function setEyes(on) {
    if (on && document.body.classList.contains("presenting")) setPresenting(false);
    document.body.classList.toggle("eyes-on", on);
    ui.eyes.hidden = !on;
    ui.btnEyes.setAttribute("aria-pressed", String(on));
    clearInterval(eyesTick);
    if (on) {
      switchView("assist");
      eyesStarted = Date.now();
      ui.eyesTimer.textContent = "0:00";
      eyesTick = setInterval(() => {
        const s = Math.floor((Date.now() - eyesStarted) / 1000);
        ui.eyesTimer.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      }, 500);
      ui.eyesYou.textContent = "";
      ui.eyesVision.textContent = "Press Space and speak. Try: “What’s in front of me?”";
      speak("Eyes closed mode. The screen is dark now. Press space, then ask me anything, or say find, followed by an object.", { remember: false });
      ui.eyesExit.focus();
    } else {
      const s = Math.round((Date.now() - eyesStarted) / 1000);
      if (eyesStarted && s > 3) speak(`Welcome back. You were in eyes closed mode for ${s < 60 ? s + " seconds" : Math.round(s / 60) + " minutes"}.`, { remember: false });
      eyesStarted = 0;
      els.btnMic.focus();
    }
  }

  /* ---------------- settings ---------------- */

  function applySettings() {
    document.body.classList.toggle("large-text", ui.largeText.checked);
    document.body.classList.toggle("high-contrast", ui.highContrast.checked);
    localStorage.setItem("sv-display", JSON.stringify({
      large: ui.largeText.checked, contrast: ui.highContrast.checked,
    }));
  }

  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem("sv-display") || "{}");
      ui.largeText.checked = !!s.large;
      ui.highContrast.checked = !!s.contrast;
    } catch { /* defaults */ }
    applySettings();
  }

  /* ---------------- live state: badges and listening/speaking glow ---------------- */

  function tick() {
    const cam = !!(state.stream && state.stream.active && els.video.videoWidth);
    ui.live.classList.toggle("off", !cam);
    ui.live.lastChild.textContent = cam ? "Live" : "Camera off";
    let mode = "";
    if (state.guided) mode = `Saving ${state.guided.name}`;
    else if (typeof finder !== "undefined" && finder.active) mode = `Finding ${finder.target}`;
    else if (els.handsfree.checked) mode = "Hands-free";
    ui.mode.textContent = mode;
    ui.mode.hidden = !mode;
    document.body.classList.toggle("is-listening", !!state.listening);
    document.body.classList.toggle("is-speaking", !!state.speaking);
    document.body.classList.toggle("is-busy", !!state.busy || (typeof finder !== "undefined" && finder.active && finder.phase !== "tracking"));
  }

  /* ---------------- wiring ---------------- */

  function bind() {
    loadSettings();
    setInterval(tick, 200);

    ui.btnPresent.addEventListener("click", () => setPresenting(!document.body.classList.contains("presenting")));
    ui.presentExit.addEventListener("click", () => setPresenting(false));
    ui.btnEyes.addEventListener("click", () => setEyes(!document.body.classList.contains("eyes-on")));
    ui.eyesExit.addEventListener("click", () => setEyes(false));
    ui.btnSettings.addEventListener("click", () => ui.settings.showModal());
    ui.settings.addEventListener("click", (e) => { if (e.target === ui.settings) ui.settings.close(); }); // click outside
    [ui.largeText, ui.highContrast].forEach((c) => c.addEventListener("change", applySettings));
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && document.body.classList.contains("presenting")) setPresenting(false);
    });

    document.addEventListener("keydown", (e) => {
      if (!els.start.hidden || ui.settings.open) return;
      if (e.target.matches("input[type=text], input[type=password], textarea, select") || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "p") setPresenting(!document.body.classList.contains("presenting"));
      else if (k === "e") setEyes(!document.body.classList.contains("eyes-on"));
    });
  }

  document.addEventListener("DOMContentLoaded", bind);
  return { onShow, onHeard, onHearing, setPresenting, setEyes };
})();
window.UI = UI;   // top-level const isn't a window property; app.js checks window.UI
