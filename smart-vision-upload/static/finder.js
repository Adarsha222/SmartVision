/* Smart Vision — "Find my object".
 *
 * 1. Gemini finds the object (any object, by name) and returns its box.
 * 2. The browser tracks that box live in the video with template matching
 *    (normalised cross-correlation over a few scales), with no extra AI calls.
 * 3. Gemini re-checks every few seconds to confirm and correct the tracker.
 * 4. Guidance: short spoken directions + a stereo beacon that speeds up as the
 *    object gets centred and rises in pitch as it gets closer.
 *
 * Boxes are kept normalised: {x, y, w, h} in 0..1 of the camera frame.
 */
"use strict";

const FIND = {
  TEMPLATE: 28,          // template size in pixels (longest side)
  TRACK_MS: 66,          // ~15 tracking updates per second
  GOOD: 0.5,             // correlation needed to trust a match
  RECOVER: 0.65,         // correlation needed to recover from a whole-frame search
  REFRESH: 0.65,         // correlation needed to refresh the live template
  ROTATIONS: [-24, -12, 12, 24],   // degrees: turned versions of the original template
  ANCHOR_AGREE: 0.55,    // original template must still match this well to refresh the live one
  COAST_FRAMES: 25,      // ~1.7 s without a match before saying "lost"
  WIDE_BUDGET: 40000,    // pixels for a whole-frame search (about 230 x 175)
  VERIFY_MS: 5000,       // Gemini re-check while tracking, when the tracker is unsure
  VERIFY_CALM_MS: 10000, // ...and when the tracker is confident (saves API requests)
  CONFIDENT: 0.75,       // tracker correlation counted as "confident"
  RETRY_MS: 2500,        // Gemini retry while searching
  ERROR_RETRIES: 3,      // temporary server errors before giving up
  MAX_TRIES: 7,          // searches before giving up
};

const PHRASES = {
  littleLeft: "A little left", left: "Left", littleRight: "A little right", right: "Right",
  ahead: "Straight ahead", aheadClose: "Straight ahead, getting close",
  up: "Tilt up", down: "Tilt down",
  lost: "Lost it. Move slowly back.", reached: "It's right in front of you, within reach.",
};

const finder = {
  active: false, target: "", phase: "idle",   // idle | searching | tracking | lost
  box: null, anchor: null, live: null, liveAt: 0, vel: { x: 0, y: 0 }, errors: 0, wideCache: null,
  tries: 0, misses: 0, lostFrames: 0, reachedSince: 0,
  lastPhrase: "", lastSpokeAt: 0,
  trackTimer: 0, beaconTimer: 0, geminiTimer: 0, requestId: 0, inFlight: false,
  quick: new Map(),       // "voice|phrase" -> object URL of natural-voice audio
};

/* ---------------- pixels ---------------- */

const workCanvas = document.createElement("canvas");
const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });

function sourceSize(src) {
  return src.videoWidth ? [src.videoWidth, src.videoHeight] : [src.width, src.height];
}

// Grey pixels of a normalised region of `src`, scaled to outW x outH.
function grayRegion(src, r, outW, outH) {
  const [sw, sh] = sourceSize(src);
  workCanvas.width = outW; workCanvas.height = outH;
  workCtx.drawImage(src, r.x * sw, r.y * sh, r.w * sw, r.h * sh, 0, 0, outW, outH);
  const px = workCtx.getImageData(0, 0, outW, outH).data;
  const g = new Float32Array(outW * outH);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];
  return g;
}

function clampRegion(r) {
  const x = Math.max(0, r.x), y = Math.max(0, r.y);
  return { x, y, w: Math.min(1, r.x + r.w) - x, h: Math.min(1, r.y + r.h) - y };
}

// Zero-mean template from a whole canvas, scaled to w x h.
function templateFrom(src, w, h) {
  const g = grayRegion(src, { x: 0, y: 0, w: 1, h: 1 }, w, h);
  let mean = 0;
  for (const v of g) mean += v;
  mean /= g.length;
  let norm = 0;
  const t = new Float32Array(g.length);
  for (let i = 0; i < g.length; i++) { t[i] = g[i] - mean; norm += t[i] * t[i]; }
  return { t, w, h, norm: Math.sqrt(norm), flat: Math.sqrt(norm / g.length) < 6 };
}

