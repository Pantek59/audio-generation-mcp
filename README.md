# audio generation MCP

**Self-hosted MCP server** that creates music and sound effects for
HyperFrames videos. It runs in the LibreChat Docker stack next to
[hyperframes-mcp](https://github.com/Pantek59/hyperframes-mcp) — see that
repository for what HyperFrames is, how the shared workspace, project
folders, job semantics (`get_job`/`wait_job`/`list_jobs`/`cancel_job`) and
the deployment conventions (Docker, LibreChat, ComfyUI) work; this repo
carries the audio-generation sibling service. Everything runs locally —
**no cloud APIs**.

Two backends:

| Backend | Tool | Pick it when |
|---|---|---|
| **FluidSynth + SoundFont** | `render_score` | Exact timing matters (accents land within ~1 ms of the requested seconds). |
| **ComfyUI** (ACE-Step 1.5 / Stable Audio 3) | `generate_music`, `generate_sfx` | Richer, prompt-driven (or vocal) sound matters more than exact internal timing. |

Everything renders or generates into `<project>/assets/audio/` as WAV
(48 kHz stereo), with unguessable, **never-overwriting** file names — e.g.
`assets/audio/bed-a1b2.wav` — so results appear in hyperframes-mcp's
`list_assets` and can be referenced directly in `<audio data-start="…">`
elements. Audio is never sent over the MCP connection, only paths.

## Tools

| Tool | What it does |
|---|---|
| `render_score` | Renders a JSON score to WAV with FluidSynth (+ `list_instruments` to pick presets) |
| `list_instruments` | SoundFonts, GM presets (bank/program/name) and the drum-chnnel GM percussion map |
| `generate_music` | ACE-Step 1.5 on ComfyUI: prompt, duration, BPM, key, seed; instrumental by default |
| `generate_sfx` | Stable Audio 3 on ComfyUI: prompt, duration, seed; `model: "small"` (SFX) or `"medium"` (ambience) |
| `inspect_audio` | Duration, peak, loudness and leading silence of an existing asset |
| `comfyui_status` | Reachability, version, GPU, queue and availability of the required models |
| `get_job` / `wait_job` / `list_jobs` / `cancel_job` | Same behaviour as hyperframes-mcp's jobs (persistent queue, `wait: true` caps) |

`render_score`, `generate_music` and `generate_sfx` return a `job_id`
immediately and accept `wait: true`. Job results carry the project-relative
file path, the measured duration and (where one applies) the seed.

### Backend choice

- Timing-critical beds that must align with visuals → **`render_score`**.
- Music with a vibe/prompt (or vocals) → **`generate_music`**.
- Point effects and ambience → **`generate_sfx`** (leading silence is trimmed,
  so the audible onset sits exactly at `data-start`).

`render_score` keeps working when ComfyUI is offline; generation tools
need `COMFYUI_BASE_URL` (check `comfyui_status` first).

## The score format

Compact JSON a model can write without emitting every repeated note:

```json
{
  "loop": false,
  "tracks": [
    {"name": "keys",  "preset": 12, "volume": 95, "pan": 64, "reverb": 45},
    {"name": "bass",  "preset": 33, "volume": 82},
    {"name": "drums", "drum": true, "volume": 72}
  ],
  "sections": [
    {"seconds": 7.3, "beats": 14,
     "tracks": {"keys": {"pattern": "chords"}, "bass": {"pattern": "walking"},
                "drums": {"pattern": "beat"}}}
  ],
  "patterns": {
    "chords":  {"len": 4, "repeat": 4, "events": [{"b": 0, "notes": [64, 67, 71], "dur": 3.9, "vel": 52}]},
    "walking": {"len": 2, "repeat": 7, "events": [{"b": 0, "notes": [48], "dur": 1.9, "vel": 82},
                                                  {"b": 1, "notes": [43], "dur": 0.9, "vel": 62}]},
    "beat":    {"len": 2, "repeat": 7, "events": [{"b": 0, "notes": [36], "dur": 0.1, "vel": 66},
                                                  {"b": 0.5, "notes": [38], "dur": 0.1, "vel": 52}]}
  },
  "accents": [
    {"t": 7.3, "notes": [84, 88, 91], "dur": 0.9, "vel": 88, "track": "keys"}
  ]
}
```

- **Sections** are given as `seconds` × `beats`; tempo derives as
  `60 * beats / seconds`, so section boundaries land exactly on the requested
  times (each section emits its own MIDI tempo event).
- **Tracks** carry a General MIDI `preset` (0–127) plus `volume`/`pan`/`reverb`
  (CC 7/10/91); `drum: true` uses MIDI channel 10 (bank of percussion kits).
- **Patterns** are reusable (`len` = cycle length in beats, `repeat` = count);
  an inline `{"events": […]}` spans the whole section once. Events are
  `b` (beats), `notes` (1–8 pitches; ≥2 = chord), `dur` (beats), `vel`.
- **Accents** (marcato hits, stabs) are placed at absolute times in
  **seconds**; their `dur` is also in seconds.
- **`loop: true`** compiles the score twice and trims `[total, 2·total)` so
  the first pass's reverb tails wrap cleanly into the audible copy — the same
  technique as the reference `explainer_score.py` loop.
- **Validation errors name the faulty field**, e.g.
  `sections[1].beats: integer 1..512 (tempo = 60 * beats / seconds)` — the
  model can correct itself from the message alone.

The same score, SoundFont and software versions always render the same audio
(pinned FluidSynth settings: fixed gain, 48 000 Hz, single synth core).

## Output processing

- WAV, 48 kHz stereo (`pcm_s16le`).
- Trimmed or padded to the exact requested duration, with short fades to
  avoid clicks (`AUDIO_FADE_IN_SECONDS` / `AUDIO_FADE_OUT_SECONDS`).
- Generated SFX get leading silence trimmed (5 ms pre-roll guard) and the
  trimmed offset is reported in the job result, so `data-start` matches the
  audible onset.
- Normalised to a configurable target (`AUDIO_TARGET_LUFS` / `AUDIO_TARGET_SFX_LUFS`)
  with an EBU R128 measurement pass + fixed gain (sample-accurate, no filter
  latency) and a ~−1 dB limiter guard. Very short effects (below
  `AUDIO_PEAK_THRESHOLD_SECONDS`) are normalised by **peak**, not LUFS.

## ComfyUI backend (music + SFX)

The runner submits **API-format workflow JSON** and polls history, exactly
like hyperframes-mcp's Fish Audio TTS runner. Built-in templates ship in
`workflows/` and can be replaced path-wise:

| Env var | Replaces |
|---|---|
| `ACE_STEP_WORKFLOW_JSON` | `workflows/ace-step-1.5.json` |
| `STABLE_AUDIO_WORKFLOW_JSON` | `workflows/stable-audio-3.json` |

Custom workflows must still contain (found by `class_type`, not node id):
ACE-Step → model loader, `TextEncodeAceStepAudio1.5`, `EmptyAceStep1.5LatentAudio`,
`KSampler`, `VAEDecodeAudio`, a `SaveAudio*` node; Stable Audio →
`CheckpointLoaderSimple`, `CLIPLoader`, two `CLIPTextEncode`,
`EmptyLatentAudio`, `KSampler`, `VAEDecodeAudio`, a `SaveAudio*` node.

### Required model files (ComfyUI folders)

ACE-Step 1.5 (installed on the deployment, verified via `/object_info`):

| File | Folder |
|---|---|
| `ace_step_1.5_turbo_aio.safetensors` (~9.3 GB) | `models/checkpoints/` (from [Comfy-Org/ace_step_1.5_ComfyUI_files](https://huggingface.co/Comfy-Org/ace_step_1.5_ComfyUI_files)) |

Stable Audio 3 (weights **not yet installed** — `comfyui_status` reports
their absence until they land; all files come from
[Comfy-Org/stable-audio-3](https://huggingface.co/Comfy-Org/stable-audio-3),
which is **not gated** and ships ComfyUI single-file format):

| File | Size | Folder |
|---|---|---|
| `stable_audio_3_small_sfx.safetensors` | ~2.1 GB | `models/checkpoints/` (default for `generate_sfx` `model:"small"`) |
| `stable_audio_3_medium.safetensors` | ~8.6 GB | `models/checkpoints/` (default for `model:"medium"`) |
| `t5gemma_b_b_ul2.safetensors` | ~1.1 GB | `models/text_encoders/` (**not** `models/clip/` — CLIPLoader reads `text_encoders/`; `t5-base` only applies to the older Stable Audio Open 1.0) |

Optional: `stable_audio_3_small_music.safetensors` (small music variant) and
the `_base` full-precision variants live in the same repo. Sampler defaults
match the official local template (`lcm` / `simple`, 50 steps, cfg 7). The
`model:"small" | "medium"` parameter of `generate_sfx` picks the checkpoint
via `STABLE_AUDIO_CHECKPOINT_SMALL` / `STABLE_AUDIO_CHECKPOINT_MEDIUM`.

Availability is detected via env-tunable regexes
(`AUDIO_SA3_SMALL_RE`, `AUDIO_SA3_MEDIUM_RE`, `AUDIO_SA3_CLIP_RE`, …) against
the live `/object_info` combos — file names are never guessed at call time.
Alternative native models already installed (e.g. ByteDance Seed Audio 1.5
or MiniMax Music 3) can be selected by pointing `STABLE_AUDIO_WORKFLOW_JSON`
at a template for them; the workflow override also permits ACE-Step XL
variants later (out of scope for v1 by design).

### Sharing the ComfyUI queue

ComfyUI also serves Fish Audio TTS (hyperframes-mcp). A cancelled audio job
therefore **deletes only its own queued prompt** and only sends `/interrupt`
when its `prompt_id` is the one currently executing. It never touches
foreign running jobs.

## Endpoints

- `POST /mcp` — MCP (Streamable HTTP, stateless)
- `GET /health` — liveness (public; includes queue state)
- `GET /jobs`, `GET /jobs/<id>`, `POST /jobs/<id>/cancel` — observability
- `GET /` — tool index

`MCP_AUTH_TOKEN` (single token or CSV rotation) protects everything except
`/health`; without it the server is open — protect it at the network layer.

## Deployment (LibreChat stack)

```sh
docker build -t audio-mcp:latest .
```

CI publishes the built image on every merge to `main` (tags: `latest`,
semver, short sha) to `ghcr.io/pantek59/audio-generation-mcp` — for the
stack you can use that image directly instead of building locally.

Then include [`deploy/docker-compose.snippet.yml`](deploy/docker-compose.snippet.yml)
(mounts the **same** `./workspace:/data/projects` as hyperframes-mcp, no
published port) and register the server in `librechat.yaml`
([`deploy/librechat.snippet.yaml`](deploy/librechat.snippet.yaml)):

```yaml
mcpServers:
  audio:
    type: streamable-http
    url: http://audio-mcp:8090/mcp
    headers:
      Authorization: "Bearer ${AUDIO_MCP_TOKEN}"
    timeout: 600000
mcpSettings:
  allowedAddresses:
    - "audio-mcp:8090"
```

LibreChat blocks internal addresses by default; if the stack already sets
`mcpSettings.allowedDomains`, add the service there instead (current
LibreChat docs).

## Environment variables

| Var | Default | Meaning |
|---|---|---|
| `MCP_TRANSPORT` | `http` | `http` or `stdio` (for local agents) |
| `PORT` | `8080` | HTTP port (compose maps it to 8090) |
| `MCP_AUTH_TOKEN` / `AUDIO_MCP_TOKEN` | _(empty)_ | Bearer token(s), CSV = rotation; `/health` stays public |
| `AUDIO_WORKSPACE` (alias `HF_WORKSPACE`) | `/data/projects` | Shared HyperFrames workspace |
| `AUDIO_JOBS_DIR` | `/data/jobs` | Persisted job records (survive restarts) |
| `AUDIO_JOB_CONCURRENCY` | `1` | Max render/generation jobs running at once |
| `AUDIO_WAIT_MAX_MS` | `600000` | Cap for `wait: true` / `wait_job` |
| `AUDIO_SCORE_TIMEOUT_MS` | `600000` | `render_score` job timeout |
| `AUDIO_MUSIC_TIMEOUT_MS` | `1500000` | `generate_music` job timeout (first job may load models) |
| `AUDIO_SFX_TIMEOUT_MS` | `900000` | `generate_sfx` job timeout |
| `AUDIO_FLUIDSYNTH_TIMEOUT_MS` | `600000` | Single FluidSynth render timeout |
| `AUDIO_FLUIDSYNTH_GAIN` | `0.6` | FluidSynth gain (-g) |
| `AUDIO_TAIL_SECONDS` | `4` | Reverb tail rendered past the MIDI end before trimming |
| `AUDIO_TARGET_LUFS` | `-14` | Music/score mastering target |
| `AUDIO_TARGET_SFX_LUFS` | `-16` | Generated SFX mastering target |
| `AUDIO_PEAK_TARGET_DB` | `-1` | Peak target for short effects + limiter guard |
| `AUDIO_PEAK_THRESHOLD_SECONDS` | `3` | Below this duration, normalise by peak |
| `AUDIO_SILENCE_THRESHOLD_DB` | `-50` | Leading-silence detection threshold |
| `AUDIO_FADE_IN_SECONDS` / `AUDIO_FADE_OUT_SECONDS` | `0.01` / `0.05` | Click-avoidance fades |
| `AUDIO_FFMPEG_EXECUTABLE` / `AUDIO_FFPROBE_EXECUTABLE` / `AUDIO_FLUIDSYNTH_EXECUTABLE` | `ffmpeg` / `ffprobe` / `fluidsynth` | Toolchain paths |
| `AUDIO_BUILTIN_SOUNDFONT_DIR` | `/opt/soundfonts` | Pinned fonts baked into the image |
| `AUDIO_SOUNDFONT_DIR` | `/data/soundfonts` | User-mounted SoundFonts |
| `AUDIO_SOUNDFONT` | `GeneralUser-GS.sf2` | Default font (name of the pinned file) |
| `AUDIO_MAX_OUTPUT_BYTES` | `536870912` | Max published audio size (512 MB) |
| `AUDIO_MUSIC_DURATION_MAX` / `AUDIO_SFX_DURATION_MAX` | `600` / `180` | Tool input caps |
| `COMFYUI_BASE_URL` / `COMFYUI_API_KEY` | _(empty)_ | ComfyUI server (same env as hyperframes-mcp) |
| `ACE_STEP_WORKFLOW_JSON` / `STABLE_AUDIO_WORKFLOW_JSON` | _(built-ins)_ | Custom API-format workflow templates |
| `ACE_STEP_CHECKPOINT` / `ACE_STEP_STEPS` / `ACE_CFG` / `ACE_SHIFT` | turbo AIO / 8 / 1 / 3 | ACE-Step widget overrides |
| `STABLE_AUDIO_CHECKPOINT_SMALL` / `STABLE_AUDIO_CHECKPOINT_MEDIUM` | `stable_audio_3_small_sfx.safetensors` / `stable_audio_3_medium.safetensors` | Per-model SA3 checkpoint names (or override both with `STABLE_AUDIO_CHECKPOINT`) |
| `STABLE_AUDIO_CLIP` | `t5gemma_b_b_ul2.safetensors` | SA3 text encoder file name |
| `SA3_STEPS` / `SA3_CFG` | 50 / 7 | Stable Audio sampler overrides |
| `AUDIO_ACE_MODEL_RE` / `AUDIO_SA3_SMALL_RE` / `AUDIO_SA3_MEDIUM_RE` / `AUDIO_SA3_CLIP_RE` | see `.env.example` | Model-presence detection regexes |

## Development

```sh
npm install
npm test          # node --test suite; FluidSynth/ffmpeg parts run where the
                  # tools exist and skip elsewhere (the Docker image has both)
docker build -t audio-mcp:latest .
docker run --rm -v "${PWD}:/app:ro" -w /app --entrypoint bash \
  audio-mcp:latest -c "npm test --silent | tail -7"   # full suite incl. renders
```

Test coverage: score validation (field-named errors), the brief's four-section
timing fixture (7.3/16.0/24.5 s boundaries ≈30 s, accents ≤ 20 ms) at the MIDI
level and (where FluidSynth exists) as an actual render, loop-mode length
exactness, path traversal/publish safety, auth, job lifecycle incl. queued and
running cancellation with restart recovery, ComfyUI client (queue shapes, own
prompt-only cancellation), workflow loading/injection, SF2 parsing (incl. the
pinned GeneralUser GS), ffmpeg mastering maths, and an MCP stdio end-to-end.

## Licences

- **GeneralUser GS v2.0.3** — bundled SoundFont, © S. Christian Collins.
  Free for private *and commercial* music creation; packaged from the
  author's official repository
  ([mrbumpy409/GeneralUser-GS](https://github.com/mrbumpy409/GeneralUser-GS),
  pinned commit `684543d…`) with its licence file baked into the image at
  `/opt/soundfonts/GeneralUser-GS-LICENSE.txt`.
- **ACE-Step 1.5** — model files by ACE-Step/Comfy-Org (see the model card on
  Hugging Face for the current licence terms before commercial use).
- **Stable Audio 3** — Stability AI weights under the Stable Audio
  Community licence (plus Gemma Terms of Use for the `t5gemma` text
  encoder components — review the use restrictions before commercial use).
  The Comfy-Org repackaging is not gated, but the licence terms still apply.
- **Server code** — same-origin as this repository; it uses
  `@modelcontextprotocol/sdk` (MIT) and `zod` (MIT).
