import { fileParams } from '../../../pieces/files/source.js';
import { brick } from './kit.js';

// A file the agent wants the member to look at, by reference only: the board holds where it is, never what is in it.
// The page draws it by its type (docs/specs/boards.md, "The file brick"); the member may download it. No action.
export default brick({ name: 'file', big: true,
  shows: 'One file, drawn by its type: an image fitted to the brick, markdown as a reply is, text and code with line numbers; anything else, or anything too large, as its name, type, size and a download. Name a note\'s file (agent, note, name: write the note and attach the file with `loom note write` and `loom note attach` first), a pull request\'s file at its head (change, path) or a repository\'s file at a commit (repository as owner/repo, commit as its 40-character id, path). It shows only what the member may read where the file lives.',
  params: fileParams, references: {}, actions: {} });
