import { defaultMarkdownParser, defaultMarkdownSerializer, MarkdownParser, MarkdownSerializer } from 'prosemirror-markdown';
import { Schema } from 'prosemirror-model';
import type { Node as MarkdownNode } from 'prosemirror-model';
import type { ArticleSecret, ContentBlock } from '../../shared/vault/types';

export function safeArticleUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

const baseSchema = defaultMarkdownParser.schema.spec;
export const articleSchema = new Schema({
  nodes: baseSchema.nodes.update('image', {
    ...baseSchema.nodes.get('image')!,
    draggable: false,
    parseDOM: [],
    toDOM: ({ attrs }) => ['span', { class: 'article-image-reference' }, attrs.alt || ''],
  }),
  marks: baseSchema.marks!.update('link', {
    ...baseSchema.marks!.get('link')!,
    toDOM: ({ attrs }) => {
      const href = safeArticleUrl(attrs.href);
      return href
        ? ['a', { href, title: attrs.title, target: '_blank', rel: 'noopener noreferrer' }, 0]
        : ['span', 0];
    },
  }),
});

// CommonMark tokenization disables raw HTML. The schema limits output from
// both the editor and the reader, including inert Markdown image references.
export const articleParser = new MarkdownParser(
  articleSchema,
  defaultMarkdownParser.tokenizer,
  defaultMarkdownParser.tokens,
);

function resourceTarget(url: string, title?: string | null): string {
  const destination = '<' + url.replace(/[\\&<>]/g, '\\$&') + '>';
  if (!title) return destination;
  const escapedTitle = title.replace(/[\\&"]/g, '\\$&').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
  return destination + ' "' + escapedTitle + '"';
}

function longestRun(text: string, pattern: RegExp): number {
  let length = 0;
  for (const match of text.matchAll(pattern)) length = Math.max(length, match[0].length);
  return length;
}

function codeSpanDelimiter(text: string, closing: boolean): string {
  const backticks = longestRun(text, /`+/g);
  const marker = '`'.repeat(backticks + 1);
  const needsPadding = backticks > 0 || (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text));
  if (!needsPadding) return marker;
  return closing ? ' ' + marker : marker + ' ';
}

export const articleSerializer = new MarkdownSerializer(
  {
    ...defaultMarkdownSerializer.nodes,
    image(state, node) {
      const { alt, src, title } = node.attrs;
      state.write('![' + state.esc(alt ?? '') + '](' + resourceTarget(src, title) + ')');
    },
    code_block(state, node, parent, index) {
      const params = node.attrs.params ?? '';
      if (!params.includes('`')) {
        defaultMarkdownSerializer.nodes.code_block(state, node, parent, index);
        return;
      }

      // Only a tilde fence can contain a backtick in its info string.
      const fence = '~'.repeat(Math.max(3, longestRun(node.textContent, /~{3,}/g) + 1));
      state.write(fence + (params.startsWith('~') ? ' ' : '') + params + '\n');
      state.text(node.textContent, false);
      state.write('\n');
      state.write(fence);
      state.closeBlock(node);
    },
  },
  {
    ...defaultMarkdownSerializer.marks,
    link: {
      open: '[',
      close: (_state, mark) => '](' + resourceTarget(mark.attrs.href, mark.attrs.title) + ')',
      mixable: true,
    },
    code: {
      open: (_state, _mark, parent, index) => codeSpanDelimiter(parent.child(index).textContent, false),
      close: (_state, _mark, parent, index) => codeSpanDelimiter(parent.child(index - 1).textContent, true),
      escape: false,
    },
  },
  // Preserve literal entities, autolinks, trailing heading markers, and
  // parenthesis-style list markers. Leave hashes already escaped upstream alone.
  { escapeExtraCharacters: /[<&]|(?<![\\#])#+(?=[ \t]*$)|(?<=\d)\)(?=[ \t]|$)/g },
);

export function hasArticleContent(markdown: string): boolean {
  const doc = articleParser.parse(markdown);
  if (doc.textContent.trim()) return true;

  let hasNonTextContent = false;
  doc.descendants((node) => {
    if (node.type === articleSchema.nodes.horizontal_rule || node.type === articleSchema.nodes.image) {
      hasNonTextContent = true;
    }
    return !hasNonTextContent;
  });
  return hasNonTextContent;
}

function legacyInline(text: string): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  text.split(/\r\n?|\n/).forEach((line, index) => {
    if (index > 0) nodes.push(articleSchema.nodes.hard_break.create());
    if (line) nodes.push(articleSchema.text(line));
  });
  return nodes;
}

function legacyBlock(block: ContentBlock): MarkdownNode {
  const { paragraph, heading, blockquote, code_block, bullet_list, list_item } = articleSchema.nodes;
  if (block.type === 'list') {
    return block.items.length
      ? bullet_list.create({ tight: true }, block.items.map((item) =>
          list_item.create(null, paragraph.create(null, legacyInline(item))),
        ))
      : paragraph.create();
  }
  if (block.type === 'code') {
    return code_block.create(null, block.text ? articleSchema.text(block.text) : undefined);
  }

  const inline = legacyInline(block.text);
  if (block.type === 'heading') return heading.create({ level: 1 }, inline);
  if (block.type === 'quote') return blockquote.create(null, paragraph.create(null, inline));
  return paragraph.create(null, inline);
}

export function articleMarkdown(article: ArticleSecret): string {
  if (article.markdown !== undefined) return article.markdown;
  return articleSerializer.serialize(articleSchema.topNodeType.create(null, article.blocks.map(legacyBlock)));
}
