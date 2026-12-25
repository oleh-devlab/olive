// Searching a table, apart from React. A query is words, and an item is found
// when every one of them is somewhere in what it says of itself or in the name
// of the group it is in, while the groups are shown: "work report" finds the
// report in the Work folder, and a folder's name finds everything in it. A word like "#12" is a number,
// found only in item 12 -- not in 120, nor in a name that mentions it.

// Typed one way and stored another, an apostrophe is still one: м'ята, мʼята.
const APOSTROPHES = /[’ʼ‘`´]/g;

const fold = (text: string): string => text.normalize("NFC").replace(APOSTROPHES, "'").toLocaleLowerCase();

const NUMBER = /^#\d+$/;

export function searchWords(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

export function matchesAll(words: string[], texts: (string | null | undefined)[], id?: number): boolean {
  if (words.length === 0) return true;
  const haystack = fold(texts.filter(Boolean).join("\n"));
  return words.every((word) => (NUMBER.test(word) ? word === `#${id}` : haystack.includes(word)));
}
