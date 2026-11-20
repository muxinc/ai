import { Buffer } from "node:buffer";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { StoryboardFrame } from "../primitives/storyboards.ts";

import { LABEL_FONT_BASE64, LABEL_FONT_FAMILY } from "./storyboard-label-font.ts";

const STRIP_HEIGHT = 22;
const PADDING = 4;
const FONT_SIZE = 13;
const JPEG_QUALITY = 85;

/** The label drawn on a frame: its 1-based position in reading order. */
export function storyboardFrameLabel(index: number): string {
  return `#${index + 1}`;
}

// Keeps the system's fonts available to other text rendering in the process.
const FONTCONFIG = `<?xml version="1.0"?>
<fontconfig><include ignore_missing="yes">/etc/fonts/fonts.conf</include></fontconfig>
`;

let fontDir: string | undefined;
let fontconfigReady = false;

// Serverless functions have no system fonts, so labels are drawn with a bundled one.
function labelFontDir(): string {
  if (!fontDir) {
    fontDir = mkdtempSync(join(tmpdir(), "mux-ai-"));
    writeFileSync(join(fontDir, "label-font.ttf"), Buffer.from(LABEL_FONT_BASE64, "base64"));
    writeFileSync(join(fontDir, "fonts.conf"), FONTCONFIG);
  }
  return fontDir;
}

// Fontconfig reads FONTCONFIG_FILE once, at a process's first text render, and
// prints an error to stderr when it finds no config file. The variable is set
// only while that render runs.
/* eslint-disable node/no-process-env */
async function initFontconfig(configFile: string, render: () => Promise<unknown>): Promise<void> {
  if (fontconfigReady)
    return;
  const unset = process.env.FONTCONFIG_FILE === undefined;
  if (unset)
    process.env.FONTCONFIG_FILE = configFile;
  try {
    await render();
  } finally {
    if (unset)
      delete process.env.FONTCONFIG_FILE;
  }
  fontconfigReady = true;
}
/* eslint-enable node/no-process-env */

/**
 * Adds a white strip below each row of the storyboard and writes each frame's
 * label (see {@link storyboardFrameLabel}) in black under its tile, then
 * returns the image as a JPEG. The frames are in reading order, as
 * {@link getStoryboardFrames} returns them for the same image.
 */
export async function labelStoryboardFrames(storyboard: Uint8Array, frames: StoryboardFrame[]): Promise<Uint8Array> {
  // Imported here so a platform where sharp can't load falls back to an unlabeled storyboard.
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(storyboard).raw().toBuffer({ resolveWithObject: true });
  const { width: tileWidth, height: tileHeight } = frames[0];
  const rows = frames[frames.length - 1].row + 1;
  const columns = Math.max(...frames.map(frame => frame.column)) + 1;
  if (info.height !== rows * tileHeight || info.width < columns * tileWidth) {
    throw new Error(`Storyboard is ${info.width}x${info.height}, which doesn't fit its ${tileWidth}x${tileHeight} frame grid`);
  }

  const dir = labelFontDir();
  const renderLabel = (index: number) => sharp({
    text: { text: storyboardFrameLabel(index), font: `${LABEL_FONT_FAMILY} ${FONT_SIZE}`, fontfile: join(dir, "label-font.ttf"), dpi: 72, rgba: true },
  }).png().toBuffer();
  await initFontconfig(join(dir, "fonts.conf"), () => renderLabel(0));
  // Raw pixels are stored row by row, so each row of tiles is a contiguous slice.
  const rowBytes = info.width * tileHeight * info.channels;
  const rowLayers = Array.from({ length: rows }, (_, row) => ({
    input: data.subarray(row * rowBytes, (row + 1) * rowBytes),
    raw: { width: info.width, height: tileHeight, channels: info.channels },
    left: 0,
    top: row * (tileHeight + STRIP_HEIGHT),
  }));
  const labelLayers = await Promise.all(frames.map(async (frame, index) => ({
    input: await renderLabel(index),
    left: frame.column * tileWidth + PADDING,
    top: frame.row * (tileHeight + STRIP_HEIGHT) + tileHeight + PADDING,
  })));

  const labeled = await sharp({ create: { width: info.width, height: rows * (tileHeight + STRIP_HEIGHT), channels: 3, background: "#ffffff" } })
    .composite([...rowLayers, ...labelLayers])
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  return new Uint8Array(labeled);
}
