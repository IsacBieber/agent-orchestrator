import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';

export function decodeUtf8(content, source) {
  if (!isUtf8(content)) throw new SyntaxError(`Invalid UTF-8 in ${source}`);
  return content.toString('utf8');
}

export async function readUtf8Json(file) {
  return JSON.parse(decodeUtf8(await readFile(file), file));
}
