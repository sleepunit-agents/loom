/** The `file` brick's scenes: an image, a markdown file, code, a download only (an SVG), an image past its bound, a
 * repository file loom does not bring, one that could not be read, and a missing one. The image is the gallery's
 * own (../fake-file-address.ts), drawn in place of loom's address. Fictional throughout. */
import type { BrickScenes } from '../scenes';
import { galleryImageBytes } from '../fake-file-address';

const note = (name: string) => ({ agent: 'art', note: 'shots/2026-11-28-file-brick', name });
const file = (over: object) => ({ BrickFile: { file: { state: 'file', why: null, text: null, download: true, ...over } } });
const readme = [
  '# Pump readings',
  '',
  'The pump at the **north pond** is read twice an hour, and an alert goes out when two readings in a row are low.',
  '',
  '- Low is under *1.2 bar* for two readings',
  '- A missed reading is retried once (t-2290)',
  '- Readings older than 14 days are dropped',
  '',
  '## Why twice',
  '',
  'One low reading is usually a bubble in the line. See [the field guide](https://example.com/pump-guide) for more.',
  '',
  '```ts',
  'const low = (bar: number) => bar < 1.2;',
  '```',
  '',
  '<script>alert("never run")</script>',
].join('\n');
const code = [
  "import { reading } from './sensor';",
  '',
  '/** Two low readings in a row raise the alert; one is a bubble in the line. */',
  'export function lowTwice(readings: readonly number[], floor = 1.2): boolean {',
  '  for (let i = 1; i < readings.length; i++) {',
  '    if (readings[i - 1] < floor && readings[i] < floor) return true;',
  '  }',
  '  return false;',
  '}',
  '',
  'export const describe = (bar: number) => bar < 1.2 ? `low: ${bar.toFixed(2)} bar, under the floor of the north pond pump, which is checked twice an hour` : `fine: ${bar.toFixed(2)} bar`;',
  '',
  'export async function readTwice(): Promise<number[]> {',
  '  return [await reading(), await reading()];',
  '}',
].join('\n') + '\n';

export const scenes: BrickScenes[] = [
  { brick: 'file', scenes: [
    { name: 'image', params: note('pond-at-dusk.png'), data: file({ name: 'pond-at-dusk.png', drawing: 'image', type: 'image/png', bytes: galleryImageBytes('pond-at-dusk.png') }) },
    { name: 'image-full', params: note('pond-at-dusk.png'), only: ['primary'], press: ['Open pond-at-dusk.png at full size'], data: file({ name: 'pond-at-dusk.png', drawing: 'image', type: 'image/png', bytes: galleryImageBytes('pond-at-dusk.png') }) },
    { name: 'markdown', params: note('pump-readings.md'), data: file({ name: 'pump-readings.md', drawing: 'markdown', type: 'text/markdown', text: readme, bytes: readme.length }) },
    { name: 'code', params: { change: 'github:hollow-lane/irrigation-controller#41', path: 'src/pressure/low-twice.ts' },
      data: file({ name: 'low-twice.ts', drawing: 'text', type: 'text/plain', text: code, bytes: code.length }) },
    { name: 'download-only', params: note('pump-diagram.svg'), data: file({ name: 'pump-diagram.svg', drawing: 'download', type: 'image/svg+xml', why: 'svg', bytes: 18_402 }) },
    { name: 'too-large', params: note('field-survey.png'), data: file({ name: 'field-survey.png', drawing: 'download', type: 'image/png', why: 'large', bytes: 7_340_032 }) },
    { name: 'not-brought', params: { repository: 'hollow-lane/irrigation-controller', commit: '3f9c2a1b7d4e5f60718293a4b5c6d7e8f9012345', path: 'models/flow.onnx' }, only: ['primary', 'side'],
      data: file({ name: 'flow.onnx', drawing: 'download', type: 'application/octet-stream', why: 'large', bytes: null, download: false }) },
    { name: 'unavailable', params: { change: 'github:hollow-lane/irrigation-controller#41', path: 'docs/wiring.md' }, only: ['side'],
      data: { BrickFile: { file: { state: 'unavailable', name: 'wiring.md', drawing: null, type: null, why: null, text: null, bytes: null, download: false } } } },
    { name: 'missing', params: note('gone.png'), data: { BrickFile: { file: null } } },
  ] },
];
