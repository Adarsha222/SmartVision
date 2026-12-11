/* Smart Vision — assistive camera app.
 * Scene description + OCR: Gemini, through the local server (key stays on the server).
 * Face recognition: face-api.js, entirely in the browser.
 * Voice: Web Speech API (speech recognition + speech synthesis).
 */
"use strict";

// Online version: if the sign-in has expired, go back to the sign-in page.
{
  const plainFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const res = await plainFetch(...args);
    if (res.status === 401 && String(args[0]).startsWith("/api/")) location.href = "/login";
    return res;
  };
}


const $ = (id) => document.getElementById(id);
const els = {
  start: $("start"), startBtn: $("start-btn"),
  video: $("video"), overlay: $("overlay"), camera: $("camera"), cameraMsg: $("camera-msg"),
  status: $("status"), result: $("result"),
  chipFace: $("chip-face"), chipAi: $("chip-ai"),
  btnDescribe: $("btn-describe"), btnRead: $("btn-read"), btnFaces: $("btn-faces"),
  btnMic: $("btn-mic"), micLabel: $("mic-label"),
  btnFind: $("btn-find"), findLabel: $("find-label"),
  guideHud: $("guide-hud"), guideText: $("guide-text"), guideDots: $("guide-dots"),
  handsfree: $("handsfree"), btnRepeat: $("btn-repeat"), btnStop: $("btn-stop"),
  askInput: $("ask-input"), askSend: $("ask-send"),
  voice: $("voice"), voiceTest: $("voice-test"),
  rate: $("rate"), rateOut: $("rate-out"), switchCam: $("switch-cam"),
  addForm: $("add-form"), personName: $("person-name"), personFiles: $("person-files"),
  captureFace: $("capture-face"), addMsg: $("add-msg"), peopleList: $("people-list"), names: $("names"),
};

const state = {
  stream: null,
  facing: "environment",
  faceReady: false,
  matcher: null,
  people: [],          // [{name, photos:[{file,url,mtime,noFace}]}]
  lastText: "",
  busy: false,
  abort: null,
  speaking: false,
  listening: false,
  recognition: null,
  rate: parseFloat(localStorage.getItem("sv-rate") || "1"),
  voice: localStorage.getItem("sv-voice2") || "device:",
};

