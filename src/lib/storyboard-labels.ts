import { Buffer } from "node:buffer";

import type { StoryboardFrame } from "../primitives/storyboards.ts";

import { LABEL_GLYPH_ADVANCE, LABEL_GLYPHS_BASE64 } from "./storyboard-label-glyphs.ts";

const STRIP_HEIGHT = 22;
const PADDING = 4;
const JPEG_QUALITY = 85;

/** The label drawn on a frame: its 1-based position in reading order. */
export function storyboardFrameLabel(index: number): string {
  return `#${index + 1}`;
}

const LABEL_GLYPHS = Object.fromEntries(
  Object.entries(LABEL_GLYPHS_BASE64).map(([char, png]) => [char, Buffer.from(png, "base64")]),
);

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

  // Raw pixels are stored row by row, so each row of tiles is a contiguous slice.
  const rowBytes = info.width * tileHeight * info.channels;
  const rowLayers = Array.from({ length: rows }, (_, row) => ({
    input: data.subarray(row * rowBytes, (row + 1) * rowBytes),
    raw: { width: info.width, height: tileHeight, channels: info.channels },
    left: 0,
    top: row * (tileHeight + STRIP_HEIGHT),
  }));
  const labelLayers = frames.flatMap((frame, index) =>
    [...storyboardFrameLabel(index)].map((char, position) => ({
      input: LABEL_GLYPHS[char],
      left: frame.column * tileWidth + PADDING + position * LABEL_GLYPH_ADVANCE,
      top: frame.row * (tileHeight + STRIP_HEIGHT) + tileHeight + PADDING,
    })));

  const labeled = await sharp({ create: { width: info.width, height: rows * (tileHeight + STRIP_HEIGHT), channels: 3, background: "#ffffff" } })
    .composite([...rowLayers, ...labelLayers])
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  return new Uint8Array(labeled);
}