// The object's appearance: a small colour patch (so templates can be made at any size)
// plus the standard tracking template. With `rotations`, also templates of the object
// turned a little each way, cut from a wider crop so the corners show real surroundings.
function makeTemplate(src, box, rotations = false) {
  const [sw, sh] = sourceSize(src);
  const pw = box.w * sw, ph = box.h * sh;
  const pf = Math.min(1, 96 / Math.max(pw, ph));
  const patch = document.createElement("canvas");
  patch.width = Math.max(8, Math.round(pw * pf)); patch.height = Math.max(8, Math.round(ph * pf));
  patch.getContext("2d").drawImage(src, box.x * sw, box.y * sh, pw, ph, 0, 0, patch.width, patch.height);
  const f = FIND.TEMPLATE / Math.max(pw, ph);
  const tw = Math.max(6, Math.round(pw * f)), th = Math.max(6, Math.round(ph * f));
  const T = templateFrom(patch, tw, th);
  if (!rotations) return { patch, T };

  const wide = document.createElement("canvas");               // 1.6x crop around the object
  wide.width = Math.round(patch.width * 1.6); wide.height = Math.round(patch.height * 1.6);
  wide.getContext("2d").drawImage(src, (box.x - box.w * 0.3) * sw, (box.y - box.h * 0.3) * sh, pw * 1.6, ph * 1.6,
    0, 0, wide.width, wide.height);
  const turned = FIND.ROTATIONS.map((deg) => {
    const c = document.createElement("canvas");
    c.width = tw; c.height = th;
    const ctx = c.getContext("2d");
    ctx.translate(tw / 2, th / 2);
    ctx.rotate(deg * Math.PI / 180);
    ctx.drawImage(wide, -tw * 0.8, -th * 0.8, tw * 1.6, th * 1.6);
    return templateFrom(c, tw, th);
  });
  return { patch, T, turned };
}

// Best normalised cross-correlation of template T inside image I (W x H).
function matchTemplate(I, W, H, T) {
  const n = T.w * T.h;
  // integral images of I and I^2 for fast window statistics
  const S = new Float64Array((W + 1) * (H + 1)), Q = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let rs = 0, rq = 0;
    for (let x = 0; x < W; x++) {
      const v = I[y * W + x];
      rs += v; rq += v * v;
      const k = (y + 1) * (W + 1) + x + 1;
      S[k] = S[k - W - 1] + rs; Q[k] = Q[k - W - 1] + rq;
    }
  }
  const score = (ox, oy) => {
    const a = oy * (W + 1) + ox, b = a + T.w, c = a + T.h * (W + 1), d = c + T.w;
    const sum = S[d] - S[b] - S[c] + S[a], sq = Q[d] - Q[b] - Q[c] + Q[a];
    const den = Math.sqrt(Math.max(sq - (sum * sum) / n, 1e-6)) * T.norm;
    let cross = 0;
    for (let ty = 0; ty < T.h; ty++) {
      const row = (oy + ty) * W + ox, trow = ty * T.w;
      for (let tx = 0; tx < T.w; tx++) cross += T.t[trow + tx] * I[row + tx];
    }
    return cross / den;
  };
  let best = { s: -1, x: 0, y: 0 };
  const maxX = W - T.w, maxY = H - T.h;
  for (let oy = 0; oy <= maxY; oy += 2)          // coarse pass
    for (let ox = 0; ox <= maxX; ox += 2) {
      const s = score(ox, oy);
      if (s > best.s) best = { s, x: ox, y: oy };
    }
  const cx = best.x, cy = best.y;                // refine around the best
  for (let oy = Math.max(0, cy - 1); oy <= Math.min(maxY, cy + 1); oy++)
    for (let ox = Math.max(0, cx - 1); ox <= Math.min(maxX, cx + 1); ox++) {
      const s = score(ox, oy);
      if (s > best.s) best = { s, x: ox, y: oy };
    }
  return best;
}

