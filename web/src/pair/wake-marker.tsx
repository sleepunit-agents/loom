/** A wake in the conversation (src/core/conversations/wakes.ts): a marker, not a message from anybody. It says what woke
 * the agent and when, links the pull request, the session and the watch's own brick, and says on whose word the woken
 * turn works: the member whose chain it is on, or nobody's (a watch set on no chain, or past the hourly cap). */
import type { CommsWake } from '../pieces/comms-view/model';

const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
/** What happened, in loom's words: "#2401 merged", "#2401 checks failing", "review CLEAR", "session done". */
export function wakeWhat(w: CommsWake): string {
  const pull = w.number ? '#' + w.number : w.change ? '#' + (w.change.split('#').at(-1) ?? '') : 'pull request';
  switch (w.event) {
    case 'merged': case 'closed': return pull + ' ' + w.event;
    case 'checks': return pull + ' checks ' + (w.outcome ?? 'finished');
    case 'verdict': return 'review ' + (w.outcome ?? 'ended');
    default: return 'session ' + (w.outcome ?? 'ended');
  }
}
/** On whose word the woken turn works. */
export function wakeWord(w: CommsWake): string {
  if (w.word) return 'On ' + w.word + '’s word' + (w.chainAt ? ', in the chain they started at ' + clock(w.chainAt) : '') + (w.links ? ' · link ' + w.links : '');
  return w.capped ? 'Past the hourly cap of wakes: on nobody’s word until you write' : 'On nobody’s word: it can report, not act';
}
const chip = (place: object, label: string) => (
  <button type="button" className="board-chip pair-wake-chip" data-place={JSON.stringify(place)}>{label}</button>
);
export function WakeMarker({ wake, at }: { wake: CommsWake; at: string }) {
  return (
    <div role="note" className="pair-wake" aria-label={'Woken: ' + wakeWhat(wake)}>
      <p className="pair-wake-line">
        Woken · {wakeWhat(wake)} · <time dateTime={at}>{clock(at)}</time>{' '}
        {wake.change && chip({ brick: 'pull', params: { change: wake.change } }, 'Pull request')}
        {wake.session && chip({ brick: 'session', params: { session: wake.session } }, 'Session')}
        {chip({ brick: 'trigger', params: { trigger: wake.trigger } }, 'Watch')}
      </p>
      <small className="pair-wake-word">{wakeWord(wake)}</small>
    </div>
  );
}
