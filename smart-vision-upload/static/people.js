/* Smart Vision — "Who's there?" and guided face saving.
 *
 * Recognition
 *   - Looks at 3 frames (~0.3 s), follows each face across them and averages its
 *     descriptor, so one blurry frame or a blink doesn't decide the answer.
 *   - Compares with each saved photo and uses the closest one (not the average),
 *     so photos from different angles help instead of hurting.
 *   - Says "I think it's…" when the match is borderline or two people look alike.
 *   - Adds distance, whether they're facing you and their expression.
 *
 * Guided saving
 *   - "Remember this person" takes 5 photos (front, left, right, smile, natural),
 *     guiding by voice and only accepting sharp, well-lit, large-enough faces.
 */
"use strict";

const FACE = {
  SURE: 0.45,          // distance at or below this: confident match
  MAYBE: 0.53,         // up to this: "I think it's…"
  MARGIN: 0.05,        // if the second-best person is this close, say "I think"
  SAME_PERSON: 0.6,    // guided capture: farther than this from the first photo = someone else
  FACE_HEIGHT_M: 0.19, // average face box height, for rough distance
  HFOV_DEG: 62,        // typical webcam / phone field of view
};

/* ---------------- matching ---------------- */

const faceDistance = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
  return Math.sqrt(s);
};

function buildKnown(people) {
  state.known = people
    .map((p) => ({ name: p.name, descs: p.photos.map((ph) => ph.desc).filter(Boolean) }))
    .filter((p) => p.descs.length);
}

function matchFace(desc) {
  const scores = (state.known || [])
    .map((p) => ({ name: p.name, d: Math.min(...p.descs.map((k) => faceDistance(desc, k))) }))
    .sort((a, b) => a.d - b.d);
  const best = scores[0], second = scores[1];
  if (!best || best.d > FACE.MAYBE) return { name: null, d: best ? best.d : 1 };
  const sure = best.d <= FACE.SURE && (!second || second.d - best.d >= FACE.MARGIN);
  return { name: best.name, d: best.d, sure };
}

/* ---------------- describing a face ---------------- */

function faceYaw(landmarks) {
  // nose tip position between the jaw edges: about 0 when facing the camera
  const pts = landmarks.positions, jawL = pts[0], jawR = pts[16], nose = pts[30];
  const width = jawR.x - jawL.x || 1;
  return (nose.x - jawL.x) / width - 0.5;
}

function faceBrightness(box) {
  const v = els.video, c = document.createElement("canvas");
  c.width = 24; c.height = 24;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(v, box.x, box.y, box.width, box.height, 0, 0, 24, 24);
  const px = ctx.getImageData(0, 0, 24, 24).data;
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  return sum / (px.length / 4);
}

// Variance of the Laplacian on a small grey crop: low = blurry.
function faceSharpness(box) {
  const v = els.video, n = 96, c = document.createElement("canvas");
  c.width = n; c.height = n;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(v, box.x, box.y, box.width, box.height, 0, 0, n, n);
  const px = ctx.getImageData(0, 0, n, n).data, g = new Float32Array(n * n);
  for (let i = 0; i < g.length; i++) g[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  let sum = 0, sq = 0, count = 0;
  for (let y = 1; y < n - 1; y++)
    for (let x = 1; x < n - 1; x++) {
      const i = y * n + x, lap = g[i - 1] + g[i + 1] + g[i - n] + g[i + n] - 4 * g[i];
      sum += lap; sq += lap * lap; count++;
    }
  return sq / count - (sum / count) ** 2;
}

function distanceWords(box) {
  const v = els.video;
  const focal = (v.videoWidth / 2) / Math.tan((FACE.HFOV_DEG / 2) * Math.PI / 180);
  const metres = (FACE.FACE_HEIGHT_M * focal) / box.height;
  if (metres < 0.7) return "very close to you";
  if (metres < 1.3) return "about an arm's length away";
  if (metres < 2.5) return "a couple of steps away";
  if (metres < 4.5) return "a few steps away";
  return "far away";
}

function expressionWords(expr) {
  if (!expr) return "";
  const [top, p] = Object.entries(expr).sort((a, b) => b[1] - a[1])[0];
  if (p < 0.6) return "";
  return { happy: "smiling", surprised: "looking surprised", sad: "looking sad", angry: "looking upset" }[top] || "";
}

function sideOf(box) {
  let x = (box.x + box.width / 2) / els.video.videoWidth;
  if (state.mirror) x = 1 - x;              // describe from the user's point of view
  return x < 0.36 ? "left" : x > 0.64 ? "right" : "middle";
}

/* ---------------- detection over a few frames ---------------- */

async function detectFaces(input = els.video) {
  let task = faceapi
    .detectAllFaces(input, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 }))
    .withFaceLandmarks();
  if (state.expressionsReady) task = task.withFaceExpressions();
  return task.withFaceDescriptors();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Detect on 3 frames, follow each face by position, average descriptors and expressions.
