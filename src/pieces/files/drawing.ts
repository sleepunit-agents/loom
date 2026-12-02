/** What the `file` brick draws of one file (docs/specs/boards.md, "The file brick"): decided on the server from the
 * file's name, the type it is said to be and its bytes, never from anything the page or the board says. The brick
 * holds a reference only; the page is told what to draw, and the words of a markdown or text file within its bound.
 *
 * An image is drawn only when the type it is said to be (the type the note stored, or else the one its name says) is
 * the type its first bytes are: a PNG said to be a JPEG, a page of HTML said to be a PNG and an image with no type
 * at all are not drawn. SVG is never drawn (a `.svg` name, an SVG type or SVG bytes, whatever the others say): it can
 * hold script and remote references, so it is a download. */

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
/** A name's extension's type. A Map, never an object literal: an extension is anybody's text, and `constructor` or
 * `__proto__` looked up on an object would find what every object inherits. */
const byExtension: ReadonlyMap<string, string> = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'], ['svg', 'image/svg+xml'],
  ['md', 'text/markdown'], ['markdown', 'text/markdown'],
]);
/** Extensions that name SVG: such a name is never drawn, whatever its stored type or its bytes say. */
const SVG_EXTENSIONS: ReadonlySet<string> = new Set(['svg', 'svgz']);
/** Names of text and code drawn as text: plain text, logs, data and the languages a house is likely to hold. */
const textExtensions = new Set(('txt text log csv tsv json jsonl ndjson yaml yml toml ini cfg conf env xml html htm css scss less '
  + 'js mjs cjs jsx ts mts cts tsx py rb go rs java kt swift c h cc cpp hpp cs php pl lua sh bash zsh fish ps1 sql graphql gql '
  + 'proto diff patch lock tf hcl nix dockerfile makefile gitignore editorconfig vue svelte astro r jl ex exs erl hs ml scala clj '
  + 'dart zig v el vim tex rst adoc org').split(' '));
const extension = (name: string) => { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''; };

/** The longest type taken: 255 characters. */
export const TYPE_MAX = 255;
/** The type a stored type names, lower case and without its parameters; `image/jpg` is `image/jpeg`. */
export function normalType(type: string | null | undefined): string | null {
  // A type longer than a media type can be (127 letters a side, RFC 6838) is no type: a note's stored type is the
  // agent's own words, and only a bounded one is ever drawn.
  // The bound is on the whole stored type, its parameters included, before anything else is done with it.
  if (!type || type.length > TYPE_MAX) return null;
  const t = type.split(';')[0].trim().toLowerCase();
  if (!t) return null;
  return t === 'image/jpg' || t === 'image/pjpeg' ? 'image/jpeg' : t;
}
/** The type a file is said to be: the stored one, else the one its name's extension gives; null when neither says. */
export function claimedType(name: string, stored?: string | null): string | null {
  return normalType(stored) ?? byExtension.get(extension(name)) ?? null;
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
/** How far into a file the SVG sniff looks: 4 KiB. A prolog, comments and a doctype longer than that before `<svg`
 * are not sniffed as SVG, and such a file is drawn only if its name and type say text or markdown. */
export const SVG_SNIFF_BYTES = 4096;
const isSpace = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c;
/** The index of `needle` in `bytes` at or after `from` and before `end`, or -1: a plain scan, at most
 * `(end - from) * needle.length` steps. */
function find(bytes: Uint8Array, needle: readonly number[], from: number, end: number): number {
  outer: for (let i = from; i + needle.length <= end; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
const ascii = (text: string) => [...text].map(c => c.charCodeAt(0));
const lower = (b: number) => (b >= 0x41 && b <= 0x5a ? b + 0x20 : b);
/** Whether `bytes` at `at` spell `word` in any case (ASCII). */
const startsWith = (bytes: Uint8Array, at: number, word: string, end: number) =>
  at + word.length <= end && [...word].every((c, i) => lower(bytes[at + i]) === c.charCodeAt(0));
const COMMENT_END = ascii('-->'), TAG_END = ascii('>'), SUBSET_OPEN = ascii('['), SUBSET_CLOSE = ascii(']');
/** Bytes that open as SVG, whatever they are said to be: after a byte order mark, then white space, an XML
 * declaration, comments and a doctype in any number and order, each skipped by index, `<svg` followed by white space,
 * `>` or `/`. No regular expression: one forward pass over at most `SVG_SNIFF_BYTES`, each byte looked at a bounded
 * number of times (a comment's or tag's end is searched for once, from where it starts), so hostile bytes cannot make
 * it slow. Anything else first (text, another tag, an unended comment) is not SVG. */
export function looksSvg(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.byteLength, SVG_SNIFF_BYTES);
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (at < end) {
    if (isSpace(bytes[at])) { at++; continue; }
    if (bytes[at] !== 0x3c) return false;
    if (startsWith(bytes, at, '<svg', end)) {
      const next = bytes[at + 4];
      // At the end of the window, `<svg` is taken as SVG: refusing to draw is the safe side.
      return next === undefined || at + 4 >= end || isSpace(next) || next === 0x3e || next === 0x2f;
    }
    const comment = startsWith(bytes, at, '<!--', end);
    if (!comment && !startsWith(bytes, at, '<?', end) && !startsWith(bytes, at, '<!doctype', end)) return false;
    let close = comment ? find(bytes, COMMENT_END, at + 4, end) : find(bytes, TAG_END, at + 2, end);
    // A doctype's internal subset (`<!DOCTYPE svg [ <!ENTITY …> ]>`) holds `>`: its end is the `>` after its `]`.
    const subset = comment || close < 0 ? -1 : find(bytes, SUBSET_OPEN, at + 2, close);
    if (subset >= 0) { const shut = find(bytes, SUBSET_CLOSE, subset + 1, end); close = shut < 0 ? -1 : find(bytes, TAG_END, shut + 1, end); }
    // An unended comment, declaration or doctype within the window.
    if (close < 0) return false;
    at = close + (comment ? COMMENT_END.length : TAG_END.length);
  }
  return false;
}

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
  // SVG by its name, by the type it is said to be, or by its bytes: each alone is enough.
  if (SVG_EXTENSIONS.has(extension(name)) || claimed === 'image/svg+xml' || looksSvg(bytes)) return download('svg');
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

/** What the side form asks for of a markdown or text file: its first 40 lines, at most 8 KiB of UTF-8 of them. The
 * server decides this bound, not the page; the side form draws at most twelve lines of it. */
export const EXCERPT_LINES = 40;
export const EXCERPT_BYTES = 8 * 1024;
/** The first `EXCERPT_LINES` lines of a text within `EXCERPT_BYTES`, cut at a whole character. */
export function excerpt(text: string): string {
  let lines = 0, at = 0;
  // A plain scan for line ends, stopping at the bound: never a split of the whole text.
  while (at < text.length && lines < EXCERPT_LINES) { const nl = text.indexOf('\n', at); if (nl < 0) { at = text.length; break; } at = nl + 1; lines++; }
  const head = text.slice(0, Math.min(at, EXCERPT_BYTES));
  const bytes = new TextEncoder().encode(head);
  return bytes.byteLength <= EXCERPT_BYTES ? head : new TextDecoder().decode(bytes.subarray(0, EXCERPT_BYTES), { stream: true });
}
