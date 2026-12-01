/** When the agent's turn fails, the conversation says why and what the member can do (t-2467, t-2473): on the most
 * recent failed message, Resend, which sends the mail that is waiting again as it is (`comms.resend`); while loom is
 * trying again by itself, that instead. When the latest turns all failed at one stage, a banner over the chat says
 * so, with Resend and Dismiss stuck mail (`inbox.dismissResult` on each piece). loom reads all of it from its own
 * fixed reasons (`commsDeliveryTrouble`): never the conversation's words. */
import { useState } from 'react';
import { useDataQuery } from '../data/graphql';
import { memberOperation } from '../data/operation';
import { Button } from './ui/button';

type Turn = { job: string; stage: string | null; why: string; hint: string | null };
export type DeliveryTrouble = {
  working: boolean;
  retrying: { job: string; at: string | null; after: Turn | null } | null;
  stuck: string[];
  failed: Turn | null;
  streak: (Turn & { count: number }) | null;
};
export const deliveryTroubleQuery =
  'query PairDeliveryTrouble($id:String!){trouble:commsDeliveryTrouble(thread:$id){working retrying{job at after{job stage why hint}} stuck failed{job stage why hint} streak{job stage why hint count}}}';

/** `pause` for a page of older messages: the trouble is the conversation's now, read once, by its latest page. */
export function useDeliveryTrouble(thread: string, pause = false): DeliveryTrouble | null {
  const read = useDataQuery<{ trouble: DeliveryTrouble | null }>(deliveryTroubleQuery, { id: thread }, { pause });
  return read.status === 'live' ? read.data?.trouble ?? null : null;
}

/** The agent's name as the transcript says it. */
const agentName = (agent: string) => agent.charAt(0).toUpperCase() + agent.slice(1);
const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1) + (/[.!?]$/.test(words) ? '' : '.');
const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** One press, whatever happens to it: the command is named after the failure it answers, so a second press of the
 * same Resend replays the first one's answer instead of running again. `said` is what loom answered, when it is
 * worth saying: the failure pressed is no longer the latest, or loom started no turn and why. */
function useAct() {
  const [busy, setBusy] = useState(false), [error, setError] = useState(false), [said, setSaid] = useState<string | null>(null);
  const run = async (work: () => Promise<string | null | void>) => {
    if (busy) return;
    setBusy(true); setError(false); setSaid(null);
    try { setSaid((await work()) ?? null); } catch { setError(true); } finally { setBusy(false); }
  };
  return { busy, error, said, run };
}
type Resent = { resent: number; job: string | null; started: boolean; stale?: true; declined?: string };
/** Resend of the failure on screen: its job goes with it, and loom checks it is still the latest (`stale` if not). */
async function resend(thread: string, failed: string): Promise<string | null> {
  const answer = await memberOperation<Resent>('comms.resend', { thread, job: failed }, `resend:${failed}`);
  if (answer?.stale) return 'A newer turn has failed since. Resend that one.';
  if (answer?.declined) return `loom did not start a turn: ${answer.declined}.`;
  return null;
}

/** The failure line and its control: why the latest turn failed, and Resend; or that loom is already trying again.
 * Beside the most recent failed message, or, when that message is not on the latest page, at the foot of the chat. */
export function DeliveryFailed({ thread, trouble }: { thread: string; trouble: DeliveryTrouble | null }) {
  const act = useAct();
  if (trouble?.retrying) {
    const { at, after } = trouble.retrying;
    return (
      <small role="status" data-delivery="retrying">
        Delivery failed{after ? `: ${after.why}` : ''}. loom is trying again{at ? ` (next attempt from ${clock(at)})` : ''}.
      </small>
    );
  }
  if (trouble?.working) return <small role="status" data-delivery="working">Delivery failed. A new turn is under way.</small>;
  const failed = trouble?.failed;
  if (!trouble?.stuck.length || !failed) return <small>Delivery failed</small>;
  return (
    <small role="status" data-delivery="failed" className="flex flex-wrap items-center gap-2">
      <span>Delivery failed: {failed.why}.{failed.hint ? ` ${failed.hint}` : ''}</span>
      <Button variant="outline" size="xs" disabled={act.busy} onClick={() => void act.run(() => resend(thread, failed.job))}>
        {act.busy ? 'Resending…' : 'Resend'}
      </Button>
      {act.said && <span role="alert">{act.said}</span>}
      {act.error && <span role="alert">Could not resend. Try again.</span>}
    </small>
  );
}

/** Over the chat, when the latest turns all failed at one stage: say so plainly, with Resend and Dismiss stuck mail. */
export function StuckBanner({ thread, agent, trouble }: { thread: string; agent: string; trouble: DeliveryTrouble | null }) {
  const act = useAct();
  const streak = trouble?.streak;
  if (!trouble || !streak) return null;
  const where = streak.stage ? ` at ${streak.stage}` : ' the same way';
  const stuck = trouble.stuck;
  return (
    <div role="alert" data-stuck-turns={streak.count} className="m-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
      <p className="font-medium">{agentName(agent)}'s last {streak.count} turns failed{where}.</p>
      <p>{sentence(streak.why)}{streak.hint ? ` ${streak.hint}` : ''}</p>
      {trouble.retrying ? <p>loom is trying again by itself.</p> : trouble.working ? <p>A new turn is under way.</p> : stuck.length > 0 && trouble.failed && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="outline" size="xs" disabled={act.busy} onClick={() => void act.run(() => resend(thread, trouble.failed!.job))}>Resend</Button>
          <Button variant="ghost" size="xs" disabled={act.busy}
            onClick={() => void act.run(async () => { await Promise.all(stuck.map(id => memberOperation('inbox.dismissResult', { id }, `dismiss:${id}`))); })}>
            Dismiss stuck mail ({stuck.length})
          </Button>
        </div>
      )}
      {act.said && <p role="status">{act.said}</p>}
      {act.error && <p role="status">That did not go through. Try again.</p>}
    </div>
  );
}