// Search near the (motion-predicted) box with the original template at 3 scales and
// the live template, or over the whole frame. Returns { s, box } or null.
function searchFrame(box, wide = false) {
  const v = els.video;
  if (!finder.anchor || !v.videoWidth) return null;
  const [vw, vh] = sourceSize(v);
  if (wide) return wideSearch(box, vw, vh);
  const p = { ...box, x: box.x + finder.vel.x, y: box.y + finder.vel.y };
  const region = clampRegion({ x: p.x - p.w, y: p.y - p.h, w: p.w * 3, h: p.h * 3 });
  const tries = [[finder.anchor.T, 1 / 1.08, true], [finder.anchor.T, 1, true], [finder.anchor.T, 1.08, true]];
  for (const R of finder.anchor.turned || []) tries.push([R, 1, true]);
  if (finder.live) tries.push([finder.live, 1 / 1.08, false], [finder.live, 1, false], [finder.live, 1.08, false]);
  let best = null, bestAnchor = null;
  for (const [T, sc, isAnchor] of tries) {
    const k = (T.w / (box.w * vw)) * sc;            // template pixels per video pixel
    const W = Math.round(region.w * vw * k), H = Math.round(region.h * vh * k);
    if (W < T.w + 2 || H < T.h + 2 || W * H > 90000) continue;
    const m = matchTemplate(grayRegion(v, region, W, H), W, H, T);
    const hit = { s: m.s, box: { x: region.x + m.x / (k * vw), y: region.y + m.y / (k * vh), w: box.w / sc, h: box.h / sc } };
    if (!best || hit.s > best.s) best = hit;
    if (isAnchor && (!bestAnchor || hit.s > bestAnchor.s)) bestAnchor = hit;
  }
  // How well the original appearance agrees at the chosen spot: guards the live template from drifting.
  if (best) {
    const a = bestAnchor;
    best.anchorOk = !!a && a.s >= FIND.ANCHOR_AGREE &&
      Math.hypot(a.box.x + a.box.w / 2 - best.box.x - best.box.w / 2, a.box.y + a.box.h / 2 - best.box.y - best.box.h / 2) < best.box.w * 0.3;
  }
  return best;
}

// Whole-frame search at a size that fits the pixel budget; the template is rebuilt from the
// patch at the matching size (this is what lets small objects be re-found without Gemini).
function wideSearch(box, vw, vh, scales = [1]) {
  let best = null;
  for (const sc of scales) {
    const ow = box.w * vw / sc, oh = box.h * vh / sc;              // object size in video pixels
    let k = Math.min(Math.sqrt(FIND.WIDE_BUDGET / (vw * vh)), FIND.TEMPLATE / Math.max(ow, oh));
    if (Math.min(ow, oh) * k < 6) k = 6 / Math.min(ow, oh);         // tiny object: search finer
    const W = Math.round(vw * k), H = Math.round(vh * k);
    if (W * H > 160000) continue;
    const tw = Math.max(6, Math.round(ow * k)), th = Math.max(6, Math.round(oh * k));
    if (tw + 2 > W || th + 2 > H) continue;
    const key = tw + "x" + th;
    if (!finder.wideCache || finder.wideCache.key !== key) finder.wideCache = { key, T: templateFrom(finder.anchor.patch, tw, th) };
    const m = matchTemplate(grayRegion(els.video, { x: 0, y: 0, w: 1, h: 1 }, W, H), W, H, finder.wideCache.T);
    if (!best || m.s > best.s) best = { s: m.s, box: { x: m.x / W, y: m.y / H, w: tw / W, h: th / H } };
  }
  return best;
}

/* ---------------- lifecycle ---------------- */

function startFind(target, alts = []) {
  target = target.replace(/^(my|the|a|an|our)\s+/i, "").replace(/[.!?]+$/, "").trim();
  if (!target) return say("What should I look for?");
  if (!cameraReady()) return;
  stopFind(false);
  stopSpeaking();
  Object.assign(finder, {
    active: true, target, alts: alts.filter((a) => a && a !== target).slice(0, 4),
    phase: "searching", box: null, anchor: null, live: null, liveAt: 0,
    vel: { x: 0, y: 0 }, errors: 0, wideCache: null,
    tries: 0, misses: 0, lostFrames: 0, reachedSince: 0, lastPhrase: "", lastSpokeAt: 0,
  });
  els.camera.classList.add("finding");
  els.btnFind.classList.add("on");
  els.findLabel.textContent = "Stop finding";
  setStatus(`Finding ${target}…`, "busy");
  show(`Looking for ${target}. Hold the camera steady.`);
  sounds.capture();
  speak(`Looking for ${target}. Hold the camera steady.`, { remember: false });
  locateNow();
}

