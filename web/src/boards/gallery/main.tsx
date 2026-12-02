/** The bricks' gallery (development only; web/vite.gallery.config.ts, `npm run gallery:build`): every brick of the
 * page's registry in its three forms, at the sizes the layout gives them, drawn from fixtures and never from loom.
 *
 * The address chooses what is drawn:
 *   ?scheme=dark|light       the colour scheme (default: the device's)
 *   ?sheet=side|compact|primary|phone   one contact sheet: every brick's `default` scene in that form
 *   ?brick=<name>            only that brick's scenes (`page`: the parts of the page that are no brick)
 *   ?tall                    a primary form as tall as what it holds, so a shot shows the whole of a long one
 *   ?kit, ?kit=action,field  the kit sheet (./kit.tsx): the kit's pieces beside what they were and beside shadcn's own
 * With no `sheet`, every scene of every brick is drawn in all its forms. Each drawing is a <figure data-shot>, which
 * is what web/scripts/gallery-shots.mjs photographs. */
import { Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { bricks, brickView } from '../bricks';
import { Fetching, Here, Loading, Lost } from '../brick-kit';
import { layout, type Form } from '../layout';
import { PlacementFrame } from '../placement';
import { BridgeReceipt, ThreadHead, ThreadStop } from '../threads';
import { CommandMenu } from '../command-menu';
import { SceneContext } from './fake-graphql';
import { KitSheet } from './kit';
import { all, groups } from './fixtures';
import { attention, chatScenes, headScenes, pageScenes, type PageScene } from './fixtures/page';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '../../pair/ui/input-group';
import { MessageScroller, MessageScrollerContent, MessageScrollerProvider, MessageScrollerViewport } from '../../pair/ui/message-scroller';
import { TranscriptPage } from '../../pair/transcript';
import { ArrowUpIcon } from 'lucide-react';
import { compareScenes, type CompareScene } from './fixtures/compare';
import { BoardHead } from '../board-head';
import { Minimap } from '../minimap';
import { strongest } from '../map';
import { minimapScenes, type MinimapScene } from './fixtures/minimap';
import type { Scene } from './scenes';
import '../../pair/screen.css';
import '../board.css';
import './kit-before.css';
import '../board-kit.css';
import './gallery.css';
import './gallery-utilities.css';

const query = new URLSearchParams(location.search);
const scheme = query.get('scheme');
if (scheme === 'dark' || scheme === 'light') document.documentElement.style.colorScheme = scheme;
// A brick's operations go nowhere: each is answered as saved, a moment later.
// The sign-in door answers a made token with a fictitious bearer of the real shape, so its shown-once state can be seen.
const galleryBearer = 'loom_' + 'gallery0'.repeat(5) + 'abc';
// The command menu's catalogue: a few of the registry's bricks in the shape bricks.catalogue serves them.
const free = ['subscriptions', 'approvals', 'inbox', 'usage', 'agents', 'tickets', 'projects', 'machines', 'household', 'appearance'];
const galleryCatalogue = [...free.map((name) => ({ name, params: { type: 'object', properties: {} }, references: {} })),
  { name: 'ticket', params: { type: 'object', properties: { ticket: { pattern: '^t-[0-9]+$' } }, required: ['ticket'] }, references: { ticket: 'ticket' } }];
window.fetch = async (url) => { await new Promise((done) => setTimeout(done, 400)); return new Response(JSON.stringify({ ok: true, value: String(url).startsWith('/api/signin/') ? { token: galleryBearer, fingerprint: '0'.repeat(64) } : String(url).endsWith('/api/bricks/catalogue') ? { bricks: galleryCatalogue, layouts: [] } : {} }), { status: 200, headers: { 'content-type': 'application/json' } }); };

type Drawn = Form | 'phone';
/** The room the layout gives a form on an ordinary screen (../layout.ts): a 1440 px window gives the side column
 * about 300 px and a 1920 px one its ideal 360; the primary gets what is left, up to its max. */
function room(brick: string, form: Drawn): { w: number; h: number } {
  const fits = brickView(brick).fits;
  if (form === 'phone') return { w: 362, h: 620 };
  if (form === 'primary') return { w: Math.min(fits.primary.max, Math.max(fits.primary.min, 700)), h: Math.max(fits.primary.height, 640) };
  return { w: 320, h: fits[form].height };
}

/** Presses a scene's buttons, in order, once the brick has drawn them. */
function Pressed({ labels, children }: { labels?: Scene['press']; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!labels?.length) return;
    let stopped = false;
    void (async () => {
      for (const label of labels) {
        if (typeof label !== 'string') {
          // A controlled field takes words only through the setter React watches, then an input event.
          for (let tries = 0; tries < 40 && !stopped; tries++) {
            const field = box.current?.querySelector<HTMLInputElement>(`input[aria-label="${label.field}"]`);
            if (field) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, label.text); field.dispatchEvent(new Event('input', { bubbles: true })); break; }
            await new Promise((done) => setTimeout(done, 50));
          }
          continue;
        }
        for (let tries = 0; tries < 40 && !stopped; tries++) {
          // A dialog the scene opened is drawn in the page, outside the scene's box: its buttons are looked for there too.
          const button = [...(box.current?.querySelectorAll('button') ?? []), ...(box.current?.closest('.boards-page')?.querySelectorAll<HTMLButtonElement>('[role=dialog] button') ?? [])].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);
          if (button) { button.click(); break; }
          await new Promise((done) => setTimeout(done, 50));
        }
      }
    })();
    return () => { stopped = true; };
  }, [labels]);
  return <div ref={box} style={{ display: 'contents' }}>{children}</div>;
}

