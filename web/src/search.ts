// Searching a table, apart from React. A query is words, and an item is found
// when every one of them is somewhere in what it says of itself or in the name
// of the group it is in: "work report" finds the report in the Work folder,
// and a folder's name finds everything in it. "#12" finds item 12.

const fold = (text: string): string => text.normalize("NFC").toLocaleLowerCase();

export function searchWords(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

export function matchesAll(words: string[], texts: (string | null | undefined)[]): boolean {
  if (words.length === 0) return true;
  const haystack = fold(texts.filter(Boolean).join("\n"));
  return words.every((word) => haystack.includes(word));
}