// The wake word, plus words Chrome often hears instead of "Vision". Found anywhere in the phrase.
const WAKE = /\b(?:(?:hey|hi|ok|okay)\s+)?(?:vision|visions|vision's|division|revision|television|fission|mission|decision|precision|vishan|vijan)\b[,.!?]?\s*/i;
// Short, clear commands that work in hands-free mode even without saying "Vision".
const DIRECT = /^(?:please |can you |could you )?(?:describe|read|who|find|locate|look for|where(?:'s| is| are)|stop|cancel|repeat|help|what'?s in front|what is in front|what do you see|switch camera|faster|slower|remember this|teach my voice|train my voice)/i;
const WAKE_WINDOW_MS = 7000;   // after "Vision" alone, the next phrase counts as a command

/* ======================= Status & speech ======================= */

function setStatus(text, kind = "") {
  els.status.textContent = text;
  els.status.className = "status " + kind;
}

function show(text) {
  els.result.textContent = text;
  if (window.UI) UI.onShow(text);
}

/* ---------- sounds: soft chimes instead of raw beeps ---------- */
let audioCtx;
function actx() {
  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}
function tone(freq, { at = 0, dur = 0.18, vol = 0.1, type = "sine", to = null, attack = 0.012, pan = 0 } = {}) {
  try {
    const c = actx(), t = c.currentTime + at;
    const o = c.createOscillator(), g = c.createGain(), f = c.createBiquadFilter();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur * 0.8);
    f.type = "lowpass"; f.frequency.value = 3200;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    let out = o.connect(f).connect(g);
    if (pan && c.createStereoPanner) { const p = c.createStereoPanner(); p.pan.value = pan; out = out.connect(p); }
    out.connect(c.destination);
    o.start(t); o.stop(t + dur + 0.05);
  } catch { /* audio not available */ }
}
function bell(freq, at = 0, vol = 0.09, dur = 0.6) {
  tone(freq, { at, dur, vol });
  tone(freq * 2, { at, dur: dur * 0.6, vol: vol * 0.25 });
  tone(freq * 3, { at, dur: dur * 0.3, vol: vol * 0.08 });
}
const sounds = {
  start()   { bell(523.25, 0); bell(659.25, 0.12); bell(783.99, 0.24, 0.1, 0.9); },
  listen()  { tone(587, { dur: 0.16, vol: 0.1, to: 880 }); },
  capture() { tone(2400, { dur: 0.04, vol: 0.05, type: "triangle" }); tone(1200, { at: 0.05, dur: 0.06, vol: 0.04, type: "triangle" }); },
  error()   { bell(392, 0, 0.09, 0.4); bell(311.13, 0.16, 0.09, 0.5); },
  saved()   { bell(659.25, 0, 0.08, 0.4); bell(987.77, 0.1, 0.08, 0.7); },
};
// Gentle two-note pulse while waiting for an answer, so silence never feels "broken".
let thinkTimer = null;
function startThinking() {
  stopThinking();
  let i = 0;
  thinkTimer = setInterval(() => tone(i++ % 2 ? 440 : 523.25, { dur: 0.28, vol: 0.03 }), 900);
}
function stopThinking() { clearInterval(thinkTimer); thinkTimer = null; }

/* ---------- voices ---------- */
const NATURAL_VOICES = [
  ["Sulafat", "warm"], ["Achird", "friendly"], ["Kore", "clear"], ["Puck", "upbeat"],
  ["Aoede", "breezy"], ["Leda", "youthful"], ["Charon", "deep"], ["Zephyr", "bright"],
];
const NOVELTY = /compact|novelty|bad news|bells|boing|bubbles|cellos|whisper|zarvox|trinoids|organ|jester|superstar|albert|fred|junior|ralph|kathy|bahh|wobble|good news|hysterical|grandma|grandpa|rocko|shelley|sandy|flo|eddy|reed/i;

function deviceVoices() {
  const score = (v) =>
    (/premium/i.test(v.name) ? 50 : 0) + (/enhanced|natural|neural/i.test(v.name) ? 40 : 0) +
    (/google/i.test(v.name) ? 30 : 0) + (/^(ava|zoe|samantha|allison|evan|nathan|serena|daniel|karen|moira)/i.test(v.name) ? 15 : 0) +
    (/en[-_]US/i.test(v.lang) ? 5 : 0);
  return speechSynthesis.getVoices()
    .filter((v) => /^en/i.test(v.lang) && !NOVELTY.test(v.name))
    .sort((a, b) => score(b) - score(a));
}

/* ---------- speaking ---------- */
let speakId = 0, currentAudio = null;

// Split into chunks: a short first sentence (so speech starts quickly), then ~280-character pieces.
function splitChunks(text) {
  const sentences = text.match(/.+?(?:[.!?]+["')\]]*(?:\s+|$)|$)/gs) || [text];
  const chunks = [];
  let cur = "";
  for (const s of sentences) {
    if (!chunks.length) { cur += s; if (cur.length > 25) { chunks.push(cur.trim()); cur = ""; } continue; }
    if (cur && (cur + s).length > 280) { chunks.push(cur.trim()); cur = s; } else cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.filter(Boolean);
}

function haltAudio() {
  speechSynthesis.cancel();
  if (currentAudio) { currentAudio.pause(); currentAudio.removeAttribute("src"); currentAudio = null; }
}

function speak(text, { remember = true, quick = false } = {}) {
  if (remember) state.lastText = text;
  const id = ++speakId;
  haltAudio();
  if (!text) { stopThinking(); return; }
  state.speaking = true;
  noteSpoken(text);
  if (!els.handsfree.checked) pauseListening();
  let [kind, name] = state.voice.split(":");
  if (kind === "natural" && Date.now() < (state.naturalOffUntil || 0)) { kind = "device"; name = ""; }
  let done;
  if (quick) {
    const url = typeof quickAudio === "function" && quickAudio(text);
    done = url ? playUrl(url, id) : speakDevice(text, kind === "device" ? name : "", id);
  } else {
    done = kind === "natural" ? speakNatural(text, name, id) : speakDevice(text, name, id);
  }
  done.finally(() => {
    if (id !== speakId) return;
    state.speaking = false;
    state.spokeAt = Date.now();
    stopThinking();
    if (els.handsfree.checked) startListening();
  });
}

async function fetchSpeech(text, voice) {
  const res = await fetch("/api/speak", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice }),
    signal: AbortSignal.timeout(9000),
  });
  if (res.status === 429) {
    // Free natural-voice quota used up: use the device voice for a while, without waiting.
    if (!state.naturalOffUntil) show(els.result.textContent + "\n\n(Natural voice limit reached for now, so I'm using the device voice.)");
    state.naturalOffUntil = Date.now() + 10 * 60 * 1000;
    throw new Error("speech quota");
  }
  if (!res.ok) throw new Error("speech " + res.status);
  return URL.createObjectURL(await res.blob());
}

async function speakNatural(text, voice, id) {
  const chunks = text.length <= 600 ? [text] : splitChunks(text);
  const pending = [];
  const get = (i) => (pending[i] ??= fetchSpeech(chunks[i], voice));
  get(0);
  if (chunks.length > 1) get(1);
  for (let i = 0; i < chunks.length; i++) {
    let url;
    try { url = await get(i); }
    catch (err) {
      if (id !== speakId) return;
      console.warn("Natural voice unavailable, using device voice.", err);
      return speakDevice(chunks.slice(i).join(" "), "", id);
    }
    if (id !== speakId) return;
    if (i + 2 < chunks.length) get(i + 2); // keep two chunks ahead
    stopThinking();
    await playUrl(url, id);
    URL.revokeObjectURL(url);
    if (id !== speakId) return;
  }
}

function playUrl(url, id) {
  return new Promise((resolve) => {
    const a = new Audio(url);
    a.playbackRate = state.rate;
    a.preservesPitch = true;
    currentAudio = a;
    a.onended = a.onerror = () => resolve();
    a.onpause = () => { if (id !== speakId) resolve(); };
    a.play().catch(() => resolve());
  });
}

function speakDevice(text, name, id) {
  return new Promise((resolve) => {
    if (id !== speakId) return resolve();
    const voices = deviceVoices();
    const voice = voices.find((v) => v.name === name) || voices[0] || null;
    const parts = splitChunks(text); // Chrome cuts off very long utterances
    parts.forEach((part, i) => {
      const u = new SpeechSynthesisUtterance(part);
      if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = "en-US";
      u.rate = state.rate;
      u.onstart = stopThinking;
      if (i === parts.length - 1) u.onend = u.onerror = () => resolve();
      speechSynthesis.speak(u);
    });
    if (!parts.length) resolve();
  });
}

function stopSpeaking() {
  speakId++;
  haltAudio();
  stopThinking();
  if (state.speaking) state.spokeAt = Date.now();
  state.speaking = false;
  if (state.abort) state.abort.abort();
}

function say(text, kind = "") {
  show(text);
  if (kind === "error") sounds.error();
  speak(text);
  if (kind) setStatus(kind === "error" ? "Problem" : "Done", kind);
}

function populateVoices() {
  const devices = deviceVoices().slice(0, 10);
  const best = devices[0] ? ` (${escapeHtml(devices[0].name)})` : "";
  els.voice.innerHTML =
    `<optgroup label="Instant voices, unlimited (recommended)">` +
    `<option value="device:">Best voice on this device${best}</option>` +
    devices.map((v) => `<option value="device:${escapeHtml(v.name)}">${escapeHtml(v.name)}</option>`).join("") +
    `</optgroup>` +
    `<optgroup label="Natural voices (Gemini, ~30 sentences a day free, slower)">` +
    NATURAL_VOICES.map(([n, d]) => `<option value="natural:${n}">${n}, ${d}</option>`).join("") +
    `</optgroup>`;
  els.voice.value = state.voice;
  if (els.voice.value !== state.voice) els.voice.value = "device:";
}

/* ---------- streamed answers: speak each sentence as soon as it arrives ---------- */

function usingInstantVoice() {
  const [kind] = state.voice.split(":");
  return kind === "device" || Date.now() < (state.naturalOffUntil || 0);
}

function streamSpeech() {
  const id = ++speakId;
  haltAudio();
  state.speaking = true;
  if (!els.handsfree.checked) pauseListening();
  const h = { id, pending: 0, ended: false, buffer: "" };
  const voices = deviceVoices();
  const [, name] = state.voice.split(":");
  const voice = voices.find((v) => v.name === name) || voices[0] || null;
  const finish = () => {
    if (h.id !== speakId || !h.ended || h.pending) return;
    state.speaking = false;
    state.spokeAt = Date.now();
    stopThinking();
    if (els.handsfree.checked) startListening();
  };
  const say1 = (sentence) => {
    if (h.id !== speakId || !sentence.trim()) return;
    noteSpoken(sentence);
    stopThinking();
    const u = new SpeechSynthesisUtterance(sentence.trim());
    if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = "en-US";
    u.rate = state.rate;
    h.pending++;
    u.onend = u.onerror = () => { h.pending--; finish(); };
    speechSynthesis.speak(u);
  };
  h.push = (piece) => {
    h.buffer += piece;
    let m;
    // a sentence ends with . ! ? (then a space) or a line break
    while ((m = h.buffer.match(/^([\s\S]+?(?:[.!?]+["')\]]*(?=\s)|\n))\s*/))) {
      say1(m[1]);
      h.buffer = h.buffer.slice(m[0].length);
    }
  };
  h.end = () => { say1(h.buffer); h.buffer = ""; h.ended = true; finish(); };
  return h;
}

function testVoice() {
  const [kind, name] = state.voice.split(":");
  speak(kind === "natural"
    ? `Hi, I'm ${name}. I'll describe what's around you and read things out for you.`
    : "Hi, this is your device voice. It works instantly, even offline.", { remember: false });
}

/* ======================= Camera ======================= */

async function startCamera() {
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: state.facing }, width: { ideal: 1280 }, height: { ideal: 960 } },
      audio: false,
    });
    els.video.srcObject = state.stream;
    await els.video.play();
    const settings = state.stream.getVideoTracks()[0].getSettings();
    // Laptop webcams report "user" or nothing; mirror those so the preview feels natural.
    state.mirror = settings.facingMode ? settings.facingMode === "user" : true;
    els.camera.classList.toggle("mirror", state.mirror);
    els.cameraMsg.hidden = true;
    return true;
  } catch (err) {
    els.cameraMsg.hidden = false;
    els.cameraMsg.textContent = "Camera not available";
    say("I can't open the camera. Please allow camera access in the browser and reload the page.", "error");
    console.error(err);
    return false;
  }
}

async function switchCamera() {
  state.facing = state.facing === "environment" ? "user" : "environment";
  if (await startCamera()) speak(state.facing === "user" ? "Front camera." : "Back camera.", { remember: false });
}

function cameraReady() {
  if (!els.video.videoWidth) {
    say("The camera isn't ready yet.", "error");
    return false;
  }
  return true;
}

// One camera frame on a canvas. flip: mirror front-camera photos so Gemini's left/right
// match the user's left/right.
function frameCanvas(maxDim = 1024, flip = false) {
  const v = els.video;
  const scale = Math.min(1, maxDim / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(v.videoWidth * scale);
  c.height = Math.round(v.videoHeight * scale);
  const ctx = c.getContext("2d");
  if (flip) { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(v, 0, 0, c.width, c.height);
  return c;
}

// Brightness (0-255) and sharpness (variance of the Laplacian) of a frame, measured small.
function frameQuality(canvas) {
  const n = 160, h = Math.round(n * canvas.height / canvas.width);
  const c = document.createElement("canvas");
  c.width = n; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, n, h);
  const px = ctx.getImageData(0, 0, n, h).data, g = new Float32Array(n * h);
  let light = 0;
  for (let i = 0; i < g.length; i++) { g[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]; light += g[i]; }
  let sum = 0, sq = 0, count = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < n - 1; x++) {
      const i = y * n + x, lap = g[i - 1] + g[i + 1] + g[i - n] + g[i + n] - 4 * g[i];
      sum += lap; sq += lap * lap; count++;
    }
  return { light: light / g.length, sharp: sq / count - (sum / count) ** 2 };
}

// Take a few frames ~0.1 s apart and keep the sharpest (camera shake and focus hunting
// make single frames blurry, which hurts reading most). Also reports a very dark scene.
async function captureBest(task) {
  const read = task === "read";
  const frames = read ? 3 : 2;
  const maxDim = read ? 1600 : 1024, quality = read ? 0.85 : 0.8, flip = !read && !!state.mirror;
  let best = null;
  for (let i = 0; i < frames; i++) {
    if (i) await new Promise((r) => setTimeout(r, 110));
    const c = frameCanvas(maxDim, flip);
    const q = frameQuality(c);
    if (!best || q.sharp > best.sharp) best = { canvas: c, ...q };
  }
  flashCamera();
  return { image: best.canvas.toDataURL("image/jpeg", quality), dark: best.light < 45 };
}

function flashCamera() {
  els.camera.classList.remove("flash"); void els.camera.offsetWidth; els.camera.classList.add("flash");
}

function captureFrame(maxDim = 1024, quality = 0.8, flip = false) {
  const c = frameCanvas(maxDim, flip);
  flashCamera();
  return c.toDataURL("image/jpeg", quality);
}

/* ======================= Gemini tasks ======================= */

async function callServer(task, extra = {}) {
  if (state.abort) state.abort.abort();
  state.abort = new AbortController();
  const res = await fetch(`/api/${task}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Reading needs detail for small print; other tasks are faster with a smaller photo.
    body: JSON.stringify({ image: extra.image || (task === "read" ? captureFrame(1600, 0.85) : captureFrame(1024, 0.8, !!state.mirror)), ...extra }),
    signal: state.abort.signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Server error ${res.status}`);
  return data.text;
}

// Streams an answer from the server; calls onText(fullTextSoFar, newPiece) as it arrives.
async function streamServer(task, extra, onText) {
  if (state.abort) state.abort.abort();
  state.abort = new AbortController();
  const res = await fetch(`/api/${task}/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image: extra.image || (task === "read" ? captureFrame(1600, 0.85) : captureFrame(1024, 0.8, !!state.mirror)), ...extra }),
    signal: state.abort.signal,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Server error ${res.status}`);
  }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let text = "", pending = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += dec.decode(value, { stream: true });
    let nl;
    while ((nl = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, nl); pending = pending.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(msg.error);
      text += msg.t;
      onText(text, msg.t);
    }
  }
  if (!text.trim()) throw new Error("empty answer");
  return text.trim();
}

