import { TicketReference, ViewPreview } from './entity-preview';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { visit, SKIP } from 'unist-util-visit';
import type { Root, PhrasingContent } from 'mdast';
import { SourceBlock } from './highlight';
import './prose.css';

function ticketReferences() {
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (node.type === 'link' || node.type === 'linkReference') return SKIP;
      if (node.type !== 'text' || index == null || !parent) return;
      const parts = node.value.split(/(\bt-\d+\b)/gi);
      if (parts.length === 1) return;
      const children: PhrasingContent[] = parts.map((value, i) =>
        i % 2
          ? { type: 'link', url: '?ticket=' + value.toLowerCase(), children: [{ type: 'text', value }] }
          : { type: 'text', value },
      );
      parent.children.splice(index, 1, ...children);
      return index + children.length;
    });
  };
}

/** An agent's or a member's words as the page shows them, wherever it shows them: the chat, a session's
 * conversation, a ticket, a comment, a knowledge page, a file. Markdown (GitHub's tables and lists, a line break
 * where the words break), never raw markup: HTML in the words is text, an image is dropped, and a link keeps only
 * an http(s) address or a ticket's own (t-123, which opens its preview; a GitHub pull request link previews too).
 * Code blocks are SourceBlocks. Its look is ./prose.css, the one stylesheet for prose; `compact` is a side form's
 * tighter spacing and quieter headings. */
export function Prose({ words, compact }: { words: string; compact?: boolean }) {
  return (
    <div className="loom-prose" data-compact={compact || undefined}>
      <Markdown
        remarkPlugins={[remarkGfm, remarkBreaks, ticketReferences]}
        disallowedElements={['img']}
        urlTransform={(url) => (/^(https?:\/\/|\?ticket=t-\d+$)/i.test(url) ? url : '')}
        components={{
          a: ({ href, children }) => {
            const id = href?.match(/^\?ticket=(t-\d+)$/i)?.[1];
            const pull = href?.match(/^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)\/?(?:[?#].*)?$/i);
            if (pull)
              return (
                <ViewPreview view={{ kind: 'pull', ref: pull[1] }} intent="Open this pull request on GitHub.">
                  <a href={href}>{children}</a>
                </ViewPreview>
              );
            return id ? (
              <TicketReference id={id.toLowerCase()}>{children}</TicketReference>
            ) : (
              <a href={href}>{children}</a>
            );
          },
          pre: ({ node, children }) => {
            const code = node?.children[0];
            if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>;
            const source = code.children.map((child) => (child.type === 'text' ? child.value : '')).join('');
            const language = String(code.properties.className || '').match(/language-([^ ,]+)/)?.[1];
            return <SourceBlock source={source} language={language || 'auto'} />;
          },
        }}
      >
        {words}
      </Markdown>
    </div>
  );
}