function stopFind(announce = true) {
  if (!finder.active) return;
  finder.active = false;
  finder.phase = "idle";
  finder.requestId++;
  clearInterval(finder.trackTimer);
  clearTimeout(finder.beaconTimer);
  clearTimeout(finder.geminiTimer);
  stopThinking();
  els.camera.classList.remove("finding");
  els.btnFind.classList.remove("on");
  els.findLabel.textContent = "Find object";
  const c = els.overlay;
  c.getContext("2d").clearRect(0, 0, c.width, c.height);
  if (announce) { setStatus("Stopped"); speak("Stopped finding.", { remember: false }); }
}

/* ---------------- Gemini locate / verify ---------------- */

function snapshot() {
  const v = els.video;
  const scale = Math.min(1, 1024 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  return c;
}

async function locateNow() {
  if (!finder.active || finder.inFlight) return;
  const id = finder.requestId;
  const frame = snapshot();
  const boxAtRequest = finder.box && { ...finder.box };
  const verifying = finder.phase === "tracking";
  finder.inFlight = true;
  if (!verifying) startThinking();
  let result;
  try {
    const res = await fetch("/api/locate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Sound-alikes ("pan" for a heard "pain") only after the best guess wasn't found:
      // listing them up front distracts the model from the most likely object.
      body: JSON.stringify({ image: frame.toDataURL("image/jpeg", 0.75), target: finder.target, brief: verifying,
        alts: verifying || finder.tries === 0 ? [] : finder.alts }),
    });
    result = await res.json();
    if (!res.ok) throw Object.assign(new Error(result.error || res.status), { quota: res.status === 429 });
  } catch (err) {
    finder.inFlight = false;
    if (id !== finder.requestId || !finder.active) return;
    console.error(err);
    // While tracking, a failed re-check doesn't matter: the tracker carries on.
    if (finder.phase === "tracking") return scheduleGemini(verifyDelay());
    // Busy servers are usually fine a moment later.
    if (!err.quota && ++finder.errors <= FIND.ERROR_RETRIES) {
      if (finder.errors === 1) setStatus(`Still looking for ${finder.target}…`, "busy");
      return scheduleGemini(1500);
    }
    stopFind(false);
    return say("Sorry, I can't search right now. " + friendlyError(String(err.message)), "error");
  }
  finder.inFlight = false;
  finder.errors = 0;
  if (id !== finder.requestId || !finder.active) return;
  handleLocate(result, frame, boxAtRequest);
}

function handleLocate(r, frame, boxAtRequest) {
  const wasTracking = finder.phase === "tracking";

  if (!r.found) {
    if (wasTracking) {
      // The tracker still sees it; only give up after two Gemini misses in a row.
      if (++finder.misses >= 2) return loseTarget();
      return scheduleGemini(verifyDelay());
    }
    finder.tries++;
    if (finder.tries >= FIND.MAX_TRIES) {
      stopFind(false);
      return say(`I couldn't find ${finder.target}. Try another spot, or describe it differently.`, "ok");
    }
    if (finder.tries === 1) {
      stopThinking();
      speak(`I don't see ${finder.target} yet. Turn slowly.`, { remember: false });
      setStatus(`Searching for ${finder.target}…`, "busy");
    }
    // A misheard object: ask again straight away, this time including the sound-alikes.
    return scheduleGemini(finder.tries === 1 && finder.alts.length ? 300 : FIND.RETRY_MS);
  }

  finder.misses = 0;
  // The request may have been misheard ("pain" for "pen"): from now on use what was actually found.
  if (finder.alts.length && r.label) { finder.target = r.label.toLowerCase(); finder.alts = []; }
  const gbox = { x: r.box[0], y: r.box[1], w: r.box[2], h: r.box[3] };
  finder.anchor = makeTemplate(frame, gbox, true);   // from the exact frame Gemini saw
  finder.live = null;
  finder.wideCache = null;

  if (wasTracking && boxAtRequest && iou(boxAtRequest, gbox) > 0.25) {
    // Tracker agrees with Gemini: keep the live position, refresh the appearance.
    return scheduleGemini(verifyDelay());
  }

  // Fresh find (or the tracker drifted): the camera may have moved while Gemini
  // was thinking, so search near Gemini's box first, then the whole frame.
  finder.vel = { x: 0, y: 0 };
  let hit = searchFrame(gbox);
  if (!hit || hit.s < FIND.GOOD) {
    const wide = wideSearch(gbox, ...sourceSize(els.video), [0.85, 1, 1.15]);
    if (wide && (!hit || wide.s > hit.s)) hit = wide;
  }
  finder.box = hit && hit.s >= FIND.GOOD ? hit.box : gbox;

  if (!wasTracking) {
    stopThinking();
    sounds.saved();
    const where = r.where ? `, ${r.where}` : "";
    const msg = `Found ${r.label || finder.target}${where}.`;
    show(msg);
    speak(msg, { remember: true });
    finder.lastSpokeAt = performance.now();
  }
  beginTracking();
  scheduleGemini(verifyDelay());
}

