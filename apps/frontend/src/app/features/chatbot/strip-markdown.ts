/**
 * Safety net for assistant replies: the model is told to answer in plain text,
 * but if it still emits Markdown emphasis or heading marks, drop the markers
 * (the text itself is kept). Output is still rendered as plain text, never HTML.
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1');
}