async function observeFaces(frames = 3) {
  const tracks = [];
  for (let f = 0; f < frames; f++) {
    if (f) await sleep(110);
    for (const d of await detectFaces()) {
      const b = d.detection.box, cx = b.x + b.width / 2, cy = b.y + b.height / 2;
      let t = tracks.find((t) => Math.hypot(t.cx - cx, t.cy - cy) < t.box.width * 0.5);
      if (!t) { t = { descs: [], exprs: [], hits: 0 }; tracks.push(t); }
      Object.assign(t, { cx, cy, box: b, landmarks: d.landmarks });
      t.descs.push(d.descriptor);
      if (d.expressions) t.exprs.push(d.expressions);
      t.hits++;
    }
  }
  // Ignore faces seen in only one frame out of three (usually false detections).
  return tracks.filter((t) => t.hits >= Math.min(2, frames)).map((t) => {
    const desc = new Float32Array(128);
    for (const d of t.descs) for (let i = 0; i < 128; i++) desc[i] += d[i] / t.descs.length;
    const expr = {};
    for (const e of t.exprs) for (const k of Object.keys(e)) if (typeof e[k] === "number") expr[k] = (expr[k] || 0) + e[k] / t.exprs.length;
    return { box: t.box, landmarks: t.landmarks, desc, expr: t.exprs.length ? expr : null };
  });
}

// Recognise and describe each observed face; one saved person is never given to two faces.
function analyse(faces) {
  const vh = els.video.videoHeight;
  const people = faces.map((f) => {
    const yaw = faceYaw(f.landmarks);
    return {
      ...matchFace(f.desc),
      box: f.box,
      side: sideOf(f.box),
      distance: distanceWords(f.box),
      facing: Math.abs(yaw) < 0.09,
      turned: Math.abs(yaw) > 0.22,
      expression: expressionWords(f.expr),
      small: f.box.height / vh < 0.07,
      dark: faceBrightness(f.box) < 50,
    };
  });
  const byName = {};
  for (const p of people.filter((p) => p.name)) {
    if (!byName[p.name] || p.d < byName[p.name].d) byName[p.name] = p;
  }
  for (const p of people) if (p.name && byName[p.name] !== p) { p.name = null; }
  // left-to-right from the user's point of view
  const order = { left: 0, middle: 1, right: 2 };
  return people.sort((a, b) => order[a.side] - order[b.side] || (state.mirror ? b.box.x - a.box.x : a.box.x - b.box.x));
}

/* ---------------- spoken answer ---------------- */

function personPhrase(p, single) {
  const details = [p.distance];
  const look = p.facing ? "looking at you" : p.turned ? "turned to the side" : "";
  const mood = [p.expression, look].filter(Boolean).join(" and ");
  if (mood) details.push(mood);
  const where = p.side === "middle" ? (single ? "in front of you" : "in the middle") : `on the ${p.side}`;

  if (single) {
    if (p.name && p.sure) return `${p.name} is ${where}, ${details.join(", ")}.`;
    if (p.name) return `I think this is ${p.name}, ${where}, ${details.join(", ")}.`;
    let s = `There's someone I don't know ${where}, ${details.join(", ")}.`;
    if (p.small) s += " Move closer so I can see who it is.";
    else if (p.dark) s += " It's quite dark, which makes recognition harder.";
    else if (p.turned) s += " Their face is turned away, so I may not recognise them.";
    else s += " To save them, say remember this person.";
    return s;
  }
  const who = p.name ? (p.sure ? p.name : `I think ${p.name}`) : "someone I don't know";
  const lead = p.side === "middle" ? "In the middle" : `On the ${p.side}`;
  return `${lead}, ${who}, ${details.join(", ")}.`;
}

function peopleSummary(people) {
  if (!people.length) return "I don't see anyone's face. Try pointing the camera at the person's face.";
  let text;
  if (people.length === 1) text = personPhrase(people[0], true);
  else {
    const countWord = ["", "", "two", "three", "four", "five", "six"][people.length] || String(people.length);
    text = `I see ${countWord} people. ` + people.map((p) => personPhrase(p, false)).join(" ");
  }
  if (!(state.known || []).length) text += " No faces are saved yet. Say remember this person to save someone.";
  return text;
}

function recognizeFaces() {
  if (!state.faceReady) return say("Face recognition is still loading. Please try again in a moment.");
  return runTask("Looking for faces…", async () => {
    captureFrame(); // flash feedback
    const people = analyse(await observeFaces(3));
    drawBoxes(people.map((p) => ({ ...p, confidence: Math.round((1 - p.d) * 100) })));
    say(peopleSummary(people), "ok");
  });
}