// Get an answer and speak it: sentence by sentence while streaming (instant voice),
// or all at once (natural voice, one request to save its small daily quota).
async function answer(task, extra = {}) {
  const shot = await captureBest(task);
  const note = shot.dark ? "It's quite dark here, so I may miss things. " : "";
  const request = { ...extra, image: shot.image };
  if (task === "ask") request.history = recentConversation();   // follow-up questions
  let full;
  if (usingInstantVoice()) {
    const h = streamSpeech();
    if (note) h.push(note);
    try {
      full = await streamServer(task, request, (text, piece) => { show(note + text); h.push(piece); });
    } catch (err) {
      if (h.id === speakId) { h.ended = true; speakId++; haltAudio(); state.speaking = false; }
      throw err;
    }
    h.end();
    state.lastText = note + full;
    show(note + full);
    setStatus("Done", "ok");
  } else {
    full = await callServer(task, request);
    say(note + full);
    setStatus("Done", "ok");
  }
  rememberExchange(task, extra.question, full);
}

/* ---------- conversation memory, so follow-up questions work ---------- */

const CONVO_MINUTES = 3;
function rememberExchange(task, question, reply) {
  const q = task === "ask" ? question : task === "read" ? "Read the text in view." : "Describe what's in front of me.";
  state.convo = [...(state.convo || []), { q, a: reply.slice(0, 700), t: Date.now() }].slice(-2);
}
function recentConversation() {
  const since = Date.now() - CONVO_MINUTES * 60 * 1000;
  return (state.convo || []).filter((c) => c.t > since).slice(-2).map(({ q, a }) => ({ q, a }));
}

