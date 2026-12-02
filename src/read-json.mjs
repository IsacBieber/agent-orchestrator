import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { isNumberObject } from 'node:util/types';

export function decodeUtf8(content, source) {
  if (!isUtf8(content)) throw new SyntaxError(`Invalid UTF-8 in ${source}`);
  return content.toString('utf8');
}

function finiteJsonNumber(_key, value) {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new SyntaxError('JSON contains a number outside the supported range');
  }
  return value;
}

export function parseJson(content) {
  return JSON.parse(content, finiteJsonNumber);
}

export function stringifyJson(value) {
  // JSON.stringify unboxes Number objects after running its replacer.
  return JSON.stringify(value, (key, entry) => finiteJsonNumber(key, isNumberObject(entry) ? +entry : entry));
}

export async function readUtf8Json(file) {
  return parseJson(decodeUtf8(await readFile(file), file));
}
