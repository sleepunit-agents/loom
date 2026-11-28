/** The gallery's file address (development only): ../file-address.ts with an image answered from the gallery's
 * fixtures (./fixtures/files.ts) by its name, since no loom is behind the gallery. The gallery's build puts this
 * file in the place of the page's own (web/vite.gallery.config.ts). */
import { galleryImages } from './fixtures/files';
export { FILE_KEYS, type FileSourceParams } from '../file-address';
import type { FileSourceParams } from '../file-address';

export function fileAddress(source: FileSourceParams, as: 'image' | 'download'): string {
  return as === 'image' ? galleryImages[source.name ?? ''] ?? '' : '#download';
}
