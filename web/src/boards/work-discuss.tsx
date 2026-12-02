/** "Discuss with": the member's conversation about one ticket or project with the agent loom names for it
 * (`workDiscussionAgent`), opened by `work.discuss` and then shown on this page, as the question brick opens an inbox
 * item's (bricks-question.tsx). Loom names no agent when the member may not give one work about it, and then there
 * is no button. The board is told only that a discussion was opened. */
import { useRef, useState } from 'react';
import { useDataQuery } from '../data/graphql';
import { memberOperation } from '../data/operation';
import { threadPath, useAgentNames } from './agents-data';
import { Action, Problem, type Act } from './brick-kit';

export const workDiscussionQuery = 'query BrickWorkDiscussion($kind:String!,$id:String!){workDiscussionAgent(kind:$kind,id:$id)}';

export function useWorkDiscussion(kind: 'ticket' | 'project', id: string, act: Act | undefined, pause = false) {
  const read = useDataQuery<{ workDiscussionAgent: string | null }>(workDiscussionQuery, { kind, id }, { keep: true, pause: pause || !act });
  const name = useAgentNames();
  const [state, setState] = useState<'idle' | 'opening' | 'failed'>('idle');
  const lock = useRef(false);
  const agent = read.status === 'live' ? read.data?.workDiscussionAgent ?? null : null;
  async function open() {
    if (lock.current || !agent || !act) return;
    lock.current = true; setState('opening');
    try {
      const { thread } = await memberOperation<{ thread: string }>('work.discuss', { kind, id, agent });
      act('discuss', {});
      setState('idle');
      window.location.assign(threadPath(thread));
    } catch { setState('failed'); }
    finally { lock.current = false; }
  }
  return {
    action: agent ? <Action disabled={state === 'opening'} onClick={() => void open()}>{state === 'opening' ? 'Opening conversation…' : `Discuss with ${name(agent)}`}</Action> : null,
    problem: <Problem>{state === 'failed' && 'Could not open the conversation. Try again.'}</Problem>,
  };
}