// Re-check less often while the live tracker is clearly locked on.
function verifyDelay() {
  return (finder.lastScore || 0) >= FIND.CONFIDENT ? FIND.VERIFY_CALM_MS : FIND.VERIFY_MS;
}

function scheduleGemini(ms) {
  clearTimeout(finder.geminiTimer);
  finder.geminiTimer = setTimeout(locateNow, ms);
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

/* ---------------- live tracking ---------------- */

function beginTracking() {
  finder.phase = "tracking";
  finder.lostFrames = 0;
  clearInterval(finder.trackTimer);
  finder.trackTimer = setInterval(trackStep, FIND.TRACK_MS);
  beacon();
}

function trackStep() {
  if (!finder.active || finder.phase !== "tracking") return;
  let hit = searchFrame(finder.box);
  let ok = hit && hit.s >= FIND.GOOD && hit.box.w > 0.01 && hit.box.w < 1.2;
  // Missing for a few frames (fast move, blur): also look over the whole frame.
  if (!ok && finder.lostFrames % 4 === 3) {
    const wide = searchFrame(finder.box, true);
    if (wide && wide.s >= FIND.RECOVER) { hit = wide; ok = true; finder.vel = { x: 0, y: 0 }; }
  }
  finder.lastScore = hit ? hit.s : 0;
  if (ok) {
    const b = finder.box, n = hit.box, a = 0.7;     // smooth jitter, follow quickly
    const next = { x: b.x + (n.x - b.x) * a, y: b.y + (n.y - b.y) * a, w: b.w + (n.w - b.w) * a, h: b.h + (n.h - b.h) * a };
    finder.vel = { x: finder.vel.x * 0.5 + (next.x - b.x) * 0.5, y: finder.vel.y * 0.5 + (next.y - b.y) * 0.5 };
    finder.box = next;
    finder.lostFrames = 0;
    // Confidently locked on: refresh the live template so turning or moving the object
    // (new angle, new light) doesn't break tracking. The original template stays as an anchor.
    const now = performance.now();
    if (hit.s >= FIND.REFRESH && hit.anchorOk && now - finder.liveAt > 150) {
      const t = makeTemplate(els.video, clampRegion(finder.box)).T;
      if (!t.flat) finder.live = t;
      finder.liveAt = now;
    }
  } else {
    finder.vel = { x: finder.vel.x * 0.6, y: finder.vel.y * 0.6 };
    if (++finder.lostFrames > FIND.COAST_FRAMES) return loseTarget();
  }
  drawFind(finder.lostFrames > 0);
  if (!finder.lostFrames) guide();
}

function loseTarget() {
  finder.phase = "lost";
  clearInterval(finder.trackTimer);
  clearTimeout(finder.beaconTimer);
  const c = els.overlay;
  c.getContext("2d").clearRect(0, 0, c.width, c.height);
  setStatus(`Lost ${finder.target}…`, "busy");
  speak(PHRASES.lost, { remember: false, quick: true });
  finder.lastPhrase = "";
  finder.tries = 0;
  // Try a cheap local whole-frame search (3 sizes) for ~2.5 s before asking Gemini again.
  let attempts = 0;
  const local = () => {
    if (!finder.active || finder.phase !== "lost") return;
    const hit = finder.anchor && finder.box && wideSearch(finder.box, ...sourceSize(els.video), [0.85, 1, 1.15]);
    if (hit && hit.s >= FIND.RECOVER) {
      finder.box = hit.box;
      finder.vel = { x: 0, y: 0 };
      sounds.listen();
      return beginTracking();
    }
    if (++attempts < 10) finder.geminiTimer = setTimeout(local, 250);
    else { finder.phase = "searching"; locateNow(); }
  };
  local();
}

/* ---------------- guidance ---------------- */

function geometry() {
  const b = finder.box;
  let cx = b.x + b.w / 2;
  if (state.mirror) cx = 1 - cx;              // directions from the user's point of view
  return { dx: cx - 0.5, cy: b.y + b.h / 2, area: Math.min(1, b.w * b.h) };
}

function guide() {
  const { dx, cy, area } = geometry();
  const centred = Math.abs(dx) < 0.1;
  const veryClose = area > 0.18, close = area > 0.06;

  let phrase;
  if (!centred) phrase = dx < 0 ? (dx < -0.3 ? PHRASES.left : PHRASES.littleLeft) : (dx > 0.3 ? PHRASES.right : PHRASES.littleRight);
  else if (cy < 0.22) phrase = PHRASES.up;
  else if (cy > 0.8) phrase = PHRASES.down;
  else phrase = close ? PHRASES.aheadClose : PHRASES.ahead;

  const where = centred ? "ahead" : dx < 0 ? "left" : "right";
  setStatus(`Finding ${finder.target} · ${where} · ${veryClose ? "very close" : close ? "close" : "far"}`, "listening");

  const now = performance.now();
  if (centred && veryClose && cy > 0.15 && cy < 0.85) {
    finder.reachedSince ||= now;
    if (now - finder.reachedSince > 1000) {
      const target = finder.target;
      stopFind(false);
      sounds.saved();
      show(`${target}: ${PHRASES.reached}`);
      setStatus("Found it", "ok");
      return speak(PHRASES.reached, { remember: true, quick: true });
    }
  } else finder.reachedSince = 0;

  const changed = phrase !== finder.lastPhrase;
  const gap = now - finder.lastSpokeAt;
  if (state.speaking) return;
  if ((changed && gap > 1500) || gap > 6000) {
    finder.lastPhrase = phrase;
    finder.lastSpokeAt = now;
    speak(phrase, { remember: false, quick: true });
  }
}

// Stereo beacon: faster when centred, higher when closer, panned toward the object.
function beacon() {
  clearTimeout(finder.beaconTimer);
  if (!finder.active || finder.phase !== "tracking") return;
  const { dx, cy, area } = geometry();
  const off = Math.min(1, Math.hypot(dx, (cy - 0.5) * 0.6) / 0.5);
  const near = Math.min(1, area / 0.2);
  tone(500 + 500 * near, { dur: 0.07, vol: state.speaking ? 0.025 : 0.06, pan: Math.max(-1, Math.min(1, dx * 2.2)) });
  finder.beaconTimer = setTimeout(beacon, 140 + 760 * off);
}

function drawFind(unsure = false) {
  const c = els.overlay, v = els.video, b = finder.box;
  const dpr = window.devicePixelRatio || 1;
  if (c.width !== c.clientWidth * dpr) { c.width = c.clientWidth * dpr; c.height = c.clientHeight * dpr; }
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  const scale = Math.max(c.width / v.videoWidth, c.height / v.videoHeight);
  const ox = (c.width - v.videoWidth * scale) / 2, oy = (c.height - v.videoHeight * scale) / 2;
  let x = b.x * v.videoWidth * scale + ox;
  const y = b.y * v.videoHeight * scale + oy, w = b.w * v.videoWidth * scale, h = b.h * v.videoHeight * scale;
  if (state.mirror) x = c.width - x - w;
  const color = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  ctx.strokeStyle = color; ctx.lineWidth = 3 * dpr;
  ctx.setLineDash(unsure ? [8 * dpr, 6 * dpr] : []);    // dashed while briefly out of sight
  ctx.beginPath(); ctx.roundRect(x, y, w, h, 10 * dpr); ctx.stroke();
  ctx.setLineDash([]);
  ctx.font = `600 ${15 * dpr}px system-ui, sans-serif`;
  const tw = ctx.measureText(finder.target).width + 14 * dpr;
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.roundRect(x, Math.max(0, y - 26 * dpr), tw, 24 * dpr, 6 * dpr); ctx.fill();
  ctx.fillStyle = "#0b0b0b";
  ctx.fillText(finder.target, x + 7 * dpr, Math.max(0, y - 26 * dpr) + 17 * dpr);
}

/* ---------------- instant guidance phrases ---------------- */

// Guidance phrases use the natural voice only if already cached; otherwise the instant device voice.
function quickAudio(text) {
  const [kind, voice] = state.voice.split(":");
  return kind === "natural" ? finder.quick.get(`${voice}|${text}`) : null;
}
