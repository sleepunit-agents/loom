/** Where a `file` brick's file is (docs/specs/boards.md, "The file brick"): a reference, never its content. One of
 *
 * - a note's attachment: the agent whose note it is, the note's path and the file's name (`agent`, `note`, `name`);
 * - a file of a pull request at the head loom last read for it (`change`, `path`);
 * - a file of a repository at one commit (`repository`, `commit`, `path`).
 *
 * The same shapes are the brick's parameters, the read's arguments and the download address's query, so what the
 * board holds is exactly what the server is asked. */
import { z } from 'zod';
import { FILE_NAME, NOTE_PATH, NOTE_PATH_MAX } from '../../notes.js';
import { repositoryPathOk } from '../changes/github-file.js';

const agent = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const note = z.string().max(NOTE_PATH_MAX).regex(NOTE_PATH);
const name = z.string().regex(FILE_NAME);
/** As `change` in the bricks' kit: `github:owner/repo#number`, lower case. */
const change = z.string().max(120).regex(/^github:[a-z0-9._-]+\/[a-z0-9._-]+#[1-9]\d*$/);
/** A repository as loom stores it on a change: `owner/repo`, lower case. */
const repository = z.string().max(120).regex(/^[a-z0-9._-]+\/[a-z0-9._-]+$/).refine(r => !r.split('/').some(part => /^\.+$/.test(part)));
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const path = z.string().max(1000).refine(repositoryPathOk, { message: 'A path in the repository: segments of at most 255 characters, none empty or of dots alone' });

export const noteSource = z.object({ agent, note, name }).strict();
export const changeSource = z.object({ change, path }).strict();
export const commitSource = z.object({ repository, commit, path }).strict();
export const fileSource = z.union([noteSource, changeSource, commitSource]);
export type FileSource = z.infer<typeof fileSource>;

/** The brick's parameters: every one optional, and together either one whole source or none. A brick that names
 * none draws the same quiet line as a missing file. */
export const fileParams = z.object({
  agent: agent.optional(), note: note.optional(), name: name.optional(),
  change: change.optional(), repository: repository.optional(), commit: commit.optional(), path: path.optional(),
}).strict().refine(p => Object.keys(p).length === 0 || fileSource.safeParse(p).success,
  { message: 'Name one file: agent, note and name (a note\'s file); change and path (a pull request\'s file); or repository, commit and path' });

/** The file's own name: a note's file's name, or the last segment of a repository's path. */
export const fileName = (source: FileSource) => 'name' in source ? source.name : source.path.slice(source.path.lastIndexOf('/') + 1);
