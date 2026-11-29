/** Characters that reorder or hide text, and how a name is drawn with them shown: the one list the `file` brick's
 * page (web/src/boards/bricks-file.tsx) and its download's name (src/pieces/files/board-file.ts, `dispositionName`)
 * both use, so a file's name can never look like another, on the board or as the browser saves it.
 *
 * This module has NO imports, so the boards page and the server load the same file and nothing else with it; the
 * page's bundle guard checks that it stays so (web/boards-guard.ts).
 *
 * The list: every control and format character (Unicode Cc and Cf, the classes a single clean line refuses,
 * core/line-name.ts: bidi controls, zero-width characters, the soft hyphen, a byte order mark, interlinear annotation
 * marks), every Default_Ignorable_Code_Point (DerivedCoreProperties.txt: the combining grapheme joiner U+034F, the
 * Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the variation selectors U+FE00-FE0F and U+E0100-E01EF, the
 * Mongolian free variation selectors, the whole tag block U+E0000-E007F and the rest of U+E0000-E0FFF, unassigned ones
 * included), the line and paragraph separators (U+2028-2029) and the braille blank (U+2800), which draws as nothing
 * but is in none of those. The property escape is the runtime's own Unicode data (ES2018, in every browser the page
 * runs in and in Node), so the list follows Unicode as the runtime does. One class, matched a character at a time:
 * it cannot backtrack. */
export const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu;

/** `text` with every hidden character shown as a visible mark, `[U+202E]` (`[U+E0041]` past the first plane). */
export const markHidden = (text: string) =>
  text.replace(HIDDEN_CHARACTERS, (c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);
