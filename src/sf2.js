/**
 * sf2.js — read-only SoundFont2 metadata: file name/size and the preset list
 * (bank, program, name) parsed straight from the `phdr` chunk of the `pdta`
 * LIST. Pure JS — listing instruments never needs to spawn FluidSynth, so it
 * works in tests and inside the container without an audio driver.
 *
 * Drum note lists follow the General MIDI percussion map (key numbers on the
 * drum channel) — SF2 drum presets nearly always follow it; the exact sample
 * mapping inside each drum preset is not stored in the PHDR chunk.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

const FOUR_CC = (b, off) => b.toString("latin1", off, off + 4);

/** Standard GM percussion note map (channel 10). Key numbers -> name. */
export const GM_DRUM_MAP = [
  [35, 36, "Bass Drum"], [37, "Side Stick"], [38, "Acoustic Snare"], [39, "Hand Clap"],
  [40, "Electric Snare"], [41, "Low Floor Tom"], [42, "Closed Hi-Hat"], [43, "High Floor Tom"],
  [44, "Pedal Hi-Hat"], [45, "Low Tom"], [46, "Open Hi-Hat"], [47, "Low-Mid Tom"],
  [48, "Hi-Mid Tom"], [49, "Crash Cymbal 1"], [50, "High Tom"], [51, "Ride Cymbal 1"],
  [52, "Chinese Cymbal"], [53, "Ride Bell"], [54, "Tambourine"], [55, "Splash Cymbal"],
  [56, "Cowbell"], [57, "Crash Cymbal 2"], [58, "Vibraslap"], [59, "Ride Cymbal 2"],
  [60, "Hi Bongo"], [61, "Low Bongo"], [62, "Mute Hi Conga"], [63, "Open Hi Conga"],
  [64, "Low Conga"], [65, "High Timbale"], [66, "Low Timbale"], [67, "High Agogo"],
  [68, "Low Agogo"], [69, "Cabasa"], [70, "Maracas"], [71, "Short Whistle"],
  [72, "Long Whistle"], [73, "Short Guiro"], [74, "Long Guiro"], [75, "Claves"],
  [76, "Hi Wood Block"], [77, "Low Wood Block"], [78, "Mute Cuica"], [79, "Open Cuica"],
  [80, "Mute Triangle"], [81, "Open Triangle"], [82, "Shaker"], [83, "Jingle Bell"],
  [84, "Belltree"], [85, "Castanets"],
];

export class Sf2Error extends Error {
  constructor(message) {
    super(message);
    this.name = "Sf2Error";
  }
}

function findChunk(buffer, offset, end, id) {
  let pos = offset;
  while (pos + 8 <= end) {
    const chunkId = FOUR_CC(buffer, pos);
    const size = buffer.readUInt32LE(pos + 4);
    if (chunkId === id) return { start: pos + 8, size, parentEnd: end };
    pos += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Parse a .sf2 buffer: { name, presets: [{ bank, preset, name }] }.
 * Throws Sf2Error with an actionable message on malformed files.
 */
export function parseSoundFont(buffer) {
  if (buffer.length < 12) throw new Sf2Error("file is too small to be a SoundFont");
  if (FOUR_CC(buffer, 0) !== "RIFF" || FOUR_CC(buffer, 8) !== "sfbk") {
    throw new Sf2Error("not a SoundFont2 file (missing RIFF/sfbk)");
  }
  const rootEnd = Math.min(8 + buffer.readUInt32LE(4), buffer.length);
  const list = findChunk(buffer, 12, rootEnd, "LIST");
  if (!list) throw new Sf2Error("SoundFont has no LIST chunk");
  const pdta = findChunk(buffer, list.start, rootEnd, "LIST");
  // Walk top-level LIST chunks: first is INFO, the last contains pdta.
  let pos = 12;
  let infoName = null;
  let pdtaChunk = null;
  while (pos + 8 <= rootEnd) {
    const id = FOUR_CC(buffer, pos);
    const size = buffer.readUInt32LE(pos + 4);
    if (id === "LIST") {
      const listId = FOUR_CC(buffer, pos + 8);
      if (listId === "INFO") {
        const inam = findChunk(buffer, pos + 12, pos + 8 + size, "INAM");
        if (inam) infoName = buffer.toString("latin1", inam.start, inam.start + Math.min(inam.size, 255)).replace(/\0+$/, "");
      } else if (listId === "pdta") {
        pdtaChunk = { start: pos + 12, end: pos + 8 + size };
      }
    }
    pos += 8 + size + (size % 2);
  }
  if (!pdtaChunk) throw new Sf2Error("SoundFont has no preset header chunk (pdta/phdr)");
  const phdr = findChunk(buffer, pdtaChunk.start, pdtaChunk.end, "phdr");
  if (!phdr || phdr.size < 38) throw new Sf2Error("SoundFont preset header chunk is malformed");
  const presets = [];
  const recordSize = 38;
  const records = Math.floor(phdr.size / recordSize);
  for (let i = 0; i < records; i += 1) {
    const off = phdr.start + i * recordSize;
    const name = buffer.toString("latin1", off, off + 20).replace(/\0+$/, "").trim();
    const preset = buffer.readUInt16LE(off + 20);
    const bank = buffer.readUInt16LE(off + 22);
    if (name === "EOP" || name === "") continue;
    presets.push({ bank, preset: preset & 0x7f, name });
  }
  return { name: infoName || null, presets };
}

/** Enumerate soundfonts in a directory (non-recursive). */
export async function listSoundFontFiles(dir) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isFile() || !/\.sf2$/i.test(e.name)) continue;
    const stat = await fs.stat(path.join(dir, e.name)).catch(() => null);
    if (stat) out.push({ name: e.name, size: stat.size, mtime: stat.mtime.toISOString() });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
