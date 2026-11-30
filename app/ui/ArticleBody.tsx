import { useLayoutEffect, useRef } from 'react';
import { DOMSerializer } from 'prosemirror-model';
import type { ArticleSecret } from '../../shared/vault/types';
import { articleParser, articleSchema } from './article-markdown';

const serializer = DOMSerializer.fromSchema(articleSchema);

function MarkdownBody({ markdown }: { markdown: string }) {
  const body = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const doc = articleParser.parse(markdown);
    element.replaceChildren(serializer.serializeFragment(doc.content, { document: element.ownerDocument }));
  }, [markdown]);

  return <div ref={body} className="article-body markdown-body" dir="auto" />;
}

export function ArticleBody({ article }: { article: ArticleSecret }) {
  if (article.markdown !== undefined) return <MarkdownBody markdown={article.markdown} />;

  return (
    <div className="article-body">
      {article.blocks.map((block, index) => {
        if (block.type === 'heading') return <h3 key={index} dir="auto">{block.text}</h3>;
        if (block.type === 'quote') return <blockquote key={index}><bdi>{block.text}</bdi></blockquote>;
        if (block.type === 'code') return <div className="code" key={index}>{block.text}</div>;
        if (block.type === 'list') {
          return (
            <ul key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}><bdi>{item}</bdi></li>
              ))}
            </ul>
          );
        }
        return <p key={index} dir="auto">{block.text}</p>;
      })}
    </div>
  );
}
