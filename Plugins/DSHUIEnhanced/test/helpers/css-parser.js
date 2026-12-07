// A small CSS rule reader used to audit the plugin stylesheet.
//
// The stylesheet layers the same selectors across three theme passes, so the
// audit needs to know both where a rule sits and which layer it belongs to.
// A regex is not enough here: selectors span multiple lines and rules nest
// inside @media / @container blocks.

const LAYER_MARKERS = [
  ['PROTOTYPE_PARITY_START', 'parity'],
  ['PROTOTYPE_NEUTRAL_THEME_START', 'neutral'],
];

export function layerAt(css, offset) {
  let layer = 'base';
  for (const [marker, name] of LAYER_MARKERS) {
    const at = css.indexOf(marker);
    if (at >= 0 && at < offset) layer = name;
  }
  return layer;
}

function skipTrivia(text, from, to) {
  let index = from;
  while (index < to) {
    const char = text[index];
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f') {
      index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? to : end + 2;
      continue;
    }
    break;
  }
  return index;
}

function findBlockEnd(text, from, to) {
  let depth = 1;
  let quote = null;
  let index = from;
  while (index < to) {
    const char = text[index];
    if (quote) {
      if (char === '\\') { index += 2; continue; }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; index += 1; continue; }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? to : end + 2;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return to;
}

/**
 * Reads every style rule with its layer, at-rule context and source offsets.
 * @returns {{selector: string, layer: string, context: string, line: number,
 *   body: string, blockStart: number, blockEnd: number}[]}
 */
export function readStyleRules(css) {
  const rules = [];
  const to = css.length;

  const scan = (from, end, context) => {
    let cursor = skipTrivia(css, from, end);
    while (cursor < end) {
      const preludeStart = cursor;
      let quote = null;
      let index = cursor;
      let depth = 0;
      while (index < end) {
        const char = css[index];
        if (quote) {
          if (char === '\\') { index += 2; continue; }
          if (char === quote) quote = null;
          index += 1;
          continue;
        }
        if (char === '"' || char === "'") { quote = char; index += 1; continue; }
        if (char === '/' && css[index + 1] === '*') {
          const commentEnd = css.indexOf('*/', index + 2);
          index = commentEnd < 0 ? end : commentEnd + 2;
          continue;
        }
        if (char === '(' || char === '[') { depth += 1; index += 1; continue; }
        if (char === ')' || char === ']') { depth -= 1; index += 1; continue; }
        if (depth === 0 && (char === '{' || char === ';')) break;
        index += 1;
      }
      const prelude = css.slice(preludeStart, index).trim();
      if (index >= end) break;
      if (css[index] === ';') { cursor = skipTrivia(css, index + 1, end); continue; }
      const bodyStart = index + 1;
      const bodyEnd = findBlockEnd(css, bodyStart, end);
      const name = prelude.startsWith('@') ? prelude.slice(1).split(/[\s({]/)[0].toLowerCase() : '';
      if (name && ['media', 'container', 'supports', 'layer', 'scope'].includes(name)) {
        scan(bodyStart, bodyEnd, context ? `${context} >> ${prelude}` : prelude);
      } else if (!name) {
        rules.push({
          selector: prelude.replace(/\s+/g, ' '),
          layer: layerAt(css, preludeStart),
          context,
          body: css.slice(bodyStart, bodyEnd),
          blockStart: preludeStart,
          blockEnd: bodyEnd + 1,
          line: css.slice(0, preludeStart).split('\n').length,
        });
      }
      cursor = skipTrivia(css, bodyEnd + 1, end);
    }
  };

  scan(0, to, '');
  return rules;
}

/**
 * Lists selectors declared more than once inside the same layer and context.
 * Those are the duplicates that silently override each other; the same
 * selector across layers is a deliberate theme pass and is left alone.
 */
export function findDuplicateSelectors(css) {
  const seen = new Map();
  for (const rule of readStyleRules(css)) {
    const key = `${rule.layer}::${rule.context}::${rule.selector}`;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(rule.line);
  }
  return [...seen.entries()]
    .filter(([, lines]) => lines.length > 1)
    .map(([key, lines]) => ({ key, lines }));
}
