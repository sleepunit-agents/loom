/** Where a card of People leads on a board: an agent to its `agent` brick, a member to their `person` brick under
 * their member id (the slug of a card that says what a member owns), anyone else to theirs under `contact:`. A card
 * whose address a board cannot hold leads nowhere. Shared by the `people` brick and the command menu. */
import type { Place } from './brick-kit';

const slug = /^[a-z0-9][a-z0-9._-]{0,99}$/, agentId = /^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,119}$/;
export interface PlacedPerson { slug: string; kind: string; ownership?: unknown }
export const personPlace = (p: PlacedPerson): Place | undefined => p.kind === 'agent'
  ? (agentId.test(p.slug) ? { brick: 'agent', params: { agent: p.slug } } : undefined)
  : slug.test(p.slug) ? { brick: 'person', params: { person: (p.ownership ? 'member:' : 'contact:') + p.slug } } : undefined;
