import { useRef, useState } from 'react';
import { useDataQuery } from '../data/graphql';
import { newId } from '../data/id';
import { memberOperation } from '../data/operation';
import { Action, Actions, Note, Row, Rows, Section, type Act } from './brick-kit';

type Ranking = { tag: string; models: string[]; ranks: number[] };

function RankingEditor({ ranking, act, canEdit }: { ranking: Ranking; act: Act; canEdit: boolean }) {
  const { tag, models } = ranking;
  const [order, setOrder] = useState(models);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const attempt = useRef<{ order: string[]; id: string } | null>(null);

  function move(index: number, offset: number) {
    const next = [...order];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    setOrder(next);
    setMessage('');
  }

  async function propose() {
    if (busy) return;
    if (attempt.current?.order !== order) attempt.current = { order, id: newId() };
    setBusy(true);
    try {
      const result = await memberOperation<{ state: string }>('household.propose', {
        change: 'modelRanking', input: { tag, models: order }, why: 'Update the model preference order for ' + tag,
      }, attempt.current.id);
      act('rankModels', {});
      setMessage(result.state === 'pending' ? 'Ranking proposed. Review the change in the Inbox.' : 'Ranking updated.');
      setEditing(false);
      attempt.current = null;
    } catch { setMessage('Could not confirm the proposal. Check the Inbox or retry.'); }
    finally { setBusy(false); }
  }

  return <Section title={tag}>
    <Rows>{(editing ? order : models).map((model, index) => <Row key={model} title={model} end={<span className="board-number">{ranking.ranks[index]}</span>}>
      {editing && <Actions label={model}>
        <Action label={'Move ' + model + ' up'} disabled={busy || index === 0} onClick={() => move(index, -1)}>Move up</Action>
        <Action label={'Move ' + model + ' down'} disabled={busy || index === models.length - 1} onClick={() => move(index, 1)}>Move down</Action>
      </Actions>}
    </Row>)}</Rows>
    {canEdit && models.length > 1 && <Actions>
      {editing ? <>
        <Action kind="primary" disabled={busy || order.every((model, index) => model === models[index])} onClick={() => void propose()}>Propose ranking</Action>
        <Action kind="quiet" disabled={busy} onClick={() => { setEditing(false); setMessage(''); }}>Cancel</Action>
      </> : <Action label={'Reorder models for ' + tag} onClick={() => { setEditing(true); setOrder(models); setMessage(''); }}>Reorder models</Action>}
    </Actions>}
    {message && <p role="status" className="board-note">{message}</p>}
  </Section>;
}

export function ModelRankings({ act }: { act: Act }) {
  const feed = useDataQuery<{ modelRankings: Ranking[] | null; householdSetup: { __typename: string } | null }>('query BoardModelRankings { modelRankings { tag models ranks } householdSetup { __typename } }');
  if (feed.status !== 'live' || !feed.data?.modelRankings) return null;
  const rankings = feed.data.modelRankings;
  const canEdit = !!feed.data.householdSetup;
  return <Section title="Model rankings by kind of work">
    {rankings.length ? rankings.map((ranking) => <RankingEditor key={JSON.stringify([ranking, canEdit])} canEdit={canEdit} ranking={ranking} act={act} />) : <Note>No tagged models yet.</Note>}
  </Section>;
}
