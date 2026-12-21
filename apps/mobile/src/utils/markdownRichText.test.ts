import { markdownToRichHtml } from './markdownRichText';
test('converts headings, lists and inline emphasis', () => {
  expect(markdownToRichHtml('### Heading\n* **Bold** text\n- *italic*')).toBe('<h3>Heading</h3>\n<li><strong>Bold</strong> text</li>\n<li><em>italic</em></li>');
});
test('preserves existing HTML, entities and code', () => {
  expect(markdownToRichHtml('<p><strong>Existing</strong> &lt; 3</p>\n<code>**literal**</code> `*code*`')).toBe('<p><strong>Existing</strong> &lt; 3</p>\n<code>**literal**</code> <code>*code*</code>');
});
test('keeps incomplete streamed markers visible until closed', () => {
  expect(markdownToRichHtml('### Part\n* **incomplete')).toBe('<h3>Part</h3>\n<li>**incomplete</li>');
  expect(markdownToRichHtml('**complete**')).toBe('<strong>complete</strong>');
});
