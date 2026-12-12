import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listInstruments } from "../src/instruments.js";
import { parseSoundFont, GM_DRUM_MAP } from "../src/sf2.js";

const run = promisify(execFile);

// ── build a minimal-but-valid synthetic SF2 for tests ────────────────────
function makeSf2({ presets, inam }) {
  const le = (buf, val, off) => buf.readUInt16LE(off) === undefined;
  void le;
  const presetRecord = (name, preset, bank) => {
    const b = Buffer.alloc(38);
    Buffer.from(name, "latin1").subarray(0, 20).copy(b, 0);
    b.writeUInt16LE(preset, 20);
    b.writeUInt16LE(bank, 22);
    return b;
  };
  const phdr = Buffer.concat([...presets.map((p) => presetRecord(p[0], p[1], p[2])), presetRecord("EOP", 0, 0)]);
  const inamRec = (() => {
    const text = Buffer.from(inam + "\0", "latin1");
    const head = Buffer.from("INAM", "latin1");
    const size = Buffer.alloc(4);
    size.writeUInt32LE(text.length, 0);
    const padded = text.length % 2 ? Buffer.concat([text, Buffer.alloc(1)]) : text;
    return Buffer.concat([head, size, padded]);
  })();
  const infoList = Buffer.concat([Buffer.from("INFO", "latin1"), inamRec]);
  const pdtaList = (() => {
    const head = Buffer.from("pdta", "latin1");
    const phdrHead = Buffer.from("phdr", "latin1");
    const size = Buffer.alloc(4);
    size.writeUInt32LE(phdr.length, 0);
    return Buffer.concat([head, phdrHead, size, phdr]);
  })();
  const wrapList = (payload) => {
    const head = Buffer.from("LIST", "latin1");
    const size = Buffer.alloc(4);
    size.writeUInt32LE(payload.length, 0);
    return Buffer.concat([head, size, payload]);
  };
  const lists = Buffer.concat([wrapList(infoList), wrapList(pdtaList)]);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(4 + lists.length, 0); // sfbk + lists
  return Buffer.concat([Buffer.from("RIFF", "latin1"), riffSize, Buffer.from("sfbk", "latin1"), lists]);
}

test("sf2 parser reads presets from a synthesized font", () => {
  const sf2 = makeSf2({ presets: [["Acoustic Grand Piano", 0, 0], ["Marimba", 12, 0], ["Standard Kit", 0, 128]], inam: "Test Font" });
  const parsed = parseSoundFont(sf2);
  assert.equal(parsed.name, "Test Font");
  assert.equal(parsed.presets.length, 3);
  assert.deepEqual(parsed.presets[2], { bank: 128, preset: 0, name: "Standard Kit" });
});

test("sf2 parser refuses non-SoundFont files", () => {
  assert.throws(() => parseSoundFont(Buffer.from("GIF89a0000000000")), /SoundFont2|RIFF/);
  const junk = Buffer.alloc(64);
  assert.throws(() => parseSoundFont(junk), /SoundFont2|RIFF/);
});

test("listInstruments reports fonts with presets and the GM drum map", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sf2-dir-"));
  await fs.writeFile(path.join(dir, "Test-GS.sf2"), makeSf2({ presets: [["Piano", 0, 0], ["Kit", 0, 128]], inam: "Test" }));
  const config = { soundfontDir: dir, builtinSoundfontDir: path.join(dir, "does-not-exist"), defaultSoundfont: "Test-GS.sf2" };
  const result = await listInstruments({ config });
  assert.equal(result.count, 1);
  assert.equal(result.fonts[0].presets[0].name, "Piano");
  assert.equal(result.fonts[0].drums.notes.length, GM_DRUM_MAP.length);
  const one = await listInstruments({ config, soundfont: "test-gs.sf2" });
  assert.equal(one.name, "Test-GS.sf2");
  await assert.rejects(() => listInstruments({ config, soundfont: "nope.sf2" }), /not available|installed/);
  await assert.rejects(() => listInstruments({ config, soundfont: "../etc/passwd.sf2" }), /file name, not a path/);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("ffmpeg is available in the dev environment (feature probe)", async () => {
  try {
    await run("ffmpeg", ["-version"]);
  } catch {
    assert.skip("ffmpeg not on PATH in this environment; post-chain coverage limited to CI containers");
  }
});
