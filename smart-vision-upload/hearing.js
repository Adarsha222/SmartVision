/* Smart Vision — making sense of misheard speech.
 *
 * Chrome's speech recognition often mishears short words and names ("pen" -> "pain",
 * "Vision" -> "hison", "Adarsha" -> "others"). Without any extra AI calls, this file:
 *  - compares words by how they SOUND (a rough sound key), not how they are spelled;
 *  - accepts sound-alikes of the wake word "Vision" at the start of a phrase;
 *  - snaps a heard name to a saved person whose name sounds the same, and confirms
 *    new names out loud, with letter-by-letter spelling as a fallback;
 *  - turns a heard object into a short list of likely objects, so Gemini can pick
 *    whichever one is actually visible.
 */
"use strict";

/* ---------------- sound keys ---------------- */

// Rough sound key: similar sounds share a letter and vowels collapse to "a".
// pen, pain, pan and pin all become "pan"; Vision, hison and bison all end in "asan".
function soundKey(word) {
  let w = String(word).toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return "";
  w = w.replace(/ph/g, "f").replace(/(sh|ch|tch|dg)/g, "s").replace(/ck|q/g, "k").replace(/c(?=[eiy])/g, "s")
    .replace(/gh/g, "").replace(/wr/g, "r").replace(/kn/g, "n");
  const map = { b: "p", p: "p", d: "t", t: "t", g: "k", k: "k", c: "k", s: "s", z: "s", x: "ks", j: "s",
    f: "f", v: "f", w: "f", m: "n", n: "n", l: "r", r: "r", h: "" };
  let out = "";
  for (let i = 0; i < w.length; i++) {
    const ch = w[i];
    const code = "aeiouy".includes(ch) ? "a" : map[ch] ?? ch;
    if (code && !out.endsWith(code)) out += code;
  }
  return out;
}

function editDistance(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}

// 0..1: how alike two words or names sound.
function soundsAlike(a, b) {
  const ka = soundKey(a), kb = soundKey(b);
  if (!ka || !kb) return 0;
  return 1 - editDistance(ka, kb) / Math.max(ka.length, kb.length);
}

/* ---------------- wake word ---------------- */

// "Vision" misheard as hison, raison, bison, vizion…: the same sound after the first letter.
const WAKE_TAIL = soundKey("vision").slice(1);              // "asan"
const QUESTION_START = /^(?:what|who|where|which|how|is|are|can|could|do|does|read|describe|find|locate|look|tell|stop|cancel|repeat|help|remember|switch|faster|slower|hands)/i;

// Everyday words that rhyme with "Vision" and must never wake it.
const NOT_WAKE = new Set(["reason", "reasons", "season", "seasons", "person", "persons", "poison", "prison", "listen",
  "lesson", "lessons", "lessen", "mason", "basin", "cousin", "cousins", "dozen", "raisin", "raisins", "liaison"]);

// Commands strong enough to trust after an everyday word like "reason" (no "is", "can"…).
const STRONG_START = /^(?:describe|read|who|what|where|which|how|find|locate|look|tell|stop|cancel|repeat|help|remember|switch|faster|slower|hands)/i;

/* Words Chrome hears instead of "Vision" for this user, learned by "Teach my voice". */
const learnedWake = new Set(JSON.parse(localStorage.getItem("sv-wake") || "[]"));
const plain = (s) => s.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();

function learnedMatch(text) {
  const t = text;
  for (const phrase of learnedWake) {
    const re = new RegExp("^\\s*(?:(?:hey|hi|ok|okay)\\s+)?" + phrase.replace(/ /g, "\\s+") + "\\b[,.!?]?\\s*", "i");
    const m = t.match(re);
    if (!m) continue;
    const rest = t.slice(m[0].length);
    // Everyday words ("reason") need a clear command after them; others just a command-like start.
    const common = NOT_WAKE.has(phrase) || phrase.includes(" ");
    if (rest && !(common ? STRONG_START : QUESTION_START).test(rest)) continue;
    return { index: 0, length: m[0].length };
  }
  return null;
}