function Shot({ brick, scene, form }: { brick: string; scene: Scene; form: Drawn }) {
  const view = brickView(brick), size = room(brick, form), drawnForm: Form = form === 'phone' ? 'primary' : form;
  const { Body } = view;
  const box = query.has('tall') && form === 'primary' ? { width: size.w, minHeight: size.h } : { width: size.w, height: size.h };
  return (
    <figure data-shot={`${brick}.${scene.name}.${form}`}>
      <figcaption><b>{brick}</b> {scene.name} · {form}</figcaption>
      <SceneContext.Provider value={scene}>
        <Pressed labels={scene.press}>
          <PlacementFrame title={view.title(scene.params)} sub={view.sub(scene.params)} form={drawnForm} flag={scene.flag} canMaximize={drawnForm !== 'primary'}
            style={box}>
            <Here.Provider value={{ thread: scene.here }}><Suspense fallback={<Loading />}><Body params={scene.params} form={drawnForm} act={() => {}} raise={() => {}} /></Suspense></Here.Provider>
          </PlacementFrame>
        </Pressed>
      </SceneContext.Provider>
    </figure>
  );
}

/** The board's header row (../board-head.tsx) over the top of an empty board: at the width a board has beside the
 * conversation on a 1440 px window, or on a phone the window's own width less the board's padding. Room is left
 * under it for the list it opens, which lies over the board. */
function HeadShot({ scene }: { scene: PageScene }) {
  const head = scene.head!, box = useRef<HTMLElement>(null);
  const phone = innerWidth < 640, width = phone ? innerWidth : head.width ?? 880;
  useEffect(() => {
    if (!head.open) return;
    const press = setTimeout(() => box.current?.querySelector<HTMLButtonElement>(head.open === 'more' ? '.boards-head-more' : '.boards-notice-fold')?.click(), 100);
    return () => clearTimeout(press);
  }, [head.open]);
  return (
    <figure data-shot={`page.${scene.name}.${phone ? 'phone' : 'desktop'}`}>
      <figcaption><b>page</b> {scene.name} · {phone ? 'phone' : 'desktop'}</figcaption>
      <section ref={box} className="boards-board gallery-board" aria-label="Board" style={{ width, height: scene.height ?? 200 }}>
        <BoardHead heading={head.heading ?? 'Garden'} attention={head.items ?? attention.slice(0, head.chips)} onJump={() => {}} notices stale={!!head.stale} reload={() => {}}
          lost={head.lost ?? 0} onTryAll={() => {}} getting={!!head.getting} closed={!!head.closed} onClose={() => {}} onReopen={() => {}} tokenNotices={head.tokens ?? []} />
        <div className="boards-field gallery-field" />
      </section>
    </figure>
  );
}