async function runTask(label, fn) {
  if (!cameraReady()) return;
  if (state.guided) return speak("I'm saving a face right now. Say stop to finish first.", { remember: false });
  stopFind(false);
  stopSpeaking();
  state.busy = true;
  setButtons(false);
  setStatus(label, "busy");
  sounds.capture();
  startThinking();
  try {
    await fn();
  } catch (err) {
    if (err.name === "AbortError") return;
    console.error(err);
    const offline = /Failed to fetch|NetworkError/i.test(err.message);
    say(offline
      ? "I can't reach the Smart Vision server. Make sure it is running."
      : "Sorry, something went wrong. " + friendlyError(err.message), "error");
  } finally {
    state.busy = false;
    setButtons(true);
  }
}

function friendlyError(msg) {
  if (/429|quota|RESOURCE_EXHAUSTED/i.test(msg)) return "The free Gemini limit has been reached. Please wait a minute and try again.";
  if (/API key|401|403|PERMISSION/i.test(msg)) return "The Gemini API key was rejected.";
  if (/timed out|timeout/i.test(msg)) return "The request took too long. Please try again.";
  return "Please try again.";
}

function setButtons(enabled) {
  [els.btnDescribe, els.btnRead, els.btnFaces].forEach((b) => (b.disabled = !enabled));
}

function describeScene() {
  return runTask("Looking…", async () => {
    const faces = await recognizeQuietly();
    await answer("describe", { people: faces });
  });
}

function readText() {
  return runTask("Reading…", async () => {
    await answer("read");
  });
}

function askQuestion(question) {
  question = question.trim();
  if (!question) return;
  return runTask("Thinking…", async () => {
    const faces = await recognizeQuietly();
    await answer("ask", { question, people: faces });
  });
}

/* ======================= Face recognition ======================= */

const descKey = (p) => `sv-desc:${p.url}:${p.mtime}`;

async function loadFaceModels() {
  try {
    await faceapi.tf.ready();
    await Promise.all([
      faceapi.nets.ssdMobilenetv1.loadFromUri("vendor/models"),
      faceapi.nets.faceLandmark68Net.loadFromUri("vendor/models"),
      faceapi.nets.faceRecognitionNet.loadFromUri("vendor/models"),
    ]);
    state.faceReady = true;
    faceapi.nets.faceExpressionNet.loadFromUri("vendor/models")
      .then(async () => {
        state.expressionsReady = true;
        // Warm-up: the first detection compiles the GPU shaders, so do it now, not on the first click.
        const c = document.createElement("canvas"); c.width = c.height = 160;
        await faceapi.detectAllFaces(c).withFaceLandmarks().withFaceExpressions().withFaceDescriptors().catch(() => {});
      })
      .catch((err) => console.warn("Expressions unavailable", err));
    await refreshPeople();
  } catch (err) {
    console.error(err);
    setChip(els.chipFace, "Faces: unavailable", "bad");
  }
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

async function descriptorFor(photo) {
  const key = descKey(photo);
  const cached = localStorage.getItem(key);
  if (cached !== null) return cached === "none" ? null : new Float32Array(JSON.parse(cached));
  const img = await loadImage(photo.url);
  const det = await faceapi
    .detectSingleFace(img, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.4 }))
    .withFaceLandmarks()
    .withFaceDescriptor();
  const d = det ? det.descriptor : null;
  try { localStorage.setItem(key, d ? JSON.stringify(Array.from(d)) : "none"); } catch { /* storage full */ }
  return d;
}

async function refreshPeople() {
  try {
    state.people = await (await fetch("/api/faces")).json();
  } catch {
    state.people = [];
  }
  if (state.faceReady) {
    setChip(els.chipFace, "Faces: learning…");
    for (const person of state.people) {
      for (const photo of person.photos) {
        photo.desc = await descriptorFor(photo).catch(() => null);
        photo.noFace = !photo.desc;
      }
    }
    buildKnown(state.people);
    const n = state.known.length;
    setChip(els.chipFace, `Faces: ${n} ${n === 1 ? "person" : "people"}`, "ok");
  }
  renderPeople();
}

function listJoin(items) {
  if (items.length <= 1) return items.join("");
  return items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}

let clearBoxesTimer;
function drawBoxes(people) {
  const c = els.overlay, v = els.video;
  const dpr = window.devicePixelRatio || 1;
  c.width = c.clientWidth * dpr; c.height = c.clientHeight * dpr;
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  // match object-fit: cover
  const scale = Math.max(c.width / v.videoWidth, c.height / v.videoHeight);
  const ox = (c.width - v.videoWidth * scale) / 2, oy = (c.height - v.videoHeight * scale) / 2;
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  ctx.lineWidth = 3 * dpr;
  ctx.font = `600 ${15 * dpr}px system-ui, sans-serif`;
  for (const p of people) {
    let x = p.box.x * scale + ox;
    const y = p.box.y * scale + oy, w = p.box.width * scale, h = p.box.height * scale;
    if (state.mirror) x = c.width - x - w;
    const color = p.name ? accent : "#f5b83d";
    ctx.strokeStyle = color;
    ctx.beginPath(); ctx.roundRect(x, y, w, h, 10 * dpr); ctx.stroke();
    const label = p.name ? `${p.name} ${p.confidence}%` : "Unknown";
    const tw = ctx.measureText(label).width + 14 * dpr;
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.roundRect(x, y - 26 * dpr, tw, 24 * dpr, 6 * dpr); ctx.fill();
    ctx.fillStyle = "#0b0b0b";
    ctx.fillText(label, x + 7 * dpr, y - 9 * dpr);
  }
  clearTimeout(clearBoxesTimer);
  clearBoxesTimer = setTimeout(() => ctx.clearRect(0, 0, c.width, c.height), 8000);
}

/* ---------- adding people ---------- */

function cropFace(source, box, sw, sh) {
  const m = 0.45; // margin around the face
  const x = Math.max(0, box.x - box.width * m), y = Math.max(0, box.y - box.height * m);
  const w = Math.min(sw - x, box.width * (1 + 2 * m)), h = Math.min(sh - y, box.height * (1 + 2 * m));
  const scale = Math.min(1, 600 / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  c.getContext("2d").drawImage(source, x, y, w, h, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.9);
}

async function uploadFace(name, dataUrl) {
  const res = await fetch("/api/faces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, image: dataUrl }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not save photo");
  return data.name;
}

function fileToDataUrl(file, maxDim = 1200) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.9));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`${file.name} is not a readable image`)); };
    img.src = url;
  });
}

function formMsg(text, error = false) {
  els.addMsg.textContent = text;
  els.addMsg.classList.toggle("error", error);
}

