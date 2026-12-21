/** Convert common chat Markdown into the HTML tags supported by RichText. */
export function markdownToRichHtml(input: string): string {
  const blocks = input.replace(/\r\n?/g, '\n').split('\n').map(line => {
    const heading = line.match(/^ {0,3}(#{1,4})\s+(.+)$/);
    if (heading) return `<h${heading[1].length}>${heading[2]}</h${heading[1].length}>`;
    const item = line.match(/^ {0,3}[-*+]\s+(.+)$/);
    if (item) return `<li>${item[1]}</li>`;
    return line;
  }).join('\n');
  let inCode = false;
  return blocks.split(/(<[^>]+>)/g).map(part => {
    if (/^<code(?:\s|>)/i.test(part)) { inCode = true; return part; }
    if (/^<\/code\s*>/i.test(part)) { inCode = false; return part; }
    if (inCode || /^<[^>]+>$/.test(part)) return part;
    return part.split(/(`[^`\n]+`)/g).map(piece => {
      if (/^`[^`\n]+`$/.test(piece)) return `<code>${piece.slice(1, -1)}</code>`;
      return piece.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
    }).join('');
  }).join('');
}
