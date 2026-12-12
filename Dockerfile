# audio-mcp — self-hosted audio MCP server (FluidSynth scores + ComfyUI
# ACE-Step 1.5 / Stable Audio 3 generation) for HyperFrames projects.
#
# The image carries ffmpeg + FluidSynth and a pinned GeneralUser GS SoundFont
# (with its licence) so `render_score` works with zero setup. Extra SoundFonts
# mount into AUDIO_SOUNDFONT_DIR (/data/soundfonts).
FROM node:22-bookworm-slim

# ── System deps: ffmpeg (post-processing) + FluidSynth (score rendering) ──
# libsndfile1 lets fluidsynth -F write WAV files.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl ffmpeg fluidsynth libsndfile1 \
    && rm -rf /var/lib/apt/lists/* \
    && fluidsynth --version && ffmpeg -version

# ── Pinned GeneralUser GS SoundFont (v2.0.3) + licence, from the author's
#    official repository (mrbumpy409 = S. Christian Collins). The commit is
#    fixed so builds stay reproducible; the sha256 gate fails the build if
#    the file ever changes upstream.
ARG GUGS_REF=684543d5e5efaef08d02be50dcda8d552478fa60
RUN mkdir -p /opt/soundfonts \
    && curl -fsSL "https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/${GUGS_REF}/GeneralUser-GS.sf2" \
         -o /opt/soundfonts/GeneralUser-GS.sf2 \
    && echo "9575028c7a1f589f5770fccc8cff2734566af40cd26ed836944e9a5152688cfe  /opt/soundfonts/GeneralUser-GS.sf2" | sha256sum -c - \
    && curl -fsSL "https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/${GUGS_REF}/documentation/LICENSE.txt" \
         -o /opt/soundfonts/GeneralUser-GS-LICENSE.txt \
    && echo "7b32efefdf95ce38a043799f0659853ddc00fbaa14d8c50f0aca16b9b8b405be  /opt/soundfonts/GeneralUser-GS-LICENSE.txt" | sha256sum -c -

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit \
  || (npm install --omit=dev --no-fund --no-audit && npm install --package-lock-only --no-fund --no-audit)

COPY src ./src
COPY workflows ./workflows

ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    PORT=8080 \
    AUDIO_WORKSPACE=/data/projects \
    AUDIO_JOBS_DIR=/data/jobs \
    AUDIO_BUILTIN_SOUNDFONT_DIR=/opt/soundfonts \
    AUDIO_SOUNDFONT_DIR=/data/soundfonts \
    AUDIO_SOUNDFONT=GeneralUser-GS.sf2

RUN mkdir -p /data/projects /data/jobs /data/soundfonts

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=10 \
    CMD curl -fsS http://localhost:8080/health >/dev/null || exit 1

ENTRYPOINT ["node", "src/index.js"]