// Who is where, for Gemini's descriptions: each face's name (if recognised) and its box
// in the photo Gemini receives (mirrored for the front camera, like captureFrame). Never throws.
async function recognizeQuietly() {
  if (!state.faceReady || !(state.known || []).length || !els.video.videoWidth) return [];
  try {
    // Never let face recognition hold up the description: give up after 1.5 s.
    const faces = await Promise.race([observeFaces(2), sleep(1500).then(() => null)]);
    if (!faces) return [];
    const people = analyse(faces);
    drawBoxes(people.map((p) => ({ ...p, confidence: Math.round((1 - p.d) * 100) })));
    if (!people.some((p) => p.name)) return [];
    const vw = els.video.videoWidth, vh = els.video.videoHeight;
    return people.map((p) => {
      let x0 = p.box.x / vw, x1 = (p.box.x + p.box.width) / vw;
      if (state.mirror) [x0, x1] = [1 - x1, 1 - x0];
      const y0 = p.box.y / vh, y1 = (p.box.y + p.box.height) / vh;
      return { name: p.name, sure: !!p.sure, box: [y0, x0, y1, x1].map((v) => Math.round(v * 1000)) };
    });
  } catch { return []; }
}

/* ---------------- guided face saving ---------------- */

const GUIDE_STEPS = [
  { say: (n) => `${n}, please look straight at the camera.`, pose: "front", required: true },
  { say: () => "Now turn your head slightly to one side.", pose: "side" },
  { say: () => "Now slightly to the other side.", pose: "otherSide" },
  { say: () => "Look at the camera and smile.", pose: "front", smile: true },
  { say: () => "Last one. Look at the camera naturally.", pose: "front" },
];

function hud(text, step = -1) {
  els.guideHud.hidden = !text;
  els.guideText.textContent = text || "";
  els.guideDots.innerHTML = GUIDE_STEPS.map((_, i) => `<i class="${i < step ? "done" : i === step ? "now" : ""}"></i>`).join("");
}

function waitForSpeech() {
  return new Promise((resolve) => {
    const t = setInterval(() => { if (!state.speaking) { clearInterval(t); resolve(); } }, 80);
  });
}

// Check one camera frame for a usable photo for this step. Returns {ok, hint, face}.
async function checkFrame(step, shots, relaxed) {
  const v = els.video, dets = await detectFaces();
  if (!dets.length) return { hint: "I can't see a face. Point the camera at their face." };
  const sorted = [...dets].sort((a, b) => b.detection.box.area - a.detection.box.area);
  const face = sorted[0], box = face.detection.box;
  if (sorted[1] && sorted[1].detection.box.area > box.area * 0.6) return { hint: "I can see more than one face. Only one person, please." };
  const size = box.height / v.videoHeight;
  if (size < (relaxed ? 0.12 : 0.17)) return { hint: "Move a little closer." };
  if (size > 0.8) return { hint: "Move back a little." };
  const light = faceBrightness(box);
  if (light < (relaxed ? 40 : 55)) return { hint: "It's too dark. Find more light." };
  if (light > 225) return { hint: "There's too much light behind or on the face." };
  if (faceSharpness(box) < (relaxed ? 25 : 45)) return { hint: "Hold still." };

  const yaw = faceYaw(face.landmarks);
  if (step.pose === "front" && Math.abs(yaw) > (relaxed ? 0.14 : 0.09)) return { hint: "Please look straight at the camera." };
  if (step.pose === "side" && Math.abs(yaw) < 0.1) return { hint: "Turn your head a little more." };
  if (step.pose === "otherSide") {
    const first = shots.find((s) => s.pose === "side");
    const wantSign = first ? -Math.sign(first.yaw) : 0;
    if (Math.abs(yaw) < 0.1 || (wantSign && Math.sign(yaw) !== wantSign)) return { hint: "Now turn to the other side." };
  }
  if (step.smile && !relaxed && state.expressionsReady && face.expressions && face.expressions.happy < 0.5) return { hint: "A big smile, please." };

  if (shots.length && faceDistance(face.descriptor, shots[0].desc) > FACE.SAME_PERSON) {
    return { hint: "That looks like a different person. Point the camera at the same person." };
  }
  return { ok: true, face, yaw };
}