/** A compare board (../layout.ts, a layout with no small place): its header row and two or three placements drawn big
 * where the layout puts them, as the page draws them (../main.tsx), with no maximize and no folded row. At the width a
 * board has beside the conversation on a 1440 px window, or on a phone the window's own width, where they stack. */
function CompareShot({ scene }: { scene: CompareScene }) {
  const phone = innerWidth < 640, field = useRef<HTMLDivElement>(null), [area, setArea] = useState({ w: 0, h: 0 });
  // On a phone the board is as tall as the screen's board area (about 560 px under the header) and scrolls; the shot
  // draws the whole of what scrolls, so the field is given the stack's height and the layout the phone's.
  useLayoutEffect(() => { const el = field.current!; setArea({ w: el.clientWidth, h: phone ? 560 : el.clientHeight }); }, [phone]);
  const placed = scene.placed.map((p, i) => ({ id: 'p' + i, ...p, view: brickView(p.brick), shown: all.find((b) => b.brick === p.brick)!.scenes.find((s) => s.name === p.scene)! }));
  const slots = area.w ? layout(placed.map((p) => ({ id: p.id, fits: p.view.fits })), area, 'compare') : new Map();
  const stack = Math.max(560, ...[...slots.values()].map((s) => (s.form === 'folded' ? 0 : s.y + s.h)));
  return (
    <figure data-shot={`page.${scene.name}.${phone ? 'phone' : 'desktop'}`}>
      <figcaption><b>page</b> {scene.name} · {phone ? 'phone' : 'desktop'}</figcaption>
      <section className="boards-board gallery-board" aria-label="Board" style={phone ? { width: innerWidth, height: 'auto' } : { width: 880, height: 640 }}>
        <BoardHead heading={scene.heading} attention={[]} onJump={() => {}} notices stale={false} reload={() => {}} lost={0} onTryAll={() => {}} getting={false} closed={false} onClose={() => {}} onReopen={() => {}} tokenNotices={[]} />
        <div ref={field} className="boards-field boards-field-all-big" data-layout="compare" style={phone ? { flex: 'none', height: stack } : undefined}>
          {placed.map((p) => {
            const slot = slots.get(p.id);
            if (!slot || slot.form === 'folded') return null;
            return (
              <SceneContext.Provider key={p.id} value={p.shown}>
                <PlacementFrame title={p.view.title(p.shown.params)} sub={p.view.sub(p.shown.params)} form={slot.form} canMaximize={false}
                  style={{ transform: `translate(${slot.x}px, ${slot.y}px)`, width: slot.w, height: slot.h }}>
                  <Suspense fallback={<Loading />}><p.view.Body params={p.shown.params} form={slot.form} act={() => {}} raise={() => {}} /></Suspense>
                </PlacementFrame>
              </SceneContext.Provider>
            );
          })}
        </div>
      </section>
    </figure>
  );
}

/** A part of the page that is no brick, drawn as the page draws it (../main.tsx): the conversation's header at the
 * width the chat has beside a board, or a side placement whose body did not load. */