async function handleUpload() {
  const name = els.personName.value.trim();
  const files = [...els.personFiles.files];
  els.personFiles.value = "";
  if (!name) { formMsg("Type the person's name first.", true); els.personName.focus(); return; }
  if (!files.length) return;
  if (!state.faceReady) { formMsg("Face recognition is still loading. Try again in a moment.", true); return; }
  let ok = 0;
  const noFace = [], group = [], small = [];
  for (const [i, file] of files.entries()) {
    formMsg(`Checking photo ${i + 1} of ${files.length}…`);
    try {
      const r = await faceFromUpload(await fileToDataUrl(file, 1600));
      if (r.error) { noFace.push(file.name); continue; }
      if (r.group) group.push(file.name);
      if (r.small) small.push(file.name);
      await uploadFace(name, r.image);
      ok++;
    } catch (err) { noFace.push(file.name); }
  }
  formMsg("Learning faces…");
  await refreshPeople();
  const person = state.people.find((p) => p.name.toLowerCase() === name.toLowerCase());
  const notes = [];
  if (noFace.length) notes.push(`${noFace.length} skipped (no clear face)`);
  if (group.length) notes.push(`${group.length} had several faces, so I kept the largest`);
  if (small.length) notes.push(`${small.length} ${small.length === 1 ? "is" : "are"} small or low quality`);
  formMsg(`Added ${ok} photo${ok === 1 ? "" : "s"} of ${person?.name || name}.` + (notes.length ? " " + notes.join("; ") + "." : ""),
    !ok || noFace.length > 0);
}

async function deletePhoto(name, file) {
  if (!confirm(file ? "Delete this photo?" : `Remove ${name} and all their photos?`)) return;
  const res = await fetch(`/api/faces/${encodeURIComponent(name)}${file ? "/" + encodeURIComponent(file) : ""}`, { method: "DELETE", headers: peopleHeaders() });
  if (res.status === 403) { lockPeople(); showLock(); return; }
  await refreshPeople();
  formMsg(file ? "Photo deleted." : `${name} removed.`);
}

function renderPeople() {
  if (!state.peopleToken) { els.names.innerHTML = ""; els.peopleList.innerHTML = ""; return; }   // locked: show nothing
  els.names.innerHTML = state.people.map((p) => `<option value="${escapeHtml(p.name)}">`).join("");
  if (!state.people.length) {
    els.peopleList.innerHTML = `<div class="empty">No one added yet. Type a name above and press Guided capture, or upload photos. You can also say “Remember this person” on the Assist page.</div>`;
    return;
  }
  els.peopleList.innerHTML = state.people.map((p) => `
    <div class="card person">
      <div class="person-head">
        <h3>${escapeHtml(p.name)}</h3>
        <span class="count">${p.photos.length} photo${p.photos.length === 1 ? "" : "s"}</span>
        <span class="quality ${photoQuality(p).cls}">${photoQuality(p).label}</span>
        <button class="del" data-name="${escapeHtml(p.name)}" aria-label="Remove ${escapeHtml(p.name)}">Remove</button>
      </div>
      <div class="thumbs">
        ${p.photos.map((ph) => `
          <div class="thumb${ph.noFace ? " noface" : ""}">
            <img src="${ph.url}" alt="Photo of ${escapeHtml(p.name)}${ph.noFace ? " (no face found)" : ""}" loading="lazy">
            <button data-name="${escapeHtml(p.name)}" data-file="${escapeHtml(ph.file)}" aria-label="Delete this photo">×</button>
          </div>`).join("")}
      </div>
    </div>`).join("");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ======================= Voice commands ======================= */

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

/* ---------- echo filter: in hands-free the mic stays open, so ignore our own voice ---------- */

const words = (t) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
function noteSpoken(text) {
  const now = Date.now();
  state.spoken = [...(state.spoken || []).filter((s) => now - s.t < 20000), { w: new Set(words(text)), t: now }];
}
// Heard text is an echo if it arrives during or just after speech and most words match what we said.
function isEcho(text) {
  if (Date.now() - (state.spokeAt || 0) > 2500) return false;
  const heard = words(text);
  if (!heard.length) return true;
  const said = new Set((state.spoken || []).flatMap((s) => [...s.w]));
  return heard.filter((w) => said.has(w)).length / heard.length >= 0.6;
}

function setupRecognition() {
  if (!SR) {
    els.micLabel.textContent = "Voice not supported";
    els.btnMic.disabled = true;
    els.handsfree.disabled = true;
    return;
  }
  const r = new SR();
  r.lang = "en-US";
  r.interimResults = true;
  r.maxAlternatives = 3;   // Chrome's other guesses help catch a misheard "Vision"
  // Note: don't set r.phrases (speech hints). Chrome's online recognizer rejects them with
  // "phrases-not-supported" and the listening session dies immediately.
  let finalText = "";

  r.onstart = () => {
    state.starting = false;
    clearTimeout(micWatchdog);
    state.listening = true;
    state.sessionAt = Date.now();
    finalText = "";
    els.btnMic.classList.add("on");
    els.micLabel.textContent = els.handsfree.checked ? "Hands-free: listening" : "Listening…";
    // Hands-free restarts happen silently; only announce the first start so the screen doesn't flicker.
    if (!els.handsfree.checked) setStatus("Listening…", "listening");
    else if (!state.hfShown) { state.hfShown = true; setStatus("Listening for “Vision…”", "listening"); }
  };
  r.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      if (res.isFinal) {
        // Prefer whichever of Chrome's guesses contains the wake word.
        const alts = Array.from({ length: res.length }, (_, k) => res[k].transcript.trim()).filter(Boolean);
        if (!alts.length) continue;
        const t = (els.handsfree.checked && alts.find((a) => findWake(a))) || alts[0];
        state.heardAlts = [t, ...alts.filter((a) => a !== t)];
        finalText = t;
        handleSpeech(t);
      } else interim += res[0].transcript;
    }
    if (interim) {
      if (window.UI) UI.onHearing(interim.trim());
      if (els.handsfree.checked) { if (!state.busy && !state.speaking) setStatus(`Hearing: “${interim.trim()}”`, "listening"); }
      else els.result.textContent = "“" + interim + "”";
    }
  };
  r.onerror = (e) => {
    console.warn("Speech recognition error:", e.error);
    if (e.error === "aborted") return;                       // we stopped it on purpose
    if (e.error === "no-speech") {
      if (!els.handsfree.checked) {
        setStatus("Didn't hear anything");
        show("I didn't hear anything. Press Space and try again.");
        speak("I didn't hear anything. Press space and try again.", { remember: false });
      }
      return;
    }
    micProblem(e.error);
  };
  r.onend = () => {
    state.listening = false;
    state.starting = false;
    if (els.handsfree.checked) {
      // Chrome ends sessions on its own (silence, ~1 minute limit). Reconnect at once, keeping the
      // screen steady. If sessions keep dying instantly, back off and finally explain.
      const lasted = Date.now() - (state.sessionAt || 0);
      state.fastEnds = lasted < 1500 ? (state.fastEnds || 0) + 1 : 0;
      if (state.fastEnds >= 8) {
        state.fastEnds = 0;
        return micProblem("keeps-stopping");
      }
      const delay = state.fastEnds ? Math.min(250 * 2 ** state.fastEnds, 4000) : 0;
      clearTimeout(state.restartTimer);
      state.restartTimer = setTimeout(startListening, delay);
      return;
    }
    state.hfShown = false;
    if (state.pendingFind || state.pendingName)
      setTimeout(() => { if (!state.listening && !state.speaking) { state.pendingFind = false; state.pendingName = false; } }, 400);
    els.btnMic.classList.remove("on");
    els.micLabel.textContent = "Speak a command";
    if (!state.busy && els.status.classList.contains("listening")) setStatus("Ready");
  };
  state.recognition = r;
}

