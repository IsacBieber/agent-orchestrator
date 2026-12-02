import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';

export function decodeUtf8(content, source) {
  if (!isUtf8(content)) throw new SyntaxError(`Invalid UTF-8 in ${source}`);
  return content.toString('utf8');
}

export function parseJson(content) {
  return JSON.parse(content, (_key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new SyntaxError('JSON contains a number outside the supported range');
    }
    return value;
  });
}

export async function readUtf8Json(file) {
  return parseJson(decodeUtf8(await readFile(file), file));
}
