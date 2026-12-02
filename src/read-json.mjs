import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';

export async function readUtf8Json(file) {
  const content = await readFile(file);
  if (!isUtf8(content)) throw new SyntaxError(`Invalid UTF-8 in ${file}`);
  return JSON.parse(content.toString('utf8'));
}