let micWatchdog;
function startListening() {
  const r = state.recognition;
  if (!r || state.listening || state.starting) return;
  if (state.speaking && !els.handsfree.checked) return;   // hands-free keeps listening while speaking
  r.continuous = els.handsfree.checked;
  state.starting = true;
  // If Chrome never confirms that listening started, reset and say so instead of failing silently.
  clearTimeout(micWatchdog);
  micWatchdog = setTimeout(() => {
    if (!state.starting) return;
    state.starting = false;
    try { r.abort(); } catch { /* not running */ }
    micProblem("start");
  }, 4000);
  try {
    r.start();
  } catch {
    // Chrome still thinks the previous session is running: reset it and try once more.
    try { r.abort(); } catch { /* not running */ }
    setTimeout(() => {
      try { r.start(); }
      catch { state.starting = false; clearTimeout(micWatchdog); micProblem("start"); }
    }, 300);
  }
}

// Explain every way the microphone can fail, out loud and on screen.
function micProblem(kind) {
  const messages = {
    "not-allowed": "Microphone access is blocked. Click the camera icon in Chrome's address bar and allow the microphone, then reload the page.",
    "service-not-allowed": "Microphone access is blocked. Click the camera icon in Chrome's address bar and allow the microphone, then reload the page.",
    "audio-capture": "I can't hear the microphone. Check that a microphone is connected and that no other app, like Zoom, is using it. Also check that Chrome is allowed in System Settings, Privacy and Security, Microphone.",
    "network": "Voice recognition can't reach Google's speech service, so check the internet connection. You can still use the buttons and the keyboard.",
    "language-not-supported": "Voice recognition doesn't support this language setting in this browser.",
    "start": "The microphone didn't start. Please try again. If it keeps happening, reload the page.",
    "keeps-stopping": "Hands-free keeps getting cut off by the browser, so I've turned it off. Close other tabs that use the microphone, then turn it on again, or press Space to talk.",
  };
  // Problems that won't fix themselves: stop hands-free so it doesn't loop on the same error.
  if (kind !== "start") { els.handsfree.checked = false; state.hfShown = false; clearTimeout(state.restartTimer); }
  els.btnMic.classList.remove("on");
  els.micLabel.textContent = "Speak a command";
  say(messages[kind] || `Voice recognition stopped (${kind}). Please try again.`, "error");
}

function pauseListening() {
  if (state.recognition && state.listening) state.recognition.abort();
}

function toggleMic() {
  if (!state.recognition) {
    return say("Voice commands need Google Chrome or Microsoft Edge. You can still use the buttons and the keyboard.");
  }
  // Pressing again while listening finishes listening and uses what was said (stop, not cancel).
  if (state.listening) { try { state.recognition.stop(); } catch { /* already stopping */ } return; }
  if (state.starting) return;
  stopSpeaking();
  sounds.listen();
  startListening();
}

function setHandsfree(on, announce = true) {
  els.handsfree.checked = on;
  if (on) {
    state.fastEnds = 0;
    startListening();   // the mic opens straight away; its own announcement is filtered out
    if (announce) speak("Hands-free on. Say Vision, followed by a command.", { remember: false });
  } else {
    clearTimeout(state.restartTimer);
    state.hfShown = false;
    pauseListening();
    els.btnMic.classList.remove("on");
    els.micLabel.textContent = "Speak a command";
    if (announce) speak("Hands-free off.", { remember: false });
    setStatus("Ready");
  }
}

