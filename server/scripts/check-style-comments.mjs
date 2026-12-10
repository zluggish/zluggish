import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const files = execFileSync('git', ['ls-files', '-z', '--', 'web', 'sites'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter((file) => /\.(?:css|html)$/.test(file));
const found = files.flatMap((file) => {
  const text = readFileSync(`${root}/${file}`, 'utf8');
  const pattern = file.endsWith('.css') ? /\/\*(?!!)/g : /\/\*(?!!)|<!--/g;
  return [...text.matchAll(pattern)].map((match) => `${file}:${text.slice(0, match.index).split('\n').length}`);
});

for (const location of found) {
  console.error(`${location} No comments. Make the code say it, or record the reason in docs/adr/.`);
}

process.exitCode = found.length > 0 ? 1 : 0;
