/** Where the `file` brick's bytes are on loom's own origin (docs/specs/boards.md, "The file brick"):
 * `/api/boards/file`, asked with the brick's own parameters and nothing else. `image` is an image drawn on the
 * board; `download` is any file loom serves, attached. Nothing is ever loaded from another origin. The gallery's
 * build puts its own in the place of this file (web/vite.gallery.config.ts), so its scenes draw fixture images. */
export const FILE_KEYS = ['agent', 'note', 'name', 'change', 'repository', 'commit', 'path'] as const;
export type FileSourceParams = Partial<Record<(typeof FILE_KEYS)[number], string>>;

export function fileAddress(source: FileSourceParams, as: 'image' | 'download'): string {
  const query = new URLSearchParams();
  for (const key of FILE_KEYS) if (source[key] !== undefined) query.set(key, source[key]!);
  query.set('as', as);
  return '/api/boards/file?' + query.toString();
}
