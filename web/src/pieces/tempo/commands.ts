import { FILE_READER_UNAVAILABLE } from '../../../../src/core/tempo/lane-file.js';
import { newId } from '../../data/id.js';
import type { TempoActions } from './actions.js';
/** Cookie credentials identify the caller. A control supplies only its target. */
export function tempoActions(request: typeof fetch = fetch): TempoActions {
  // One unconfirmed intent per action. Retain its receipt after an uncertain
  // reply; a confirmed next click starts a new intent.
  const pending = new Map<string, { payload: string; id: string }>();
  async function call(action: string, input: object) {
    const payload = JSON.stringify(input);
    let attempt = pending.get(action);
    if (!attempt || attempt.payload !== payload) { attempt = { payload, id: newId() }; pending.set(action, attempt); }
    const response = await request(`/api/tempo/${action}`, { method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: attempt.id, input }) });
    const result: unknown = await response.json();
    if (response.status === 400 && result && typeof result === 'object' && 'ok' in result && result.ok === false &&
        'code' in result && result.code === 'invalid' && 'message' in result && result.message === FILE_READER_UNAVAILABLE) {
      throw new Error(FILE_READER_UNAVAILABLE);
    }
    if (!response.ok || !result || typeof result !== 'object' || !('ok' in result) || result.ok !== true
      || !('value' in result) || !result.value || typeof result.value !== 'object'
      || (action === 'set' ? !('id' in result.value) || typeof result.value.id !== 'string' || !result.value.id
        // An edit may wait on an owner's word: saved false, with what it waits on.
        : action === 'edit' ? !('saved' in result.value) || typeof result.value.saved !== 'boolean' || (result.value.saved === false && !('waits' in result.value))
        : !('saved' in result.value) || result.value.saved !== true)) throw new Error('Tempo could not confirm the change.');
    if (pending.get(action) === attempt) pending.delete(action);
    return result.value as { saved?: boolean; waits?: string };
  }
  return { create: async input => { await call('set', input); }, runNow: async id => { await call('runNow', { id }); }, stop: async id => { await call('stop', { id }); }, start: async id => { await call('start', { id }); },
    pause: async agent => { await call('pause', { agent }); }, resume: async agent => { await call('resume', { agent }); },
    edit: async (id, change) => { const value = await call('edit', { id, ...change }); return { saved: value.saved === true, ...(typeof value.waits === 'string' && { waits: value.waits }) }; } };
}
