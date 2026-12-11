# Smart Vision

An assistive website for blind and low-vision people. Point the camera and ask, by voice or keyboard:

- **Describe scene**: what's in front of you, hazards first, with directions (Gemini)
- **Read text**: reads signs, labels, documents and screens aloud (Gemini)
- **Who's there?**: names saved people and says where they are, roughly how far away, and whether they're smiling or facing you (runs on this computer)
- **Find my object**: "Find my keys". Gemini locates *any* object, then the browser tracks it live and guides you there with directions and a stereo beacon
- **Ask anything**: "Is the light green?", "What colour is this shirt?"
- **Voice control**: press Space and speak, or turn on hands-free and start with "Vision, …"

## Run it

```bash
cd ~/smart-vision
python3 server.py
```

Then open **http://localhost:8000** in **Chrome** (best voice support; Safari and Edge also work) and press **Start**.
Allow the camera and microphone when asked. No packages to install: the server uses only the Python standard library.

The Gemini key lives in `.env` (`GEMINI_API_KEY=...`). It stays on the server and is never sent to the browser.

## Adding people

Either way works, and you can add more people at any time:

1. **Guided capture**: say **"Remember this person"** (it asks the name) or press *Guided capture* on the **People** tab.
   It takes 5 photos (front, both sides, smiling, natural) and tells the person how to move. It only accepts sharp, well-lit, large-enough faces.
   **Uploading**: on the People tab, *Upload photos*. Faces are found and cropped automatically, and photos without a clear face are skipped.
2. **By folder**: put photos in `known_faces/<Name>/`, e.g. `known_faces/Adarsha/1.jpg`, then reload the page.

Use 3–5 clear, front-facing photos per person with one face each. Photos with no detectable face are marked "no face" and ignored.

## Voice commands

| Say | Does |
|---|---|
| "Describe" · "What's in front of me?" · "Where am I?" | Scene description |
| "Read this" · "What does it say?" | Read text |
| "Who is here?" · "Who is this?" | Face recognition |
| "Find my keys" · "Where is my phone?" | Guide you to an object |
| "Remember this person as …" | Save a face |
| Any other question | Answer about the view |
| "Repeat" · "Stop" · "Faster" · "Slower" | Voice control |
| "Switch camera" · "Hands-free on/off" | Settings |

Keyboard: `Space` speak · `D` describe · `R` read · `F` faces · `O` find · `Q` repeat · `H` hands-free · `Esc` stop.

## How it works

```
Browser (static/)                          server.py (localhost:8000)
  camera frame ── /api/describe|read|ask ──► Gemini API (key from .env)
  find object  ── /api/locate ─────────────► Gemini object position (box_2d)
  answers      ── /api/speak ──────────────► Gemini natural voice (cached in .cache/tts)
  face-api.js  ── /api/faces ──────────────► known_faces/<Name>/*.jpg
  Web Speech API: speech recognition + text-to-speech
```

- `server.py`: static files, Gemini proxy with model fallback (`gemini-3.5-flash` → `flash-lite` → `flash-latest`), face photo storage
- `static/finder.js`: Find my object. Gemini finds the object's box (`/api/locate`), then live template matching (normalised cross-correlation, 3 scales, ~15 fps) tracks it with no extra API calls, and Gemini re-checks every 5 s to correct drift. Guidance is spoken phrases plus a beacon: faster = more centred, higher = closer, panned left/right
- `static/people.js`: Who's there and guided capture. Compares with the closest saved photo (thresholds in `FACE`), combines 3 frames, and works out distance, facing and expression
- `static/app.js`: camera, commands, speech
- `static/vendor/`: face-api.js and its models, stored locally so face recognition works offline

## Notes

- Camera and microphone need `localhost` or HTTPS. To use it from a phone you need an HTTPS setup (for example a tunnel).
- Camera images for description and reading are sent to Google Gemini. Face recognition never leaves the computer.
- On the free Gemini tier, very frequent requests can hit a rate limit. The app says so and you can try again a minute later.

## Putting it online (Render)

1. `python3 prepare_upload.py` builds `~/smart-vision-upload`: the website files plus your saved faces, never the `.env` key or PIN file.
2. Create a **private** GitHub repository and upload the *contents* of that folder.
3. On render.com: **New → Blueprint**, pick the repository. Fill in the secrets it asks for:
   `GEMINI_API_KEY`, `SITE_PASSWORD` (to open the site), `PEOPLE_PIN` (4–8 digits, for the People section).
4. Open the `https://….onrender.com` address and sign in.

Online, the site needs the password; on your own computer it doesn't. Free Render servers sleep after ~15 minutes
without visitors (the first visit then takes about a minute) and forget faces added online when they restart, so add
people on your own computer, run `prepare_upload.py` again and upload the changed files.