function handleSpeech(raw) {
  let text = raw.trim();
  if (els.handsfree.checked) {
    const bare = text.toLowerCase().replace(WAKE, "").replace(/[.!?,]/g, "").trim();
    if (state.speaking) {
      // While talking, only "stop" (or "Vision, stop") interrupts; everything else is probably its own voice.
      if (/^(stop|cancel|quiet|be quiet|shut up|enough|okay stop|ok stop)$/.test(bare)) { stopSpeaking(); stopFind(false); setStatus("Stopped"); }
      return;
    }
    // Our own voice can echo back. But when a short answer is expected ("yes", a name, letters),
    // it may share words with the question ("Say yes…"), so let short replies through.
    const expecting = state.pendingName || state.pendingFind || state.pendingConfirm;
    if (isEcho(text) && !(expecting && text.split(/\s+/).length <= 3) && !spelledName(text)) return;
    const awaitingAnswer = state.pendingName || state.pendingFind || state.pendingConfirm;  // "What's their name?" etc.
    const inWakeWindow = Date.now() < (state.wakeUntil || 0);
    const m = findWake(text);
    if (m) {
      text = text.slice(m.index + m.length).trim();                   // the command comes after "Vision"
      if (!text) {
        state.wakeUntil = Date.now() + WAKE_WINDOW_MS;               // "Vision" … pause … "describe"
        sounds.listen();
        setStatus("Yes? Say a command", "listening");
        return;
      }
    } else if (!awaitingAnswer && !inWakeWindow && !(DIRECT.test(text) && text.split(/\s+/).length <= 6)) {
      setStatus(`Heard “${text}”. Start with “Vision” for questions.`, "listening");
      return;                                                         // ordinary conversation: ignore
    }
    state.wakeUntil = 0;
  } else {
    pauseListening();
  }
  show("“" + raw + "”");
  if (window.UI) UI.onHeard(raw);
  try {
    if (state.pendingConfirm && handleConfirm(text)) return;
    if (state.pendingName) {
      state.pendingName = false;
      if (/^(stop|cancel|never ?mind|nothing)\b/i.test(text.trim())) return stopSpeaking(), setStatus("Ready");
      return chooseName(heardVariants(text, (t) => t.replace(/^(?:(?:his|her|their) name is|it'?s|this is|call (?:him|her|them))\s+/i, "")));
    }
    if (state.pendingFind) {
      state.pendingFind = false;
      if (/^(stop|cancel|never ?mind|nothing)\b/i.test(text.trim())) return stopSpeaking(), setStatus("Ready");
      return startFind(...findTargets(heardVariants(text, (t) => t)));
    }
    runCommand(text);
  } finally {
    state.heardAlts = null;          // Chrome's guesses belong to this phrase only
  }
}

function runCommand(raw) {
  const t = raw.toLowerCase().replace(/[’']/g, "'").replace(/[.!?]+$/, "").trim();
  let m;

  if (/^(stop|quiet|silence|shut up|cancel|enough|done|finish)\b/.test(t) && !/listening/.test(t)) {
    if (state.guided) return cancelGuided();
    if (finder.active) return stopFind();
    return stopSpeaking(), setStatus("Stopped");
  }
  if (/\b(stop|turn off|disable) (listening|hands.?free)\b|hands.?free off/.test(t)) return setHandsfree(false);
  if (/\b(start|turn on|enable) (listening|hands.?free)\b|hands.?free on/.test(t)) return setHandsfree(true);
  if (/\b(teach|train|learn) (my |your )?(voice|wake word)\b/.test(t)) return trainWake();
  if (/\b(help|what can you do|commands)\b/.test(t)) return say(HELP_TEXT);
  if (/\b(repeat|say (that|it) again|again|what did you say)\b/.test(t)) return speak(state.lastText || "Nothing to repeat yet.");
  if (/\b(switch|flip|change|other) camera\b/.test(t)) return switchCamera();
  if (/\b(faster|speed up)\b/.test(t)) return changeRate(+0.2);
  if (/\b(slower|slow down)\b/.test(t)) return changeRate(-0.2);
  if (/^(?:remember|save|add|learn)\s+(?:this (?:person|face|guy|girl|man|woman)|them|him|her|this|that person|me)$/.test(t) ||
      /^(?:remember|save|learn) (?:a )?(?:new )?(?:person|face)$/.test(t)) {
    return askForName();
  }
  const nameOf = (s) => (s.match(/\b(?:remember|save|add|learn)\s+(?:this\s+(?:person|face)\s+|me\s+|him\s+|her\s+|them\s+)?as\s+(.+)/) ||
    s.match(/^this is\s+(.+)/) || s.match(/^(?:remember|save)\s+(?!this\b|that\b)(.+)/) || [])[1];
  if (nameOf(t)) return chooseName(heardVariants(t, nameOf));
  const FIND_RE = /^(?:can you |could you |please |help me )*(?:find|locate|look for|search for|where(?:'s| is| are)|where did i (?:put|leave))\s+(?:my |the |a |an |our )?(.+?)(?:\s+(?:is|are|go))?$/;
  if ((m = t.match(FIND_RE)) && !/^(this|that|it|here|there|i|we|me)$/.test(m[1])) {
    return startFind(...findTargets(heardVariants(t, (s) => (s.match(FIND_RE) || [])[1])));
  }
  if (/\b(read|text|written|writing|what does (it|this|that) say|ocr|label|sign says)\b/.test(t)) return readText();
  if (/\b(who|whom|whose face|faces?|recogni[sz]e|anyone|anybody|someone|somebody)\b/.test(t) && !/\bhow many\b/.test(t)) return recognizeFaces();
  if (/\b(describe|scene|around me|surrounding|in front|what do you see|what can you see|look|where am i|what'?s (here|there|this))\b/.test(t)) return describeScene();
  if (t.split(/\s+/).length >= 2) return askQuestion(raw);
  say(`I heard “${raw}”, but I'm not sure what to do. Say help to hear the commands.`);
}

const HELP_TEXT =
  "You can say: describe, to hear what's in front of you. Read this, to read text. Who is here, to recognise people. " +
  "Remember this person as, followed by a name, to save a face. Or ask any question, like, is the door open. " +
  "Say repeat, stop, faster or slower to control my voice.";

function titleCase(s) {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

function changeRate(delta) {
  state.rate = Math.min(1.8, Math.max(0.6, Math.round((state.rate + delta) * 10) / 10));
  els.rate.value = state.rate;
  els.rateOut.textContent = state.rate.toFixed(1) + "×";
  localStorage.setItem("sv-rate", state.rate);
  speak(delta > 0 ? "Faster." : "Slower.", { remember: false });
}

// The same part of the phrase (a name, an object…) as read from each of Chrome's guesses,
// with the main reading first. `extract` pulls the part out of a lower-cased phrase.
function heardVariants(primary, extract) {
  const norm = (s) => {
    const w = findWake(s);
    if (w) s = s.slice(w.index + w.length);
    return s.toLowerCase().replace(/[’']/g, "'").replace(/[.!?]+$/, "").trim();
  };
  const out = [extract(norm(primary))];
  for (const a of (state.heardAlts || []).slice(1)) out.push(extract(norm(a)));
  return [...new Set(out.filter(Boolean))];
}

// [best guess, other likely objects] for startFind.
function findTargets(heard) {
  const c = objectCandidates(heard);
  return [c[0] || heard[0], c.slice(1)];
}

function findButton() {
  if (finder.active) return stopFind();
  const typed = els.askInput.value.trim();
  if (typed) { els.askInput.value = ""; return startFind(typed); }
  if (!state.recognition) {
    els.askInput.focus();
    return say("Type what you want to find in the question box, then press Find object.");
  }
  state.pendingFind = true;
  show("What should I find? For example: my keys, the remote, a blue mug.");
  setStatus("What should I find?", "listening");
  speak("What should I find?", { remember: false });
  // listen right after the question has been spoken
  const wait = setInterval(() => {
    if (!state.speaking) { clearInterval(wait); sounds.listen(); startListening(); }
  }, 100);
}

/* ======================= UI wiring ======================= */

function switchView(view) {
  if (view !== "people" && state.peopleToken) lockPeople();   // leaving People locks it again
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === view)));
  document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== "view-" + view));
  if (view === "people" && !state.peopleToken) showLock();
}

/* ---------- People PIN lock (checked by the server; the token lives only in memory) ---------- */

async function showLock(mode = "unlock") {
  state.lockMode = mode;
  const $ = (id) => document.getElementById(id);
  $("people-lock").hidden = false;
  $("people-content").hidden = true;
  $("lock-msg").textContent = "";
  $("lock-msg").classList.remove("error");
  $("lock-pin").value = "";
  if (mode === "change") {
    $("lock-title").textContent = "Choose a new PIN";
    $("lock-text").textContent = "4 to 8 digits.";
    $("lock-submit").textContent = "Save PIN";
  } else {
    let set = true;
    try { set = (await (await fetch("/api/people/lock")).json()).set; } catch { /* assume set */ }
    $("lock-title").textContent = set ? "People is private" : "Protect People with a PIN";
    $("lock-text").textContent = set
      ? "Enter your PIN to see and manage saved faces. Recognition keeps working while this is locked."
      : "Choose a PIN of 4 to 8 digits. You'll need it to see or delete saved faces.";
    $("lock-submit").textContent = set ? "Unlock" : "Set PIN";
  }
  setTimeout(() => $("lock-pin").focus(), 50);
}

async function submitLock(e) {
  e.preventDefault();
  const $ = (id) => document.getElementById(id);
  const pin = $("lock-pin").value.trim();
  const msg = (t, bad = true) => { $("lock-msg").textContent = t; $("lock-msg").classList.toggle("error", bad); };
  if (!/^\d{4,8}$/.test(pin)) return msg("Enter 4 to 8 digits.");
  try {
    if (state.lockMode === "change") {
      const r = await fetch("/api/people/pin", { method: "POST", headers: peopleHeaders(), body: JSON.stringify({ pin }) });
      if (r.status === 403) return lockPeople(), showLock();
      if (!r.ok) return msg((await r.json()).error || "Couldn't save the PIN.");
      openPeople();
      return formMsg("PIN changed.");
    }
    const r = await fetch("/api/people/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { $("lock-pin").value = ""; sounds.error(); return msg(data.error || "Wrong PIN."); }
    state.peopleToken = data.token;
    openPeople();
  } catch {
    msg("Can't reach the Smart Vision server.");
  }
}

function openPeople() {
  document.getElementById("people-lock").hidden = true;
  document.getElementById("people-content").hidden = false;
  renderPeople();
  clearTimeout(state.lockTimer);
  state.lockTimer = setTimeout(() => { lockPeople(); if (!document.getElementById("view-people").hidden) showLock(); }, 10 * 60 * 1000);
}

function lockPeople() {
  if (state.peopleToken) fetch("/api/people/lock", { method: "POST", headers: peopleHeaders(), body: "{}" }).catch(() => {});
  state.peopleToken = null;
  clearTimeout(state.lockTimer);
  document.getElementById("people-content").hidden = true;
  renderPeople();                       // clears names and photos from the page
}

const peopleHeaders = () => ({ "Content-Type": "application/json", "X-People-Token": state.peopleToken || "" });

function setChip(chip, text, kind = "") {
  chip.lastChild.textContent = text;
  chip.className = "chip " + kind;
}

async function checkServer() {
  try {
    const s = await (await fetch("/api/status")).json();
    document.getElementById("online-note").hidden = !s.online;
    setChip(els.chipAi, s.gemini ? "AI: ready" : "AI: no key", s.gemini ? "ok" : "bad");
  } catch {
    setChip(els.chipAi, "AI: server offline", "bad");
  }
}

async function start() {
  els.start.hidden = true;
  sounds.start();
  const camOk = await startCamera();
  if (camOk) speak("Smart Vision is ready. Press space and say a command, or say help.", { remember: false });
  els.btnMic.focus();
}

function bind() {
  els.startBtn.addEventListener("click", start);
  els.btnDescribe.addEventListener("click", describeScene);
  els.btnRead.addEventListener("click", readText);
  els.btnFaces.addEventListener("click", () => recognizeFaces());
  els.btnMic.addEventListener("click", toggleMic);
  els.btnRepeat.addEventListener("click", () => speak(state.lastText || "Nothing to repeat yet."));
  els.btnStop.addEventListener("click", () => {
    if (state.guided) return cancelGuided();
    if (finder.active) return stopFind();
    stopSpeaking(); setStatus("Stopped");
  });
  els.btnFind.addEventListener("click", findButton);
  els.switchCam.addEventListener("click", switchCamera);
  els.handsfree.addEventListener("change", () => setHandsfree(els.handsfree.checked));
  els.askSend.addEventListener("click", () => {
    if (els.askInput.value.trim() && window.UI) UI.onHeard(els.askInput.value.trim());
    askQuestion(els.askInput.value);
    els.askInput.value = "";
  });
  els.askInput.addEventListener("keydown", (e) => { if (e.key === "Enter") els.askSend.click(); });
  els.rate.value = state.rate;
  els.rateOut.textContent = state.rate.toFixed(1) + "×";
  els.rate.addEventListener("input", () => {
    state.rate = parseFloat(els.rate.value);
    els.rateOut.textContent = state.rate.toFixed(1) + "×";
    localStorage.setItem("sv-rate", state.rate);
  });
  els.rate.addEventListener("change", () => speak("This is the new speed.", { remember: false }));

  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));

  els.addForm.addEventListener("submit", (e) => e.preventDefault());
  document.getElementById("lock-form").addEventListener("submit", submitLock);
  document.getElementById("lock-now").addEventListener("click", () => { lockPeople(); showLock(); });
  document.getElementById("change-pin").addEventListener("click", () => showLock("change"));
  els.personFiles.addEventListener("change", handleUpload);
  els.captureFace.addEventListener("click", async () => {
    const name = els.personName.value.trim();
    if (!name) { formMsg("Type the person's name first.", true); els.personName.focus(); return; }
    formMsg("");
    await guidedCapture(name);
  });
  els.peopleList.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-name]");
    if (b) deletePhoto(b.dataset.name, b.dataset.file);
  });

  // Chrome presses a focused button when Space is released; Space is reserved for the microphone.
  document.addEventListener("keyup", (e) => {
    if (e.key === " " && els.start.hidden && e.target.matches("button")) e.preventDefault();
  });
  document.addEventListener("keydown", (e) => {
    if (!els.start.hidden) return;
    if (e.target.matches("input[type=text], input[type=password], textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === " ") {
      if (e.target.matches("select, input[type=range], input[type=checkbox], input[type=file]")) return;
      e.preventDefault();          // also stops Space from pressing whichever button has focus
      if (!e.repeat) toggleMic();
    }
    else if (k === "d") describeScene();
    else if (k === "r") readText();
    else if (k === "f") recognizeFaces();
    else if (k === "q") speak(state.lastText || "Nothing to repeat yet.");
    else if (k === "h") setHandsfree(!els.handsfree.checked);
    else if (k === "o") findButton();
    else if (k === "escape") {
      if (state.guided) cancelGuided();
      else if (finder.active) stopFind();
      else { stopSpeaking(); setStatus("Stopped"); }
    }
  });

  // Voices: Chrome loads device voices asynchronously
  populateVoices();
  speechSynthesis.onvoiceschanged = populateVoices;
  els.voice.addEventListener("change", () => {
    state.voice = els.voice.value;
    localStorage.setItem("sv-voice2", state.voice);
    testVoice();
  });
  els.voiceTest.addEventListener("click", testVoice);
}

// Start once every script (app.js, people.js, finder.js) has loaded,
// because the buttons call functions defined in the other files.
document.addEventListener("DOMContentLoaded", () => {
  bind();
  setupRecognition();
  checkServer();
  loadFaceModels();
});
