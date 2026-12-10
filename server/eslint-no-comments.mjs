const directive = /^(?:eslint|oxlint)-(?:disable|enable)\b|^svelte-ignore\b|^@ts-(?:expect-error|check)\b/;
const pragma = /^\/\s*<(?:reference|amd-)|^[#@]__[A-Z_]+__$|^@vite-ignore\b|^No default$/;
const attribution = /^Adapted from |^Copyright\b|@license\b|SPDX-License-Identifier/;

const textOf = (comment) => comment.value.replace(/^\*/, '').trim();

/** Lines of a SAFETY note, which is allowed only when a lint directive directly follows it. */
function safetyNotes(comments) {
  const allowed = new Set();
  let note = [];
  for (const [index, comment] of comments.entries()) {
    const adjacent = index > 0 && comment.loc.start.line === comments[index - 1].loc.end.line + 1;
    if (!adjacent) {
      note = [];
    }

    if (directive.test(textOf(comment))) {
      for (const line of note) {
        allowed.add(line);
      }

      note = [];
    } else if (comment.type === 'Line' && (note.length > 0 || textOf(comment).startsWith('SAFETY:'))) {
      note.push(comment);
    }
  }

  return allowed;
}

const noComments = {
  meta: {
    type: 'suggestion',
    schema: [{ type: 'object', properties: { allowDocComments: { type: 'boolean' } }, additionalProperties: false }],
    messages: {
      comment: 'No comments. Make the code say it, or record the reason in docs/adr/.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    const allowDocComments = context.options[0]?.allowDocComments === true;
    const allowed = (text) => directive.test(text) || pragma.test(text) || attribution.test(text);
    const report = (loc) => context.report({ loc, messageId: 'comment' });

    return {
      Program() {
        const comments = sourceCode.getAllComments();
        const notes = safetyNotes(comments);
        for (const comment of comments) {
          const documentation = allowDocComments && comment.type === 'Block' && comment.value.startsWith('*');
          if (comment.type !== 'Shebang' && !documentation && !allowed(textOf(comment)) && !notes.has(comment)) {
            report(comment.loc);
          }
        }
      },
      SvelteHTMLComment(node) {
        if (!allowed(node.value.trim())) {
          report(node.loc);
        }
      },
      SvelteStyleElement(node) {
        const [start, end] = node.range;
        for (const match of sourceCode.text.slice(start, end).matchAll(/\/\*[\s\S]*?\*\//g)) {
          report({
            start: sourceCode.getLocFromIndex(start + match.index),
            end: sourceCode.getLocFromIndex(start + match.index + match[0].length),
          });
        }
      },
    };
  },
};

export default { rules: { 'no-comments': noComments } };
