/** The page suites' way into a real document (happy-dom), for the suites that draw what needs one: Radix's parts
 * read `requestAnimationFrame` and computed styles, hang listeners on real nodes, draw a floating list through a
 * portal into the document's body, and their handlers read the event they are given. react-test-renderer has no
 * document; a suite that needs none keeps it.
 *
 * `create` here answers what react-test-renderer's `create` answers, as far as the suites use it, so a suite moves by
 * changing where it imports `act` and `create` from, and by saying `// @vitest-environment happy-dom` on its first
 * line. Its assertions keep their meaning:
 *
 * - A node is an element of the document (there are no component nodes: only what is drawn). `type` is its tag,
 *   `children` its elements and its words, `props` the very props React gave that element: `className`, an
 *   `aria-pressed` as the boolean it was written as, the handler itself. So `node.props.onClick()` still calls the
 *   handler and still answers what it answers (a promise a test may await).
 * - A handler called with nothing is given a plain event, because a Radix handler reads `event.defaultPrevented`.
 * - `root` searches the whole document, in its order, so what a portal draws outside the tree is found too. */
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export { act };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Props = Record<string, any>;
export interface DomNode {
  type: string; props: Props; children: (DomNode | string)[]; parent: DomNode | null; /** The element itself, for what only a document can say (focus, a key pressed). */ element: Element;
  findAll(match: (node: DomNode) => boolean): DomNode[]; findAllByType(type: string): DomNode[];
  find(match: (node: DomNode) => boolean): DomNode; findByType(type: string): DomNode;
  findAllByProps(props: Props): DomNode[]; findByProps(props: Props): DomNode;
}
export interface DomTree { root: DomNode; toJSON(): unknown; update(element: ReactNode): void; unmount(): void }

// React keeps an element's props on the element, under one key for the whole page. A form does not list its own
// keys (the document answers for its fields by name), so the key is learnt from whichever element shows it first.
let propsKey: string | undefined;
const given = (element: Element): Props => {
  propsKey ??= Object.keys(element).find((k) => k.startsWith('__reactProps$'));
  return (propsKey && (element as unknown as Props)[propsKey]) || {};
};
const plainEvent = (element: Element, name: string) => ({
  type: name.slice(2).toLowerCase(), target: element, currentTarget: element, defaultPrevented: false, button: 0, detail: 1, key: '',
  ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, pointerType: 'mouse', nativeEvent: {},
  propagationStopped: false, pageX: 0, pageY: 0, clientX: 0, clientY: 0,
  preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; }, persist() {},
  isDefaultPrevented() { return this.defaultPrevented; }, isPropagationStopped() { return this.propagationStopped; },
});
const wrapped = new WeakMap<Element, DomNode>();
const one = (found: DomNode[], what: string) => { if (found.length !== 1) throw new Error(`Expected one ${what}, found ${found.length}`); return found[0]!; };
const has = (props: Props) => (node: DomNode) => Object.entries(props).every(([key, value]) => node.props[key] === value);

function wrap(element: Element, within?: () => Element[]): DomNode {
  const kept = !within && wrapped.get(element);
  if (kept) return kept;
  const under = within ?? (() => [element, ...element.querySelectorAll('*')]);
  const node: DomNode = {
    element,
    get type() { return element.tagName.toLowerCase(); },
    get props() {
      const props = given(element);
      // Over an empty object, not the props themselves: those are frozen, and a proxy may not answer for a frozen
      // property with anything but its value.
      return new Proxy({} as Props, {
        get: (_, key: string) => {
          const value = props[key];
          return typeof value === 'function' && /^on[A-Z]/.test(key) ? (...args: unknown[]) => value(...(args.length ? args : [plainEvent(element, key)])) : value;
        },
        has: (_, key) => key in props, ownKeys: () => Reflect.ownKeys(props),
        getOwnPropertyDescriptor: (_, key) => (key in props ? { value: props[key as string], enumerable: true, configurable: true } : undefined),
      });
    },
    get children() {
      return [...element.childNodes].flatMap((child): (DomNode | string)[] => (child.nodeType === 1 ? [wrap(child as Element)] : child.nodeType === 3 ? [child.textContent ?? ''] : []));
    },
    get parent() { return element.parentElement ? wrap(element.parentElement) : null; },
    findAll: (match) => under().map((e) => wrap(e)).filter(match),
    findAllByType: (type) => node.findAll((n) => n.type === type),
    find: (match) => one(node.findAll(match), 'node'),
    findByType: (type) => one(node.findAllByType(type), type),
    findAllByProps: (props) => node.findAll(has(props)),
    findByProps: (props) => one(node.findAll(has(props)), JSON.stringify(props)),
  };
  if (!within) wrapped.set(element, node);
  return node;
}
const json = (child: ChildNode): unknown => {
  if (child.nodeType === 3) return child.textContent;
  if (child.nodeType !== 1) return null;
  // What was written on the element in words, numbers and yes-or-no: a handler or an element it was handed is no part of what is drawn.
  const element = child as Element, props = Object.fromEntries(Object.entries(given(element)).filter(([key, value]) => key !== 'children' && ['string', 'number', 'boolean'].includes(typeof value)));
  const under = [...element.childNodes].map(json).filter((c) => c !== null);
  return { type: element.tagName.toLowerCase(), props, children: under.length ? under : null };
};

/** Draws into the document, as react-test-renderer's `create` draws into nothing. Call it inside `act`, as there. */
export function create(element: ReactNode): DomTree {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  root.render(element);
  return {
    // Everything drawn, in the document's order: the tree's own elements, and what its portals put in the body.
    root: wrap(container, () => [...document.body.querySelectorAll('*')].filter((e) => e !== container)),
    toJSON() { const drawn = [...container.childNodes].map(json).filter((c) => c !== null); return drawn.length > 1 ? drawn : drawn[0] ?? null; },
    update(next) { root.render(next); },
    unmount() { root.unmount(); container.remove(); },
  };
}
