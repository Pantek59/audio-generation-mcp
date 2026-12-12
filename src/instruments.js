/**
 * instruments.js — `list_instruments` for the tool surface: enumerate mounted
 * SoundFonts, their presets (bank/program/name from the SF2 phdr chunk, pure
 * JS — no audio driver needed) and the GM percussion note map of the drum
 * channel.
 */
import path from "node:path";
import { promises as fs } from "node:fs";
import { parseSoundFont, listSoundFontFiles, GM_DRUM_MAP, Sf2Error } from "./sf2.js";

const MAX_PRESETS = 400;

async function listFonts(directories) {
  const seen = new Set();
  const fonts = [];
  for (const dir of directories) {
    const files = await listSoundFontFiles(dir);
    for (const f of files) {
      if (seen.has(f.name.toLowerCase())) continue;
      seen.add(f.name.toLowerCase());
      fonts.push({ name: f.name, dir, size: f.size, mtime: f.mtime });
    }
  }
  return fonts;
}

/**
 * Tool payload. `soundfont` (name, optional) limits the output to one font
 * and includes presets + drum notes; without it, every mounted font is listed
 * with default-font metadata only (presets are cheap to include for small
 * fonts, so they are always embedded, capped).
 */
export async function listInstruments({ config, soundfont } = {}) {
  const dirs = [config.soundfontDir, config.builtinSoundfontDir];
  const fonts = await listFonts(dirs);
  if (soundfont !== undefined) {
    const wanted = String(soundfont || "").trim();
    if (/[/\\]/.test(wanted)) throw new Error("soundfont must be a font file name, not a path");
    const found = fonts.find((f) => f.name.toLowerCase() === wanted.toLowerCase());
    if (!found) {
      throw new Error(`soundfont "${wanted}" is not available${fonts.length ? ` (installed: ${fonts.map((f) => f.name).join(", ")})` : " (none found — check AUDIO_SOUNDFONT_DIR / the image)"}`);
    }
    return describeFont(path.join(found.dir, found.name), found.name);
  }
  const out = [];
  for (const f of fonts) {
    const info = await describeFont(path.join(f.dir, f.name), f.name, { includePresets: true });
    out.push(info);
  }
  return {
    count: out.length,
    defaultSoundfont: config.defaultSoundfont,
    fonts: out,
  };
}

async function describeFont(file, name, { includePresets = true } = {}) {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new Error(`soundfont "${name}" is missing on disk`);
  }
  let presets = [];
  let sfName = null;
  try {
    const buffer = await fs.readFile(file);
    const parsed = parseSoundFont(buffer);
    sfName = parsed.name;
    presets = parsed.presets.slice(0, MAX_PRESETS);
  } catch (error) {
    throw new Error(`soundfont "${name}": ${error instanceof Sf2Error ? error.message : `unreadable (${error.message})`}`);
  }
  const melodic = presets.filter((p) => p.bank !== 128);
  const percussive = presets.filter((p) => p.bank === 128);
  return {
    name,
    soundfontName: sfName,
    bytes: stat.size,
    melodicPresets: includePresets ? melodic.length : undefined,
    drumPresets: includePresets ? percussive.length : undefined,
    presets: includePresets ? melodic : undefined,
    drums: includePresets
      ? {
          note: "Drum channel (MIDI ch 10); SF2 drum kits follow the General MIDI percussion map",
          notes: GM_DRUM_MAP,
          drumPresets: percussive,
        }
      : undefined,
  };
}
