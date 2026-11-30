import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { baseKeymap, chainCommands, exitCode, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { NodeRange } from 'prosemirror-model';
import type { MarkType, NodeType } from 'prosemirror-model';
import { liftListItem, splitListItem, wrapInList } from 'prosemirror-schema-list';
import { EditorState } from 'prosemirror-state';
import type { Command } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import 'prosemirror-view/style/prosemirror.css';
import { useLocale } from '../i18n/LocaleProvider';
import type { MessageKey } from '../i18n/catalog';
import { articleParser, articleSchema, articleSerializer, safeArticleUrl } from './article-markdown';
import { Icon } from './Icons';

const { nodes, marks } = articleSchema;
const insertHardBreak: Command = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create()).scrollIntoView());
  return true;
};
const editorPlugins = [
  history(),
  keymap({
    'Mod-b': toggleMark(marks.strong),
    'Mod-i': toggleMark(marks.em),
    'Mod-z': undo,
    'Shift-Mod-z': redo,
    'Mod-y': redo,
    'Shift-Enter': chainCommands(exitCode, insertHardBreak),
    Enter: splitListItem(nodes.list_item),
  }),
  keymap(baseKeymap),
];

function activeMark(state: EditorState | null, mark: MarkType): boolean {
  if (!state) return false;
  const { empty, from, to, $from } = state.selection;
  return empty
    ? Boolean(mark.isInSet(state.storedMarks ?? $from.marks()))
    : state.doc.rangeHasMark(from, to, mark);
}

function ancestorDepth(state: EditorState | null, type: NodeType): number {
  const from = state?.selection.$from;
  if (!from) return 0;
  for (let depth = from.depth; depth > 0; depth -= 1) {
    if (from.node(depth).type === type) return depth;
  }
  return 0;
}

function toggleList(type: NodeType): Command {
  const otherType = type === nodes.bullet_list ? nodes.ordered_list : nodes.bullet_list;
  return (state, dispatch) => {
    if (ancestorDepth(state, type)) return liftListItem(nodes.list_item)(state, dispatch);
    const depth = ancestorDepth(state, otherType);
    const { $from, $to } = state.selection;
    if (depth && $to.depth >= depth && $from.node(depth) === $to.node(depth)) {
      dispatch?.(state.tr.setNodeMarkup($from.before(depth), type, { tight: $from.node(depth).attrs.tight }));
      return true;
    }
    return wrapInList(type, { tight: true })(state, dispatch);
  };
}

const wrapQuote = wrapIn(nodes.blockquote);
const toggleQuote: Command = (state, dispatch) => {
  const depth = ancestorDepth(state, nodes.blockquote);
  if (!depth) return wrapQuote(state, dispatch);

  const { $from, to } = state.selection;
  const parentDepth = depth - 1;
  const parent = $from.node(parentDepth);
  const quoteIndex = $from.index(parentDepth);
  const quote = $from.node(depth);
  if (to > $from.end(depth) || !parent.canReplace(quoteIndex, quoteIndex + 1, quote.content)) {
    return false;
  }

  // Lift the quote's entire content so nested lists stay intact.
  const range = new NodeRange(state.doc.resolve($from.start(depth)), state.doc.resolve($from.end(depth)), depth);
  dispatch?.(state.tr.lift(range, parentDepth).scrollIntoView());
  return true;
};

interface EditorProps {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}

export function ArticleEditor({ value, onChange, disabled }: EditorProps) {
  const { t } = useLocale();
  const [mode, setMode] = useState<'rich' | 'markdown'>('rich');
  const labelId = useId();
  const modeGroup = useRef<HTMLDivElement>(null);
  const restoreModeFocus = useRef(false);
  const switchMode = (next: typeof mode) => {
    if (next === mode) return;
    restoreModeFocus.current = true;
    setMode(next);
  };
  useLayoutEffect(() => {
    if (!restoreModeFocus.current) return;
    restoreModeFocus.current = false;
    modeGroup.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
  }, [mode]);

  const modeControls = (
    <div ref={modeGroup} className="article-editor-modes" role="group" aria-label={t('正文编辑模式')}>
      <button type="button" aria-pressed={mode === 'rich'} disabled={disabled} onClick={() => switchMode('rich')}>
        {t('富文本')}
      </button>
      <button type="button" aria-pressed={mode === 'markdown'} disabled={disabled} onClick={() => switchMode('markdown')}>
        Markdown
      </button>
    </div>
  );
  return (
    <div className="field article-editor">
      <span id={labelId} hidden>{t('正文内容')}</span>
      {mode === 'rich' ? (
        <RichArticleEditor value={value} onChange={onChange} disabled={disabled} labelId={labelId} modeControls={modeControls} />
      ) : (
        <>
          <div className="article-format">{modeControls}</div>
          <textarea
            className="form-input markdown-input"
            aria-labelledby={labelId}
            dir="auto"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            disabled={disabled}
            spellCheck={false}
            autoCapitalize="off"
          />
        </>
      )}
    </div>
  );
}

