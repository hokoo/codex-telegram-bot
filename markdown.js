import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt();
const inlineStyles = {strong: 'bold', em: 'italic', s: 'strikethrough'};

function linkUrl(href) {
  try {
    const url = new URL(href);
    if (['http:', 'https:', 'tg:', 'mailto:', 'tel:'].includes(url.protocol)) return url.href;
  } catch { /* Local paths and relative links are shown as text. */ }
}

export function formatMarkdown(source) {
  let text = '';
  const entities = [], spans = [], lists = [];
  const open = (type, extras = {}) => spans.push({type, offset: text.length, ...extras});
  const add = (entity, end = text.length) => {
    if (end > entity.offset && !spans.some(span => span.type === entity.type))
      entities.push({...entity, length: end - entity.offset});
  };
  const breaks = count => {
    if (text && !text.endsWith('\n'.repeat(count)))
      text += text.endsWith('\n') ? '\n'.repeat(count - 1) : '\n'.repeat(count);
  };

  function render(tokens) {
    for (const token of tokens) {
      const name = token.type.replace(/_(open|close)$/, '');
      if (Object.hasOwn(inlineStyles, name) || name === 'heading') {
        if (token.nesting === 1) open(name === 'heading' ? 'bold' : inlineStyles[name]);
        else {
          add(spans.pop());
          if (name === 'heading') breaks(2);
        }
        continue;
      }

      switch (token.type) {
        case 'inline': render(token.children); break;
        case 'text': text += token.content; break;
        case 'softbreak':
        case 'hardbreak': text += '\n'; break;
        case 'link_open': {
          const href = token.attrGet('href');
          const url = linkUrl(href);
          open('text_link', url ? {url} : {href});
          break;
        }
        case 'link_close': {
          const {href, ...entity} = spans.pop();
          if (href === undefined) add(entity);
          else if (href && text.slice(entity.offset) !== href) text += ` (${href})`;
          break;
        }
        case 'code_inline': {
          const offset = text.length;
          text += token.content;
          // Telegram disallows code inside another entity. Keep the enclosing
          // entity, including links with a code-formatted label.
          if (!spans.some(span => span.href === undefined)) add({type: 'code', offset});
          break;
        }
        case 'fence':
        case 'code_block': {
          breaks(2);
          const offset = text.length;
          text += token.content.replace(/\n$/, '');
          const language = /^[\w+#.-]+/.exec(token.info.trim())?.[0];
          add({type: 'pre', offset, ...(language ? {language} : {})});
          breaks(2);
          break;
        }
        case 'image': {
          const src = token.attrGet('src');
          text += token.content ? `${token.content} (${src})` : src;
          break;
        }
        case 'paragraph_close': breaks(token.hidden ? 1 : 2); break;
        case 'bullet_list_open': lists.push(null); break;
        case 'ordered_list_open': lists.push(Number(token.attrGet('start') ?? 1)); break;
        case 'bullet_list_close':
        case 'ordered_list_close':
          lists.pop();
          breaks(lists.length ? 1 : 2);
          break;
        case 'list_item_open': {
          breaks(1);
          const index = lists.length - 1;
          text += '  '.repeat(index) + (lists[index] === null ? '• ' : `${lists[index]++}. `);
          break;
        }
        case 'blockquote_open': text += '› '; break;
        case 'blockquote_close': breaks(2); break;
        case 'hr': text += '———'; breaks(2); break;
        case 'th_close':
        case 'td_close': text += '  │  '; break;
        case 'tr_close': text = text.replace(/  │  $/, '') + '\n'; break;
        case 'table_close': breaks(2); break;
      }
    }
  }

  render(markdown.parse(source, {}));
  text = text.replace(/\n+$/, '');
  entities.sort((left, right) => left.offset - right.offset || right.length - left.length);
  return {text, entities: entities.filter(entity => entity.offset < text.length)
    .map(entity => ({...entity, length: Math.min(entity.length, text.length - entity.offset)}))};
}