async function guidedCapture(name) {
  if (!state.faceReady) return say("Face recognition is still loading. Please try again in a moment.");
  if (!cameraReady()) return;
  name = titleCase(name.replace(/[.!?]+$/, "").trim());
  if (!name) return askForName();
  stopFind(false);
  stopSpeaking();
  switchView("assist");
  const g = (state.guided = { active: true, cancelled: false, name });
  const shots = [];
  setStatus(`Saving ${name}…`, "busy");
  show(`Saving ${name}. I'll take ${GUIDE_STEPS.length} photos and tell you when to move.`);
  speak(`Let's save ${name}. I'll take ${GUIDE_STEPS.length} photos.`, { remember: false });
  await waitForSpeech();

  for (let i = 0; i < GUIDE_STEPS.length && !g.cancelled; i++) {
    const step = GUIDE_STEPS[i];
    const instruction = step.say(name);
    hud(`Photo ${i + 1} of ${GUIDE_STEPS.length} · ${instruction}`, i);
    speak(instruction, { remember: false });
    await waitForSpeech();
    const started = performance.now();
    let lastHint = "", lastHintAt = performance.now();
    for (;;) {
      if (g.cancelled) break;
      const waited = performance.now() - started;
      if (waited > 15000 && !step.required) break;           // skip an optional pose
      if (waited > 30000) { g.cancelled = true; g.timedOut = true; break; }
      const r = await checkFrame(step, shots, waited > 6000);
      if (r.ok) {
        const box = r.face.detection.box;
        shots.push({ pose: step.pose, yaw: r.yaw, desc: r.face.descriptor,
          image: cropFace(els.video, box, els.video.videoWidth, els.video.videoHeight) });
        captureFrame(); // flash
        sounds.capture();
        break;
      }
      const now = performance.now();
      if (r.hint && (r.hint !== lastHint || now - lastHintAt > 4000) && now - lastHintAt > 2200) {
        lastHint = r.hint; lastHintAt = now;
        hud(`Photo ${i + 1} of ${GUIDE_STEPS.length} · ${r.hint}`, i);
        speak(r.hint, { remember: false, quick: true });
      }
      await sleep(150);
    }
  }
  hud("");
  state.guided = null;

  if (!shots.length) {
    setStatus("Not saved");
    return say(g.timedOut ? `I couldn't get a clear photo of ${name}. Try somewhere brighter, with their face filling more of the camera.`
      : "Cancelled. Nothing was saved.");
  }
  setStatus("Saving…", "busy");
  try {
    for (const s of shots) await uploadFace(name, s.image);
  } catch (err) {
    return say("Sorry, I couldn't save the photos. " + err.message, "error");
  }
  await refreshPeople();
  sounds.saved();

  // Warn if this person looks very similar to someone already saved.
  const lookalike = (state.known || [])
    .filter((p) => p.name.toLowerCase() !== name.toLowerCase())
    .map((p) => ({ name: p.name, d: Math.min(...shots.flatMap((s) => p.descs.map((k) => faceDistance(s.desc, k)))) }))
    .sort((a, b) => a.d - b.d)[0];
  const total = state.people.find((p) => p.name.toLowerCase() === name.toLowerCase())?.photos.length || shots.length;
  let msg = `Done. I saved ${shots.length} photo${shots.length === 1 ? "" : "s"} of ${name}` +
    (total > shots.length ? `, ${total} in total` : "") + `. I'll recognise them from now on.`;
  if (shots.length < 3) msg += " Adding more photos later will make recognition more reliable.";
  if (lookalike && lookalike.d < 0.42) msg += ` Note: ${name} looks quite similar to ${lookalike.name}, so I might sometimes mix them up.`;
  say(msg, "ok");
}

function askForName() {
  if (!state.recognition) {
    switchView("people");
    els.personName.focus();
    return say("Type their name on the People page, then press Guided capture.");
  }
  state.pendingName = true;
  show("What's their name?");
  setStatus("What's their name?", "listening");
  speak("What's their name?", { remember: false });
  waitForSpeech().then(() => { sounds.listen(); startListening(); });
}

function cancelGuided() {
  if (state.guided) state.guided.cancelled = true;
}

/* ---------------- photo quality for uploads ---------------- */

// Returns a face crop data URL from an uploaded image, or {error}.
async function faceFromUpload(dataUrl) {
  const img = await loadImage(dataUrl);
  const dets = await faceapi
    .detectAllFaces(img, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 }))
    .withFaceLandmarks();
  if (!dets.length) return { error: "no face" };
  const best = dets.reduce((a, b) => (a.detection.box.area > b.detection.box.area ? a : b));
  const box = best.detection.box;
  return {
    image: cropFace(img, box, img.width, img.height),
    group: dets.length > 1,
    small: box.height < 70,
  };
}

function photoQuality(person) {
  const good = person.photos.filter((p) => !p.noFace).length;
  if (good >= 4) return { label: "Recognition: good", cls: "q-good" };
  if (good >= 2) return { label: "Recognition: OK, more angles help", cls: "q-ok" };
  return { label: "Add more photos", cls: "q-low" };
}