function PageShot({ scene }: { scene: PageScene }) {
  const thread = String(scene.params.thread ?? ''), names = (id: string) => id.slice(0, 1).toUpperCase() + id.slice(1);
  return (
    <figure data-shot={`page.${scene.name}.page`}>
      <figcaption><b>page</b> {scene.name}</figcaption>
      <SceneContext.Provider value={scene}>
        <Pressed labels={scene.press}>
          {scene.part === 'header' ? (
            <section className="boards-talk gallery-talk" aria-label="Conversation" style={{ width: 420, height: scene.height ?? 150 }}>
              <div className="boards-top">
                <button type="button" className="boards-presence">
                  <span className="boards-face" data-framed="true" style={{ width: 52, height: 52 }} />
                  <span className="boards-who"><span className="boards-name">Fern</span><span className="boards-where"><span className="boards-thread-title">Watering the raised beds</span><span role="status">Working</span></span></span>
                </button>
                <ThreadStop thread={thread} member="alex" name="Fern" />
                <CommandMenu thread={thread} visit={() => {}} place={async () => {}}><ThreadHead thread={thread} member="alex" /></CommandMenu>
              </div>
              <BridgeReceipt thread={thread} agentName={names} />
            </section>
          ) : (
            <PlacementFrame title="Ticket" sub="t-3" form="side" canMaximize style={{ width: 320, height: 200 }}>
              {scene.part === 'fetching' ? <Fetching /> : <Lost again={() => {}} />}
            </PlacementFrame>
          )}
        </Pressed>
      </SceneContext.Provider>
    </figure>
  );
}

/** The page with no board open (../main.tsx, ../board.css): the conversation alone, in its card on the page's ground. At
 * a desktop window's size, or on a phone the window's own width. The page's own markup, with fixture history. */
function ChatOnlyShot({ scene }: { scene: PageScene }) {
  const thread = String(scene.params.thread ?? ''), phone = innerWidth < 640;
  return (
    <figure data-shot={`page.${scene.name}.${phone ? 'phone' : 'desktop'}`}>
      <figcaption><b>page</b> {scene.name} · {phone ? 'phone' : 'desktop'}</figcaption>
      <SceneContext.Provider value={scene}>
        <div className="boards-page gallery-page" data-board="false" style={phone ? { width: innerWidth, height: 720 } : { width: 1280, height: 800 }}>
          <section className="boards-talk" aria-label="Conversation">
            <div className="boards-top">
              <button type="button" className="boards-presence">
                <span className="boards-face" data-framed="true" style={{ width: 52, height: 52 }} />
                <span className="boards-who"><span className="boards-name">Fern</span><span className="boards-where"><span className="boards-thread-title">Watering the raised beds</span><span role="status">Here when you need me.</span></span></span>
              </button>
              <CommandMenu thread={thread} visit={() => {}} place={async () => {}}><ThreadHead thread={thread} member="alex" /></CommandMenu>
            </div>
            <div className="boards-log">
              <MessageScrollerProvider defaultScrollPosition="end" autoScroll>
                <MessageScroller>
                  <MessageScrollerViewport aria-label="Conversation history">
                    <MessageScrollerContent className="p-4"><TranscriptPage id={thread} visible /></MessageScrollerContent>
                  </MessageScrollerViewport>
                </MessageScroller>
              </MessageScrollerProvider>
            </div>
            <form className="boards-ask" onSubmit={(e) => e.preventDefault()}>
              <InputGroup>
                <InputGroupTextarea aria-label="Message Fern" placeholder="What are we doing now?" defaultValue="" />
                <InputGroupAddon align="block-end">
                  <InputGroupButton className="ms-auto" type="submit" variant="default" size="icon-sm" aria-label="Send" disabled><ArrowUpIcon /></InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            </form>
          </section>
        </div>
      </SceneContext.Provider>
    </figure>
  );
}

/** The minimap (../minimap.tsx) as it stands at the foot of a board, over a stage of the page's ground. */
function MinimapShot({ scene }: { scene: MinimapScene }) {
  return (
    <figure data-shot={`page.${scene.name}.page`}>
      <figcaption><b>page</b> {scene.name} · {scene.caption}</figcaption>
      <section className="boards-stage gallery-minimap" aria-label="Board" style={{ width: 420, height: 150 }}>
        <Minimap columns={scene.columns} on={scene.on} go={() => {}} />
      </section>
    </figure>
  );
}

/** The map as a phone has it (../main.tsx): the button that pulls it up, and the map up over the board. Drawn only at a
 * phone's width, where the page's own rules for the two apply; the sheet is held inside the figure here. */
