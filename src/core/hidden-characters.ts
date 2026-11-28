/** Characters that reorder or hide text, and how a name is drawn with them shown: the one list the `file` brick's
 * page (web/src/boards/bricks-file.tsx) and its download's name (src/pieces/files/board-file.ts, `dispositionName`)
 * both use, so a file's name can never look like another, on the board or as the browser saves it.
 *
 * This module has NO imports, so the boards page and the server load the same file and nothing else with it; the
 * page's bundle guard checks that it stays so (web/boards-guard.ts).
 *
 * The list: every control and format character (Unicode Cc and Cf, the classes a single clean line refuses,
 * core/line-name.ts: bidi controls, zero-width characters, the soft hyphen, the Mongolian vowel separator, a byte
 * order mark, interlinear annotation marks, the tag characters in use), the line and paragraph separators
 * (U+2028-2029), the combining grapheme joiner (U+034F, which is not Cf) and the whole tag block (U+E0000-E007F,
 * unassigned ones included). One class, matched a character at a time: it cannot backtrack. */
export const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\u034f\u2028\u2029\u{e0000}-\u{e007f}]/gu;

/** `text` with every hidden character shown as a visible mark, `[U+202E]` (`[U+E0041]` past the first plane). */
export const markHidden = (text: string) =>
  text.replace(HIDDEN_CHARACTERS, (c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);
