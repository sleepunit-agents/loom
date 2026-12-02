/** The `knowledge-page` brick: one shared knowledge page, read with Knowledge's own selection (memory/queries.ts,
 * memoryKnowledgePage) and said in its words (pieces/knowledge/model.ts). It is checked and annotated by the
 * operations Knowledge's reader calls, with the inputs it sends: mind.knowledgeVerify and mind.knowledgeRecheck take
 * the slug, mind.knowledgeAnnotate the slug, a kind and the member's words. The board is told the kind and never the
 * words. Loom reruns the read after every committed operation, so a check shows without a reload. A member who may add
 * pages may also edit one in place, as Knowledge's mind.knowledgeEdit takes it: the slug, the page's new words and a
 * source to add. The board is told it was edited, never the words. Every edit keeps the earlier version (Knowledge's
 * restore). A page someone else wrote is not edited but replaced, by mind.knowledgeSupersede with the member's why
 * and evidence, as Knowledge requires (editsInPlace says which). Either way the edit names the words it started from (expectedBody), which Knowledge checks as it writes, so words
 * changed meanwhile, here or by anyone, are never saved over and the draft stays open. */
import { useRef, useState, type FormEvent } from 'react';
import { knowledgeAnnotations, knowledgeTopicRef } from '../../../src/core/boards/refs';
import { MemberOperationError, memberOperation } from '../data/operation';
import { memoryQueries, type KnowledgePage as Page } from '../memory/queries';
import { useMemoryQuery } from '../memory/query';
import { Prose } from '../pair/prose';
import { freshWord } from '../pieces/knowledge/model';
import { Action, Actions, Chip, Excerpt, Fact, Facts, Lead, Loading, Note, Problem, Row, Rows, Section, Segmented, State, Textarea, Time, Unavailable, freshTone, pageChip, words, type Act, type Params, Input } from './brick-kit';
import type { Form } from './layout';

type Kind = (typeof knowledgeAnnotations)[number];
/** Knowledge's words for each kind of annotation (pieces/knowledge/index.tsx, AnnotationForm). */
export const annotationWord: Record<Kind, string> = {
  note: 'Note', outdated: 'Out of date', intent: 'Intent', 'no-longer-owned': 'Household no longer owns this', 'in-use': 'Household uses this again',
};
const link = /\[\[([a-z0-9][\w/-]*)(?:\|([^\]]+))?\]\]/gi;
const checked = (p: Page) => (p.verified_at ? <span>verified <Time at={p.verified_at} /></span> : <span>written <Time at={p.updated} />, not verified yet</span>);
/** A page's freshness, as a tone: due is the one that waits on someone. */
const checkWord = (outcome: string) => (outcome === 'confirmed' ? 'Still true' : outcome === 'stale' ? 'Asked to check again' : outcome);
const kinds = knowledgeAnnotations.map((value) => ({ value, label: annotationWord[value] }));
const changed = 'The page changed while you were editing. Copy your words, then edit it again.';
/** Knowledge's limit on a page's words (src/backends/knowledge-verification.ts, MAX_PAGE_BODY_LENGTH). */
const PAGE_WORDS_MAX = 64 * 1024;