// Returns { index, length } of the wake word like a RegExp match, or null.
function findWake(text) {
  const m = text.match(WAKE);
  if (m) return { index: m.index, length: m[0].length };
  const l = learnedMatch(text);
  if (l) return l;
  // Sound-alike, only as the first word (after an optional "hey/ok"), and only when what
  // follows looks like a command, so everyday words like "reason" or "season" don't trigger it.
  const s = text.match(/^\s*(?:(?:hey|hi|ok|okay)\s+)?([a-z'’]+)[,.!?]?\s*/i);
  if (!s) return null;
  const word = s[1].toLowerCase().replace(/['’]s$/, "");
  if (word.length < 4 || word.length > 8 || NOT_WAKE.has(word)) return null;
  const key = soundKey(word);
  if ((/^a/.test(key) ? key : key.slice(1)) !== WAKE_TAIL) return null;   // "hison": the h is silent
  const rest = text.slice(s[0].length);
  if (rest && !QUESTION_START.test(rest)) return null;
  return { index: 0, length: s[0].length };
}

/* ---------------- names ---------------- */

const LETTER_WORDS = {
  ay: "a", aa: "a", eh: "a", hey: "a", bee: "b", be: "b", bi: "b", see: "c", sea: "c", cee: "c", si: "c",
  dee: "d", di: "d", ee: "e", ef: "f", eff: "f", gee: "g", ji: "g", jee: "g", aitch: "h", age: "h", each: "h",
  eye: "i", jay: "j", je: "j", kay: "k", el: "l", ell: "l", elle: "l", em: "m", en: "n", oh: "o", owe: "o",
  pee: "p", pea: "p", cue: "q", queue: "q", are: "r", ar: "r", our: "r", es: "s", ess: "s", tee: "t", tea: "t",
  you: "u", yu: "u", vee: "v", ex: "x", why: "y", zed: "z", zee: "z",
};

// "A D A R S H A", "a. d. a. r. s. h. a", "ay dee ay…", "ad ar sha" -> "Adarsha"; otherwise null.
// Chrome often hears some letters as words ("are", "you") or runs a few together ("sha"),
// so mostly-letters is enough; a short chunk is kept as it is.
function spelledName(text) {
  let t = text.toLowerCase().replace(/[’']/g, "'")
    .replace(/^\s*(?:it'?s|its|it is|spelled|spelt|the name is|name is|that'?s)\s+/, "")
    .replace(/double\s*(u|you)\b/g, " w ").replace(/[^a-z\s]/g, " ").trim();
  const tokens = t.split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return null;
  let letters = 0;
  const parts = [];
  for (const w of tokens) {
    if (w.length === 1) { parts.push(w); letters++; }
    else if (LETTER_WORDS[w]) { parts.push(LETTER_WORDS[w]); letters++; }
    else if (w.length <= 3) parts.push(w);
    else return null;                                    // a real word: not spelling
  }
  if (letters < 3 || letters / tokens.length < 0.6) return null;
  const name = parts.join("");
  if (name.length > 24) return null;
  return name[0].toUpperCase() + name.slice(1);
}

// Spelling read from Chrome's best guess or, failing that, one of its other guesses.
function spelledFrom(texts) {
  for (const x of texts) { const n = x && spelledName(x); if (n) return n; }
  return null;
}

// The saved person whose name sounds most like any of the heard versions.
function knownNameLike(heard) {
  let best = null;
  for (const h of heard) {
    for (const p of state.people || []) {
      const s = soundsAlike(h, p.name);
      if (s >= 0.75 && (!best || s > best.s)) best = { name: p.name, s };
    }
  }
  return best && best.name;
}

const YES = /^(yes|yeah|yep|yup|correct|right|that'?s right|sure|ok|okay|confirm|go ahead|save it)\b/i;
const NO = /^(no|nope|wrong|incorrect|not right|that'?s wrong)\b/i;

// A name was heard (by "remember this person as …" or as an answer to "What's their name?").
// `heard` holds the same name as read from each of Chrome's guesses.
function chooseName(heard) {
  heard = heard.map((h) => h.replace(/[.!?]+$/, "").trim()).filter(Boolean);
  if (!heard.length) return askForName();
  const spelled = spelledFrom(heard);
  if (spelled) return confirmName(spelled, true);
  const known = knownNameLike(heard);
  if (known) {
    speak(`Adding more photos of ${known}. Say stop if that's not right.`, { remember: false });
    const id = speakId;                                  // "stop" while talking cancels this
    return waitForSpeech().then(() => { if (speakId === id) guidedCapture(known); });
  }
  confirmName(titleCase(heard[0]));
}

function confirmName(name, spelled = false) {
  state.pendingConfirm = { name };
  const said = spelled ? `I got ${name.toUpperCase().split("").join(" ")}, ${name}.` : `I heard ${name}.`;
  const msg = `${said} Say yes to save them, or spell the name letter by letter.`;
  show(msg);
  setStatus(`Name: ${name}?`, "listening");
  speak(msg, { remember: false });
  waitForSpeech().then(() => { if (state.pendingConfirm) { sounds.listen(); startListening(); } });
}

// The answer to "Say yes, or spell the name". Returns true when it was handled here.
function handleConfirm(text) {
  const p = state.pendingConfirm;
  if (!p) return false;
  state.pendingConfirm = null;
  const t = text.trim();
  if (/^(stop|cancel|never ?mind|forget it)\b/i.test(t)) { stopSpeaking(); setStatus("Ready"); return true; }
  if (YES.test(t)) { guidedCapture(p.name); return true; }
  const spelled = spelledFrom([t, ...(state.heardAlts || [])]);
  if (spelled) { confirmName(spelled, true); return true; }
  if (NO.test(t) || !t) {
    const rest = t.replace(NO, "").replace(/^[\s,]*(it'?s|its|the name is)?\s*/i, "");
    if (rest) { confirmName(titleCase(rest)); return true; }
    state.pendingConfirm = { name: p.name };
    const msg = "Please spell the name, letter by letter. Or type it on the People page.";
    show(msg);
    speak(msg, { remember: false });
    waitForSpeech().then(() => { if (state.pendingConfirm) { sounds.listen(); startListening(); } });
    return true;
  }
  confirmName(titleCase(t.replace(/^(?:(?:his|her|their) name is|it'?s|this is)\s+/i, "")));
  return true;
}

/* ---------------- objects ---------------- */

const OBJECTS = (
  "pen pencil marker eraser notebook book diary paper envelope folder file scissors stapler tape glue ruler calculator " +
  "phone mobile charger cable earphones headphones earbuds laptop mouse keyboard remote tablet watch camera battery " +
  "keys key wallet purse bag backpack handbag umbrella glasses spectacles sunglasses mask cap hat comb brush mirror " +
  "bottle cup mug glass plate bowl spoon fork knife pan pot kettle jar lid box tin can packet " +
  "towel soap toothbrush toothpaste shampoo tissue napkin medicine tablets pills inhaler " +
  "shoe shoes slipper slippers sock socks shirt jacket sweater belt ring necklace bracelet earring " +
  "chair table door window bed pillow blanket sofa light switch fan clock lamp bin dustbin " +
  "ball toy doll card coin money note ticket passport id cane stick plant flower fruit apple banana orange"
).split(" ");

// Likely objects for what was heard: the heard words themselves, plus everyday objects that
// sound the same ("pain" -> pen, pan, pin). The best guess comes first.
function objectCandidates(heard) {
  const clean = heard.map((h) => h.toLowerCase().replace(/^(my|the|a|an|our)\s+/, "").replace(/[.!?]+$/, "").trim())
    .filter(Boolean);
  const out = [];
  const add = (w) => { if (w && !out.includes(w) && out.length < 5) out.push(w); };
  // A guess that is a known object wins outright.
  for (const h of clean) if (OBJECTS.includes(h.split(" ").pop())) add(h);
  // One-word guesses that aren't objects: add sound-alike objects.
  for (const h of clean) {
    if (h.includes(" ")) continue;
    const k = soundKey(h);
    OBJECTS.filter((o) => soundKey(o) === k || (k.length > 2 && editDistance(soundKey(o), k) === 1 && o[0] === h[0]))
      .forEach(add);
  }
  clean.forEach(add);
  return out;
}

/* ---------------- "Teach my voice": learn how Chrome hears "Vision" ---------------- */

const SKIP_WORDS = new Set(["the", "a", "an", "i", "is", "it", "and", "to", "of", "uh", "um", "hey", "hi", "ok", "okay", "oh"]);

// One short listening session on its own recognizer. Resolves with Chrome's guesses.
function listenOnce(ms = 4500) {
  return new Promise((resolve) => {
    const r = new SR();
    r.lang = "en-US"; r.interimResults = false; r.maxAlternatives = 5; r.continuous = false;
    const got = [];
    const done = () => { clearTimeout(timer); resolve(got); };
    const timer = setTimeout(() => { try { r.abort(); } catch { /* ended */ } done(); }, ms);
    r.onresult = (e) => { const res = e.results[0]; for (let k = 0; k < res.length; k++) got.push(res[k].transcript); };
    r.onerror = () => {};
    r.onend = done;
    try { r.start(); } catch { done(); }
  });
}

async function trainWake() {
  if (!SR) return say("Voice commands need Google Chrome or Microsoft Edge.");
  if (state.training) return;
  state.training = true;
  const settings = document.getElementById("settings");
  if (settings.open) settings.close();
  const wasHandsfree = els.handsfree.checked;
  if (wasHandsfree) setHandsfree(false, false);
  pauseListening();
  stopFind(false);
  const talk = async (text) => { show(text); speak(text, { remember: false }); await waitForSpeech(); };
  const heard = [];
  try {
    await talk("Let's learn how you say Vision. After each beep, say Vision, the way you normally would.");
    for (let i = 0; i < 3; i++) {
      if (i) await talk(i === 1 ? "Again." : "One more time.");
      await new Promise((r) => setTimeout(r, 250));
      sounds.listen();
      setStatus(`Say “Vision” (${i + 1} of 3)`, "listening");
      heard.push(...await listenOnce());
    }
    const learned = new Set();
    for (const t of heard) {
      const words = plain(t).split(" ").filter((w) => w && !SKIP_WORDS.has(w));
      if (!words.length || words.length > 2) continue;
      const phrase = words.join(" ");
      if (/^visions?$/.test(phrase) || WAKE.test(phrase)) continue;   // already understood
      if (phrase.length >= 3) learned.add(phrase);
    }
    if (!heard.length) {
      setStatus("Didn't hear anything", "error");
      return await talk("I didn't hear anything. Check the microphone and try again.");
    }
    learned.forEach((w) => learnedWake.add(w));
    localStorage.setItem("sv-wake", JSON.stringify([...learnedWake]));
    renderWake();
    setStatus("Voice learned", "ok");
    if (!learned.size) await talk("Chrome heard Vision clearly every time, so nothing needed changing.");
    else await talk(`Done. Chrome sometimes hears you as ${[...learned].slice(0, 4).join(", ")}. I'll answer to those too.`);
  } finally {
    state.training = false;
    if (wasHandsfree) setHandsfree(true, false);
  }
}

function renderWake() {
  const list = [...learnedWake];
  const span = document.getElementById("wake-learned");
  span.textContent = list.length ? `Also answers to: ${list.join(", ")}.` : "If it mishears you, teach it how you say it.";
  document.getElementById("wake-reset").hidden = !list.length;
}

document.addEventListener("DOMContentLoaded", () => {
  renderWake();
  document.getElementById("wake-train").addEventListener("click", trainWake);
  document.getElementById("wake-reset").addEventListener("click", () => {
    learnedWake.clear();
    localStorage.removeItem("sv-wake");
    renderWake();
  });
});
