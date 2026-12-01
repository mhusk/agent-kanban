export const DESCRIPTION_MARKDOWN_MAX_LENGTH = 20000;

export interface DescriptionText {
  type: 'text';
  text: string;
}

export interface DescriptionBold {
  type: 'bold';
  children: DescriptionInline[];
}

export interface DescriptionItalic {
  type: 'italic';
  children: DescriptionInline[];
}

export interface DescriptionStrike {
  type: 'strike';
  children: DescriptionInline[];
}

export interface DescriptionCode {
  type: 'code';
  text: string;
}

export interface DescriptionLink {
  type: 'link';
  href: string;
  children: DescriptionInline[];
}

export type DescriptionInline =
  | DescriptionText
  | DescriptionBold
  | DescriptionItalic
  | DescriptionStrike
  | DescriptionCode
  | DescriptionLink;

export interface DescriptionParagraph {
  type: 'paragraph';
  children: DescriptionInline[];
}

export interface DescriptionHeading {
  type: 'heading';
  level: 1 | 2 | 3;
  children: DescriptionInline[];
}

export interface DescriptionBulletList {
  type: 'bulletList';
  items: DescriptionInline[][];
}

export interface DescriptionOrderedList {
  type: 'orderedList';
  items: DescriptionInline[][];
}

export interface DescriptionCodeBlock {
  type: 'codeBlock';
  text: string;
}

export type DescriptionBlock =
  | DescriptionParagraph
  | DescriptionHeading
  | DescriptionBulletList
  | DescriptionOrderedList
  | DescriptionCodeBlock;

export interface DescriptionDocument {
  blocks: DescriptionBlock[];
}

const BULLET_PATTERN = /^[-*+]\s+(.*)$/;
const ORDERED_PATTERN = /^\d+\.\s+(.*)$/;
const HEADING_PATTERN = /^(#{1,3})\s+(.*)$/;

export function isSafeDescriptionHref(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function parseDescriptionMarkdown(source: string): DescriptionDocument {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: DescriptionBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    if (line.startsWith('```')) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? '').startsWith('```')) {
        body.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push({ type: 'codeBlock', text: body.join('\n') });
      continue;
    }

    const heading = HEADING_PATTERN.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      blocks.push({
        type: 'heading',
        level: level === 2 || level === 3 ? level : 1,
        children: parseInlines(heading[2] ?? ''),
      });
      index += 1;
      continue;
    }

    const bullet = BULLET_PATTERN.exec(line);
    if (bullet) {
      const items: DescriptionInline[][] = [];
      while (index < lines.length) {
        const item = BULLET_PATTERN.exec(lines[index] ?? '');
        if (!item) {
          break;
        }
        items.push(parseInlines(item[1] ?? ''));
        index += 1;
      }
      blocks.push({ type: 'bulletList', items });
      continue;
    }

    const ordered = ORDERED_PATTERN.exec(line);
    if (ordered) {
      const items: DescriptionInline[][] = [];
      while (index < lines.length) {
        const item = ORDERED_PATTERN.exec(lines[index] ?? '');
        if (!item) {
          break;
        }
        items.push(parseInlines(item[1] ?? ''));
        index += 1;
      }
      blocks.push({ type: 'orderedList', items });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] ?? '';
      if (current.trim().length === 0 || isSpecialLine(current)) {
        break;
      }
      paragraph.push(current);
      index += 1;
    }
    blocks.push({ type: 'paragraph', children: parseInlines(paragraph.join('\n')) });
  }

  return { blocks };
}

export function serializeDescriptionMarkdown(document: DescriptionDocument): string {
  return document.blocks.map(serializeBlock).join('\n\n');
}

function isSpecialLine(line: string): boolean {
  return (
    line.startsWith('```') ||
    HEADING_PATTERN.test(line) ||
    BULLET_PATTERN.test(line) ||
    ORDERED_PATTERN.test(line)
  );
}

