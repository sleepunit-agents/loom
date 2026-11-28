/** What the `file` brick draws of one file (docs/specs/boards.md, "The file brick"): decided on the server from the
 * file's name, the type it is said to be and its bytes, never from anything the page or the board says. The brick
 * holds a reference only; the page is told what to draw, and the words of a markdown or text file within its bound.
 *
 * An image is drawn only when the type it is said to be (the type the note stored, or else the one its name says) is
 * the type its first bytes are: a PNG said to be a JPEG, a page of HTML said to be a PNG and an image with no type
 * at all are not drawn. SVG is never drawn: it can hold script and remote references, so it is a download. */

/** The largest image drawn: 5 MiB. A larger one is a download. */
export const IMAGE_DRAWN_MAX = 5 * 1024 * 1024;
/** The largest markdown or text file drawn: 500 KiB of UTF-8. A larger one is a download. */
export const TEXT_DRAWN_MAX = 500 * 1024;

export type Drawing = 'image' | 'markdown' | 'text' | 'download';
/** Why a file is a download only: past its bound (`large`), SVG (`svg`), an image whose bytes are not the type it is
 * said to be (`mismatch`), bytes that are not UTF-8 text (`binary`), or a type loom does not draw (`type`). */
export type DownloadWhy = 'large' | 'svg' | 'mismatch' | 'binary' | 'type';
export interface FileDrawing {
  drawing: Drawing;
  /** The type the file is served as when drawn: an image's own (its bytes'), `text/markdown` or `text/plain`. A
   * download's is the type it was said to be, for the page's words only: a download is always served as
   * `application/octet-stream`. */
  type: string;
  why: DownloadWhy | null;
  /** The words of a markdown or text file drawn; null for anything else. */
  text: string | null;
}

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
const byExtension: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  md: 'text/markdown', markdown: 'text/markdown',
};
/** Names of text and code drawn as text: plain text, logs, data and the languages a house is likely to hold. */
const textExtensions = new Set(('txt text log csv tsv json jsonl ndjson yaml yml toml ini cfg conf env xml html htm css scss less '
  + 'js mjs cjs jsx ts mts cts tsx py rb go rs java kt swift c h cc cpp hpp cs php pl lua sh bash zsh fish ps1 sql graphql gql '
  + 'proto diff patch lock tf hcl nix dockerfile makefile gitignore editorconfig vue svelte astro r jl ex exs erl hs ml scala clj '
  + 'dart zig v el vim tex rst adoc org').split(' '));
const extension = (name: string) => { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''; };

/** The type a stored type names, lower case and without its parameters; `image/jpg` is `image/jpeg`. */
export function normalType(type: string | null | undefined): string | null {
  const t = type?.split(';')[0].trim().toLowerCase();
  if (!t) return null;
  return t === 'image/jpg' || t === 'image/pjpeg' ? 'image/jpeg' : t;
}
/** The type a file is said to be: the stored one, else the one its name's extension gives; null when neither says. */
export function claimedType(name: string, stored?: string | null): string | null {
  return normalType(stored) ?? byExtension[extension(name)] ?? null;
}

/** The image type the first bytes are, by their magic numbers; null for anything else. */
export function sniffImage(bytes: Uint8Array): ImageType | null {
  const at = (offset: number, ...values: number[]) => values.every((v, i) => bytes[offset + i] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}
/** Bytes that open as SVG, whatever they are said to be (an XML prolog or a comment before it included). */
const looksSvg = (bytes: Uint8Array) => /^(?:﻿)?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>]*>\s*)?<svg[\s>]/i
  .test(new TextDecoder().decode(bytes.subarray(0, 4096)));

/** The words of a file that is UTF-8 text with no NUL, or null. A byte order mark is dropped. */
function asText(bytes: Uint8Array): string | null {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  return text.includes('\u0000') ? null : text.replace(/^﻿/, '');
}

const textType = (claimed: string | null) => claimed !== null && (claimed.startsWith('text/') || /^application\/(json|xml|yaml|x-yaml|toml|javascript|x-sh|sql|graphql)$/.test(claimed) || /\+(json|xml)$/.test(claimed));

/** What the brick draws of a file. `size` is the file's whole size; `bytes` are the bytes read of it (all of them,
 * for a size within any drawn bound). */
export function decide(name: string, stored: string | null | undefined, bytes: Uint8Array, size: number = bytes.byteLength): FileDrawing {
  const claimed = claimedType(name, stored);
  const download = (why: DownloadWhy): FileDrawing => ({ drawing: 'download', type: claimed ?? 'application/octet-stream', why, text: null });
  if (claimed === 'image/svg+xml' || looksSvg(bytes)) return download('svg');
  const sniffed = sniffImage(bytes);
  if (sniffed || (claimed && claimed.startsWith('image/'))) {
    if (!sniffed || claimed !== sniffed) return download(sniffed || IMAGE_TYPES.includes(claimed as ImageType) ? 'mismatch' : 'type');
    return size > IMAGE_DRAWN_MAX ? download('large') : { drawing: 'image', type: sniffed, why: null, text: null };
  }
  const ext = extension(name);
  const markdown = claimed === 'text/markdown' || claimed === 'text/x-markdown';
  const named = markdown || textType(claimed) || textExtensions.has(ext) || textExtensions.has(name.toLowerCase()) || (claimed === null && ext === '');
  if (!named) return download('type');
  if (size > TEXT_DRAWN_MAX) return download('large');
  const text = asText(bytes);
  if (text === null) return download('binary');
  return markdown ? { drawing: 'markdown', type: 'text/markdown', why: null, text } : { drawing: 'text', type: 'text/plain', why: null, text };
}