function PhoneMapShot({ scene }: { scene: MinimapScene }) {
  const elsewhere = strongest(scene.columns.flat().filter((r) => r.id !== scene.on).map((r) => r.mark));
  return (
    <figure data-shot={`page.${scene.name}.phone-map`}>
      <figcaption><b>page</b> {scene.name} · on a phone: the button, and the map up</figcaption>
      <section className="boards-stage gallery-minimap gallery-phone-map" aria-label="Board" style={{ width: 340, height: 300 }}>
        <button type="button" className="boards-map-open" data-mark={elsewhere ?? undefined}>Map{elsewhere && <i aria-hidden="true" />}</button>
        <div className="boards-map-sheet" data-up={true}>
          <Minimap columns={scene.columns} on={scene.on} go={() => {}} />
          <button type="button" className="boards-map-done">Done</button>
        </div>
      </section>
    </figure>
  );
}

/** Whether a page scene opens the command menu, a dialog over the whole page. */
const opensDialog = (scene: PageScene) => !!scene.press?.includes('Command menu');

function Gallery() {
  const sheet = query.get('sheet') as Drawn | null, only = query.get('brick');
  // One page scene alone, by name: for a shot of a dialog, which covers the page.
  const one = pageScenes.find((scene) => scene.name === query.get('scene'));
  if (one) return <PageShot scene={one} />;
  if (query.has('kit')) return <KitSheet only={(query.get('kit') ?? '').split(',').filter(Boolean)} />;
  const missing = Object.keys(bricks).filter((name) => !all.some((b) => b.brick === name));
  if (sheet) {
    return (
      <div className="gallery-sheet" data-sheet={sheet}>
        {all.map((b) => { const scene = b.scenes.find((s) => s.name === 'default') ?? b.scenes[0]; return scene ? <Shot key={b.brick} brick={b.brick} scene={scene} form={sheet} /> : null; })}
      </div>
    );
  }
  return (
    <>
      {missing.length > 0 && <p className="gallery-missing">No fixtures: {missing.join(', ')}</p>}
      {(!only || only === 'page') && (
        <section className="gallery-group">
          {!only && <h1>The page</h1>}
          <section className="gallery-brick"><div className="gallery-scene">{pageScenes.filter((scene) => !opensDialog(scene)).map((scene) => <PageShot key={scene.name} scene={scene} />)}</div>
            {/* A scene that opens the command menu covers the whole page with its dialog: it is shown alone, by its link. */}
            <p className="gallery-missing">Alone, as they cover the page: {pageScenes.filter(opensDialog).map((scene, i) => <span key={scene.name}>{i > 0 && ', '}<a href={`?scene=${scene.name}`}>{scene.name}</a></span>)}</p></section>
          <section className="gallery-brick"><div className="gallery-scene gallery-heads">{headScenes.map((scene) => <HeadShot key={scene.name} scene={scene} />)}</div></section>
          <section className="gallery-brick"><div className="gallery-scene gallery-heads">{chatScenes.map((scene) => <ChatOnlyShot key={scene.name} scene={scene} />)}</div></section>
          <section className="gallery-brick"><div className="gallery-scene gallery-heads">{compareScenes.map((scene) => <CompareShot key={scene.name} scene={scene} />)}</div></section>
          <section className="gallery-brick"><div className="gallery-scene gallery-heads">{minimapScenes.map((scene) => <MinimapShot key={scene.name} scene={scene} />)}{minimapScenes.map((scene) => <PhoneMapShot key={scene.name} scene={scene} />)}</div></section>
        </section>
      )}
      {groups.map((group) => (
        <section key={group.name} className="gallery-group">
          {!only && <h1>{group.name}</h1>}
          {group.bricks.filter((b) => !only || b.brick === only).map((b) => (
            <section key={b.brick} className="gallery-brick">
              {b.scenes.map((scene) => (
                <div key={scene.name} className="gallery-scene">
                  {(['primary', 'side', 'compact'] as const).filter((form) => !scene.only || scene.only.includes(form)).map((form) => <Shot key={form} brick={b.brick} scene={scene} form={form} />)}
                </div>
              ))}
            </section>
          ))}
        </section>
      ))}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<main className="boards-page pair-workspace gallery"><Gallery /></main>);