function parseInlines(source: string): DescriptionInline[] {
  const nodes: DescriptionInline[] = [];
  let index = 0;

  const pushText = (text: string) => {
    if (text.length === 0) {
      return;
    }
    const last = nodes[nodes.length - 1];
    if (last?.type === 'text') {
      last.text += text;
      return;
    }
    nodes.push({ type: 'text', text });
  };

  while (index < source.length) {
    const rest = source.slice(index);
    const previous = index > 0 ? source[index - 1] : '';
    const image = matchMarkdownLink(rest, true);
    if (image) {
      pushText(image.label);
      index += image.length;
      continue;
    }
    const link = matchMarkdownLink(rest, false);
    if (link) {
      const href = link.href.trim();
      const label = parseInlines(link.label);
      if (isSafeDescriptionHref(href)) {
        nodes.push({ type: 'link', href, children: label });
      } else {
        for (const child of label) {
          if (child.type === 'text') {
            pushText(child.text);
          } else {
            nodes.push(child);
          }
        }
      }
      index += link.length;
      continue;
    }
    const code = /^`([^`\n]+)`/.exec(rest);
    if (code) {
      nodes.push({ type: 'code', text: code[1] ?? '' });
      index += code[0].length;
      continue;
    }
    const wrapped = matchWrapped(rest, '~~') ?? matchWrapped(rest, '**');
    if (wrapped?.delimiter === '~~') {
      nodes.push({ type: 'strike', children: parseInlines(wrapped.inner) });
      index += wrapped.length;
      continue;
    }
    if (wrapped?.delimiter === '**') {
      nodes.push({ type: 'bold', children: parseInlines(wrapped.inner) });
      index += wrapped.length;
      continue;
    }
    const italic = matchItalicStar(rest) ?? matchItalicUnderscore(rest, previous ?? '');
    if (italic) {
      nodes.push({ type: 'italic', children: parseInlines(italic.inner) });
      index += italic.length;
      continue;
    }
    pushText(rest[0] ?? '');
    index += 1;
  }

  return nodes;
}

function matchMarkdownLink(
  source: string,
  image: boolean,
): { label: string; href: string; length: number } | null {
  const prefix = image ? '![' : '[';
  if (!source.startsWith(prefix)) {
    return null;
  }
  const labelStart = prefix.length;
  const labelEnd = source.indexOf(']', labelStart);
  if (labelEnd === -1 || source[labelEnd + 1] !== '(') {
    return null;
  }
  let depth = 0;
  for (let index = labelEnd + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        return {
          label: source.slice(labelStart, labelEnd),
          href: source.slice(labelEnd + 2, index),
          length: index + 1,
        };
      }
    }
  }
  return null;
}

function matchWrapped(
  source: string,
  delimiter: '~~' | '**',
): { delimiter: '~~' | '**'; inner: string; length: number } | null {
  if (!source.startsWith(delimiter)) {
    return null;
  }
  const close = source.indexOf(delimiter, delimiter.length);
  if (close === -1) {
    return null;
  }
  const inner = source.slice(delimiter.length, close);
  if (inner.length === 0 || inner.includes('\n')) {
    return null;
  }
  return { delimiter, inner, length: close + delimiter.length };
}

function matchItalicStar(source: string): { inner: string; length: number } | null {
  if (!source.startsWith('*') || source.startsWith('**')) {
    return null;
  }
  const next = source[1];
  if (next === undefined || next === ' ' || next === '\n') {
    return null;
  }
  for (let index = 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\n') {
      return null;
    }
    if (char === '*' && source[index + 1] !== '*' && source[index - 1] !== '*') {
      const inner = source.slice(1, index);
      if (inner.length === 0 || inner.endsWith(' ')) {
        return null;
      }
      return { inner, length: index + 1 };
    }
  }
  return null;
}

function matchItalicUnderscore(
  source: string,
  previous: string,
): { inner: string; length: number } | null {
  if (!source.startsWith('_') || /[A-Za-z0-9]/.test(previous)) {
    return null;
  }
  const next = source[1];
  if (next === undefined || next === ' ' || next === '_' || next === '\n') {
    return null;
  }
  const close = source.indexOf('_', 1);
  if (close <= 1) {
    return null;
  }
  const inner = source.slice(1, close);
  if (inner.length === 0 || /\s/.test(inner)) {
    return null;
  }
  const after = source[close + 1] ?? '';
  if (/[A-Za-z0-9]/.test(after)) {
    return null;
  }
  return { inner, length: close + 1 };
}

function serializeBlock(block: DescriptionBlock): string {
  switch (block.type) {
    case 'paragraph':
      return serializeInlines(block.children);
    case 'heading':
      return `${'#'.repeat(block.level)} ${serializeInlines(block.children)}`;
    case 'bulletList':
      return block.items.map((item) => `- ${serializeInlines(item)}`).join('\n');
    case 'orderedList':
      return block.items.map((item, index) => `${index + 1}. ${serializeInlines(item)}`).join('\n');
    case 'codeBlock':
      return `\`\`\`\n${block.text}\n\`\`\``;
    default: {
      const unreachable: never = block;
      return unreachable;
    }
  }
}

function serializeInlines(nodes: readonly DescriptionInline[]): string {
  return nodes.map(serializeInline).join('');
}

function serializeInline(node: DescriptionInline): string {
  switch (node.type) {
    case 'text':
      return node.text;
    case 'code':
      return `\`${node.text}\``;
    case 'bold':
      return `**${serializeInlines(node.children)}**`;
    case 'italic':
      return `*${serializeInlines(node.children)}*`;
    case 'strike':
      return `~~${serializeInlines(node.children)}~~`;
    case 'link':
      if (!isSafeDescriptionHref(node.href)) {
        return serializeInlines(node.children);
      }
      return `[${serializeInlines(node.children)}](${node.href})`;
    default: {
      const unreachable: never = node;
      return unreachable;
    }
  }
}