function RichArticleEditor({ value, onChange, disabled, labelId, modeControls }: EditorProps & { labelId: string; modeControls: ReactNode }) {
  const { t } = useLocale();
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [initialValue] = useState(value);
  const [state, setState] = useState<EditorState | null>(null);
  const [linkValue, setLinkValue] = useState<string | null>(null);
  const [invalidLink, setInvalidLink] = useState(false);

  useLayoutEffect(() => {
    if (!host.current) return;
    const doc = articleParser.parse(initialValue);
    const editor = new EditorView(host.current, {
      state: EditorState.create({ doc, plugins: editorPlugins }),
      attributes: {
        class: 'article-body markdown-body article-rich-content',
        dir: 'auto',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-labelledby': labelId,
        spellcheck: 'false',
        autocapitalize: 'off',
      },
      handleDOMEvents: {
        paste(editor, event) {
          const text = event.clipboardData?.getData('text/plain');
          event.preventDefault();
          if (editor.editable && text) editor.pasteText(text, event);
          return true;
        },
        drop(_editor, event) {
          event.preventDefault();
          return true;
        },
      },
      handleClick: (_editor, _position, event) => {
        if (!(event.target instanceof Element) || !event.target.closest('a')) return false;
        event.preventDefault();
        return true;
      },
      dispatchTransaction(transaction) {
        const next = editor.state.apply(transaction);
        editor.updateState(next);
        setState(next);
        if (transaction.docChanged) {
          onChange(next.doc.eq(doc) ? initialValue : articleSerializer.serialize(next.doc));
        }
      },
    });
    view.current = editor;
    setState(editor.state);
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, [initialValue, labelId, onChange]);

  useLayoutEffect(() => {
    view.current?.setProps({ editable: () => !disabled });
  }, [disabled]);

  const run = (command: Command) => {
    const editor = view.current;
    if (!editor || disabled) return;
    command(editor.state, editor.dispatch, editor);
    editor.focus();
  };

  const addLink = () => {
    if (linkValue === null) return;
    const href = safeArticleUrl(linkValue.trim());
    if (!href) {
      setInvalidLink(true);
      return;
    }
    run((editorState, dispatch) => {
      const { empty, from, to } = editorState.selection;
      const mark = marks.link.create({ href });
      const transaction = empty
        ? editorState.tr.replaceSelectionWith(articleSchema.text(href, [mark]), false)
        : editorState.tr.removeMark(from, to, marks.link).addMark(from, to, mark);
      dispatch?.(transaction.scrollIntoView());
      return true;
    });
    setLinkValue(null);
    setInvalidLink(false);
  };

  const heading = state?.selection.$from.parent;
  const headingLevel = heading?.type === nodes.heading ? String(heading.attrs.level) : '0';
  const inQuote = Boolean(ancestorDepth(state, nodes.blockquote));
  const inCode = heading?.type === nodes.code_block;
  const controls: Array<{ label: MessageKey; glyph: string; active: boolean; command: Command }> = [
    { label: '粗体', glyph: 'B', active: activeMark(state, marks.strong), command: toggleMark(marks.strong) },
    { label: '斜体', glyph: '𝑰', active: activeMark(state, marks.em), command: toggleMark(marks.em) },
    { label: '项目列表', glyph: '• ≡', active: Boolean(ancestorDepth(state, nodes.bullet_list)), command: toggleList(nodes.bullet_list) },
    { label: '编号列表', glyph: '1. ≡', active: Boolean(ancestorDepth(state, nodes.ordered_list)), command: toggleList(nodes.ordered_list) },
    { label: '引用', glyph: '❝', active: inQuote, command: toggleQuote },
    { label: '行内代码', glyph: '</>', active: activeMark(state, marks.code), command: toggleMark(marks.code) },
    { label: '代码块', glyph: '{ }', active: inCode, command: setBlockType(inCode ? nodes.paragraph : nodes.code_block) },
  ];
  return (
    <div className="article-rich">
      <div className="article-format" role="group" aria-label={t('正文格式')}>
        <select
          aria-label={t('段落样式')}
          value={headingLevel}
          disabled={disabled}
          onChange={(event) => {
            const level = Number(event.target.value);
            run(level ? setBlockType(nodes.heading, { level }) : setBlockType(nodes.paragraph));
          }}
        >
          <option value="0">{t('段落')}</option>
          {[1, 2, 3, 4, 5, 6].map((level) => <option value={level} key={level}>{t('标题 {level}', { level })}</option>)}
        </select>
        {controls.map(({ label, glyph, active, command }) => (
          <button
            key={label}
            type="button"
            aria-label={t(label)}
            title={t(label)}
            aria-pressed={active}
            disabled={disabled || !state || !command(state)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(command)}
          >
            {glyph}
          </button>
        ))}
        <button
          type="button"
          aria-label={t('链接')}
          title={t('链接')}
          aria-expanded={linkValue !== null}
          disabled={disabled || !state || !toggleMark(marks.link)(state)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setInvalidLink(false);
            setLinkValue(linkValue === null ? '' : null);
          }}
        >
          <Icon name="link" />
        </button>
        {modeControls}
      </div>
      {linkValue !== null ? (
        <>
          <div className="article-link-input">
            <input
              className="form-input"
              aria-label={t('链接地址')}
              aria-invalid={invalidLink}
              dir="ltr"
              value={linkValue}
              placeholder="https://"
              disabled={disabled}
              autoFocus
              onChange={(event) => {
                setInvalidLink(false);
                setLinkValue(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  addLink();
                }
              }}
            />
            <button className="btn ghost" type="button" disabled={disabled} onClick={addLink}>{t('添加链接')}</button>
            <button className="icon-btn" type="button" aria-label={t('取消')} onClick={() => setLinkValue(null)}>
              <Icon name="x" />
            </button>
          </div>
          {invalidLink ? <div className="form-hint article-link-error" role="alert">{t('请输入有效的链接地址')}</div> : null}
        </>
      ) : null}
      <div className="article-rich-body" ref={host} />
    </div>
  );
}
