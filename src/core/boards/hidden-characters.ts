/** Characters that reorder or hide text, and how a name is drawn with them shown: the one list the `file` brick's
 * page (web/src/boards/bricks-file.tsx) and its download's name (src/pieces/files/board-file.ts, `dispositionName`)
 * both use, so a file's name can never look like another, on the board or as the browser saves it.
 *
 * This module has NO imports, so the boards page and the server load the same file and nothing else with it; the
 * page's bundle guard checks that it stays so (web/boards-guard.ts).
 *
 * The list: bidi controls (U+061C, U+200E–200F, U+202A–202E, U+2066–2069); zero-width and invisible characters
 * (U+00AD soft hyphen, U+034F combining grapheme joiner, U+180E Mongolian vowel separator, U+200B–200D, U+2060–2064,
 * U+FEFF); the line and paragraph separators (U+2028–2029); interlinear annotation marks (U+FFF9–FFFB); and the tag
 * characters (U+E0000–E007F). One class, matched a character at a time: it cannot backtrack. */
export const HIDDEN_CHARACTERS = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** `text` with every hidden character shown as a visible mark, `[U+202E]` (`[U+E0041]` past the first plane). */
export const markHidden = (text: string) =>
  text.replace(HIDDEN_CHARACTERS, (c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);
