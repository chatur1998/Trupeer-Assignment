import type { Extensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown, MarkdownManager } from '@tiptap/markdown';
import { TableKit } from '@tiptap/extension-table';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight';
import { common, createLowlight } from 'lowlight';
import { ImageNode } from './ImageNode';

const lowlight = createLowlight(common);

/**
 * @tiptap/markdown HTML-encodes every `&`, `<` and `>` in text, so "SSO & SAML"
 * would be stored as "SSO &amp; SAML". That's valid but makes the stored markdown
 * noisy and diff-unfriendly. Keep only the encodings that are needed to stop text
 * being re-parsed as an entity or an HTML tag.
 */
const proto = MarkdownManager.prototype as unknown as {
  encodeTextForMarkdown: (text: string, node: unknown, parent: unknown) => string;
  __msPatched?: boolean;
};
if (!proto.__msPatched) {
  const original = proto.encodeTextForMarkdown;
  proto.encodeTextForMarkdown = function (text, node, parent) {
    const out = original.call(this, text, node, parent);
    if (out === text) return out;
    return out
      .replace(/&amp;(?!#?\w+;)/g, '&')
      .replace(/&lt;(?![A-Za-z/!?])/g, '<')
      .replace(/(?<!^)&gt;/g, '>');
  };
  proto.__msPatched = true;
}

/** One extension list for the live editor and read-only version previews. */
export function buildExtensions(opts: { onEditImage?: (assetId: string) => void; placeholder?: boolean } = {}): Extensions {
  return [
    StarterKit.configure({
      codeBlock: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
    }),
    CodeBlockLowlight.configure({ lowlight, defaultLanguage: null, HTMLAttributes: { class: 'hljs' } }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    ImageNode.configure({ onEditImage: opts.onEditImage ?? (() => {}) }),
    ...(opts.placeholder
      ? [
          Placeholder.configure({
            placeholder: ({ node }) =>
              node.type.name === 'heading' ? 'Heading' : 'Write, paste markdown, or drop a screenshot…',
          }),
        ]
      : []),
    Markdown.configure({ indentation: { style: 'space', size: 2 } }),
  ];
}