export function KnowledgePage({ params, form, act }: { params: Params; form: Form; act: Act }) {
  const slug = words(params.page);
  const read = useMemoryQuery(memoryQueries.page(slug));
  const access = useMemoryQuery(form === 'compact' ? undefined : memoryQueries.knowledgeAccess());
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState('');
  const [kind, setKind] = useState<Kind>('note'), [draft, setDraft] = useState('');
  /** An edit under way: the words it started from, the member's words and a source to add. */
  const [editing, setEditing] = useState<{ from: string; body: string; source: string; why: string; evidence: string } | null>(null);
  const lock = useRef(false);
  if (read.status === 'loading') return <Loading />;
  const page = read.value;
  if (read.status !== 'live' || !page) return <Unavailable what="knowledge page" />;
  if (form === 'compact') return <p className="board-brief"><State tone={freshTone[page.fresh]}>{freshWord[page.fresh]}</State> {page.title}</p>;
  const may = access.status === 'live' && access.value ? access.value : undefined;
  async function run(action: 'verify' | 'recheck' | 'annotate' | 'edit' | 'supersede', operation: string, input: object, detail: Record<string, string>, done: string) {
    if (lock.current) return false;
    lock.current = true; setBusy(true); setError(''); setSaved('');
    try { await memberOperation(operation, input); act(action, detail); setSaved(done); return true; }
    catch (e) { setError((action === 'edit' || action === 'supersede') && e instanceof MemberOperationError && e.code === 'conflict' ? changed : 'That did not save.'); return false; }
    finally { lock.current = false; setBusy(false); }
  }
  const annotate = async (e: FormEvent) => {
    e.preventDefault();
    if (draft.trim() && await run('annotate', 'mind.knowledgeAnnotate', { slug, kind, words: draft.trim() }, { kind }, 'Annotation saved')) setDraft('');
  };
  /** Whether the member's edit changes the words in place (a page with no author, or theirs), as Knowledge says. */
  const own = page.editsInPlace === true;
  const edit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    if (page.body !== editing.from) { setError(changed); return; }
    const body = editing.body.trim(), source = editing.source.trim(), why = editing.why.trim(), evidence = editing.evidence.trim();
    if (!own) {
      // Another author's words are replaced, not edited: Knowledge keeps why and on what evidence.
      if (!why || !evidence) return;
      if (body === page.body.trim()) { setEditing(null); return; }
      if (await run('supersede', 'mind.knowledgeSupersede', { slug, expectedBody: editing.from, body, reason: why, evidence }, {}, 'Page saved')) setEditing(null);
      return;
    }
    const input = { slug, expectedBody: editing.from, ...(body && body !== page.body.trim() ? { body } : {}), ...(source ? { source } : {}) };
    if (!body || (body === page.body.trim() && !source)) { setEditing(null); return; }
    if (await run('edit', 'mind.knowledgeEdit', input, {}, 'Page saved')) setEditing(null);
  };
  const linked = [...new Map([...page.body.matchAll(link)].map((m) => [m[1], m[2] ?? m[1]])).entries()];
  const body = page.body.replace(link, (_, to: string, label?: string) => label ?? to);
  const first = body.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 3).join('\n');
  const big = form === 'primary';
  return (
    <>
      <Lead>{page.title}</Lead>
      <div className="board-meta">
        <State tone={freshTone[page.fresh]}>{freshWord[page.fresh]}</State>
        {knowledgeTopicRef.test(page.domain)
          ? <Chip place={{ brick: 'knowledge', params: { domain: page.domain } }}>{page.domain}</Chip> : <span>{page.domain}</span>}
        {checked(page)}
      </div>
      {big && (
        <Note>
          {page.checked?.outcome === 'stale' ? <>Asked to be checked again <Time at={page.checked.at} /></> : `${page.archiveCandidate ? 'Archive candidate · ' : ''}Routine check every ${page.routineCheckDays} days`}
          {page.checked?.by ? ` · Last check by ${page.checked.by}` : ''}
        </Note>
      )}
      {big && editing ? (
        <form className="board-form" aria-label="Edit page" onSubmit={(e) => void edit(e)}>
          <Textarea aria-label="Page words" rows={14} maxLength={PAGE_WORDS_MAX} value={editing.body} disabled={busy}
            onChange={(e) => setEditing({ ...editing, body: e.target.value })} />
          {own ? (
            <Input aria-label="Source" placeholder="Where this comes from (optional)" maxLength={4000} value={editing.source} disabled={busy}
              onChange={(e) => setEditing({ ...editing, source: e.target.value })} />
          ) : (
            <>
              <Note>{page.by ? `${page.by} wrote this page` : 'Someone else wrote this page'}: saving replaces their words, and keeps why and on what evidence.</Note>
              <Input aria-label="Why" placeholder="Why the words change (required)" maxLength={2000} value={editing.why} disabled={busy}
                onChange={(e) => setEditing({ ...editing, why: e.target.value })} />
              <Input aria-label="Evidence" placeholder="What shows it (required)" maxLength={4000} value={editing.evidence} disabled={busy}
                onChange={(e) => setEditing({ ...editing, evidence: e.target.value })} />
            </>
          )}
          <Actions>
            <Action submit disabled={busy || !editing.body.trim() || (!own && (!editing.why.trim() || !editing.evidence.trim()))}>Save page</Action>
            <Action disabled={busy} onClick={() => { setEditing(null); setError(''); }}>Cancel</Action>
          </Actions>
        </form>
      ) : big ? <div className="board-knowledge-body" data-form={form}><Prose words={body} /></div>
        : <Excerpt lines={5}><div className="board-knowledge-body" data-form={form}><Prose words={first} compact /></div></Excerpt>}
      {may && (
        <Actions>
          <Action disabled={busy || !may.canVerify} onClick={() => void run('verify', 'mind.knowledgeVerify', { slug }, {}, 'Check saved')}>Still true</Action>
          <Action disabled={busy || !may.canRecheck} onClick={() => void run('recheck', 'mind.knowledgeRecheck', { slug }, {}, 'Check saved')}>Check again</Action>
          {big && may.canAdd && !editing && (
            <Action disabled={busy} onClick={() => { setError(''); setSaved(''); setEditing({ from: page.body, body: page.body, source: '', why: '', evidence: '' }); }}>Edit</Action>
          )}
          {saved && <span role="status" className="board-note">{saved}</span>}
        </Actions>
      )}
      <Problem>{error}</Problem>
      {big && (
        <>
          {linked.length > 0 && <Section title="Links to"><div className="board-meta">{linked.map(([to, label]) => pageChip(to, label))}</div></Section>}
          {page.checks.length > 0 && (
            <Section title="Recent checks">
              <Rows>{page.checks.map((c, i) => <Row key={i} title={checkWord(c.outcome)} meta={c.by || undefined} end={<Time at={c.at} />} />)}</Rows>
            </Section>
          )}
          {page.annotations.length > 0 && (
            <Section title="Recent annotations">
              <Rows>{page.annotations.map((a) => (
                <Row key={a.id} title={<span className="whitespace-pre-wrap">{a.words}</span>} end={<Time at={a.created} />}
                  meta={<>{a.kind} · {a.actor}{a.evidence && <span className="block whitespace-pre-wrap">Evidence: {a.evidence}</span>}</>} />
              ))}</Rows>
            </Section>
          )}
          <Section title="Sources">
            {page.sources.length ? (
              <Rows>{page.sources.map((s, i) => (
                <Row key={i} title={s.claim} end={s.kind}
                  meta={s.locator ? (s.href && /^https?:\/\//.test(s.href) ? <a href={s.href} target="_blank" rel="noreferrer">{s.locator}</a> : s.locator) : undefined} />
              ))}</Rows>
            ) : <Note>No sources recorded</Note>}
          </Section>
          <Section title="Cited by">
            {page.citedBy.length ? <div className="board-meta">{page.citedBy.map((p) => pageChip(p.slug, p.title))}</div> : <Note>No referring pages</Note>}
          </Section>
          {(page.sourcing || page.by) && (
            <Facts>
              {page.sourcing && <Fact label="Sourcing">{page.sourcing}</Fact>}
              {page.by && <Fact label="Written by">{page.by}</Fact>}
            </Facts>
          )}
          {may?.canAdd && (
            <form className="board-form" aria-label="Annotate page" onSubmit={(e) => void annotate(e)}>
              <Segmented<Kind> bare label="Annotation type" value={kind} options={kinds} onChange={setKind} disabled={busy} />
              <div className="board-knowledge-add">
                <Input aria-label="Annotation" placeholder="Add an annotation…" maxLength={4000} value={draft} disabled={busy} onChange={(e) => setDraft(e.target.value)} />
                <Action submit disabled={busy || !draft.trim()}>Save annotation</Action>
              </div>
            </form>
          )}
        </>
      )}
    </>
  );
}
