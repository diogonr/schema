// Upstream documentation as the plain text a description holds.
import type { Node } from './source.ts';

export interface UnwrapOptions {
  // Items of a list (`*`, `-`, `•`, `1.`) and indented lines keep their own lines.
  lists?: boolean;
  // Runs of blank lines become one.
  collapse?: boolean;
}

// Lines of one paragraph joined, paragraphs kept apart.
export function unwrap(text: string | readonly string[], { lists = false, collapse = true }: UnwrapOptions = {}) {
  const joined = (typeof text === 'string' ? text : text.join('\n')).replace(
    lists ? /([^\n])\n(?![\n\s*•-]|\d+[.:])/g : /([^\n])\n(?!\n)/g,
    '$1 ',
  );
  return (collapse ? joined.replace(/\n{3,}/g, '\n\n') : joined).trim();
}

// The first `max` paragraphs of a text, each trimmed, with one blank line between them.
export const paragraphs = (text: string, { max = Number.POSITIVE_INFINITY } = {}): string =>
  text
    .split(/\n\s*\n/)
    .map(paragraph => paragraph.trim())
    .filter(Boolean)
    .slice(0, max)
    .join('\n\n');

const stripped = (text: string, marker: string) => text.slice(marker.length).replace(/^ /, '');

// The comment lines right above a node of a syntax tree, without the marker and the space after it. Only a comment on
// the line above counts, and not one that ends a line of code: that belongs to the code.
export function commentAbove(node: Node, marker?: string): string[];
// The comment lines right above `lines[index]`, with any indentation before the marker. `lines` are those of a file.
export function commentAbove(lines: readonly string[], index: number, marker?: string): string[];
export function commentAbove(target: Node | readonly string[], at?: string | number, marker?: string): string[] {
  const out: string[] = [];
  if (!('previousSibling' in target)) {
    const found = marker ?? '//';
    for (let line = (at as number) - 1; line >= 0 && target[line].trimStart().startsWith(found); line--)
      out.unshift(stripped(target[line].trimStart(), found));
    return out;
  }
  const found = (at as string | undefined) ?? '//';
  let below = target;
  for (
    let comment = below.previousSibling;
    comment?.type.endsWith('comment') &&
    comment.text.startsWith(found) &&
    comment.endPosition.row === below.startPosition.row - 1 &&
    comment.previousSibling?.endPosition.row !== comment.startPosition.row;
    comment = comment.previousSibling
  ) {
    out.unshift(stripped(comment.text, found));
    below = comment;
  }
  return out;
}
