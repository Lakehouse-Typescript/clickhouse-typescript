// Display widths of all code points (0, 1 or 2 columns) as run lengths: a letter for the width and the run length.
// Derived from the East Asian Width and General Category properties of Unicode; unassigned code points have width 0.
const WIDTH_RUNS =
  'a32b95a33b13ab594a112b8a2b6a4b7abab20ab224a7b166ab38a2b50a2b3a46baba2ba2ba9b27a4b6a17b10a11ba2b45a21b16ab101a8' +
  'ba6b2a2ba4b32a2bab30a29b89a11ba14b43a9b7a3b24a4ba9ba3ba7b15ab25a5bab11a53b21ab8a70b54a3ba18ba7b10a2b29a4b8a2b2' +
  'a2b22ab7aba3b4a3ba16ba13b2ab3a4b24a7b6a4b2a2b22ab7ab2ab2ab2a31b4aba7b10a2b3aba14b9ab3ab22ab7ab2ab5a3ba18ba15b2' +
  'a4b12a7ba11b8a2b2a2b22ab7ab2ab5a3ba30b2ab3a4b18a11bab6a3b3ab4a3b2abab2a3b2a3b3a3b12a22ba21b21a10b8ab3ab23ab16a' +
  '3ba26b3a5b2a4b10a8b9a3b9ab3ab23ab10ab5a3ba32bab2a4b10ab2a18b8ab3ab41a2ba16b2a4b3ab10a4b26a5b18a3b24ab9aba2b7a3' +
  '1b10a4ba12b48ab2a11b8a8b13a37b2aba2b2aba2ba6b4ab7ab3ababa2b2ab4ab2a9ba2b5aba9b10a2b4a32b24a2b27ababab4a2b8ab36' +
  'a24ba2b5a49b8ab6ab13a37b43a20b23a4b4a3ba3b2a7b3a4b13a12bab10a4b40aba5ba2b48c96b233ab4a2b7abab4a2b41ab4a2b33ab4' +
  'a2b7abab4a2b15ab57ab4a2b67a5b29a3b26a6b86a2b6a2b669a3b89a7b13ab4a14b18a3b2a9b18a14b13ab3a15b52a32b9a3b10a6b10a' +
  '6b11a5b10a6b89a7b5a2b34aba5b70a10b31a33ba3b42a2b5a11b44a4b26a6b11a3b57a7b55a43b10a6b10a6b14a87b47a17b7a4b27a9b' +
  '9a6b30a13b56a22b40a23b15a3b60a7b43a2b11a11ba21b4ab4a3b2a9b192a64b278a2b6a2b38a2b6a2b8abababab31a2b53ab15ab14a2' +
  'b6ab19a2b3ab9ab11a5b24a7b49a16b2a2b27ab13a3b32a64b140a4b394c2b13c2b190c4b3cb2cb51a25b11a21b413c2b21c2b50c12b43' +
  'cb19cb13cb8c2b17c2b5c2b8cb5cb21cb7c2bcb4cb2cb7cb4c2b28cb35cbcb4c3bcb61c3b24cb14cb859c2b51cb4cb30a2b32a2b49ab53' +
  'ab47ab47ab143a3b2a5b45aba5ba2b56a7b2a15b23a9b7ab7ab7ab7ab7ab7ab7ab7a33b79a49c26ac89a12c214a26c12a4c42a6c15bac8' +
  '6a4c101a5c43ac94ac43a5c36a12c47ac40b8c175ac6848b64c22157a3c55a9b348a20b47a4ba10b32a2b80a2b6a8b186a61b11ab3ab4a' +
  'b23a5b4a4b10a6b56a10b50a26b12a24b13ab38a8b25a24bc29a7b47a14b13ab11a4b7ab25ab41a23b3ab8a4b10a2b31a3b50aba3b2a2b' +
  '5a2baba24b16a5b5a12b6a2b6a2b6a9b7ab7ab54a10b115a8ba4b10a6c11172a12b23a4b49a2052b6400c512b7a12b5a5bab24ab5abab2' +
  'ab2ab124a17b365a16b64a2b54a40b14a18c10a22c35ac19ac4a4b5ab135a4c96b94a3b6a2b6a2b6a2b3a3c7ab7a13b2a2b12ab26ab19a' +
  'b2ab15a2b14a34b123a5b3a4b45a3b88ab12a4ba47b45a131b29a3b49a16b27a4b36a9b30a5b38a10b30ab37a4b14a42b158a2b10a6b36' +
  'a4b36a4b40a8b52a11ba144b311a9b22a10b8a152b6a2bab44ab2a3ba2b23ab72a8b9a48b19ab2a5b33a3b27a5ba64b56a4b20a2b47a15' +
  'b4ab3ab29a10b9a7b9a7b64a32b37a6b12a9b54a3b29a2b27a5b26a7b4a12b7a80b73a55b51a13b51a7b42a12b10a294b31a129b40a8b2' +
  '2a11b9a169b53a15b7a4b30a19b45a11b2ab4a14b25a7b10a9b36a15b15a11b35ab3a12b48a14b8a4ba2b16ab20a11b18ab25a12b6a66b' +
  '7abab4ab15ab11a6b47a17b10a11b8a2b2a2b22ab7ab2ab5a3ba18ba12b5a158b53a18b19ababa34b48a20b4a8b10a166b47a18b27a36b' +
  '48a17b4a11b10a6b13a19b43a21b10a54b27a21b16a192b44a15ba100b83a12ba256ba10b40a7ba4b8a9ba11b40a2b4a16b9a29b57a263' +
  'b9ab37a17b6a10b29a3b32a112b7ab2ab38a21ba9b10a6b6ab2ab32a14ba7b10a310b19a4b2a263b922a102b111ab5a11b196a2748b107' +
  '1a4049b583a8633b569a7b31ab10a4b2a96b30a7ba10b48a7b15a10b10ab7ab21a5b19a688b91a101b69a11ba66b13a64c2a30c6130a14' +
  'c755a9485c287a81c396a2308b107a5b13a3b9a7b10a2ba2ba4960b246a10b39a2b60a5b3a22b2a7b30a4b59a23b66a3ba154b20a12b87' +
  'a9b25a135b85ab71ab2a2ba2b2a2b4ab12abab7ab65ab4a2b8ab7ab28ab4ab5aba3b7ab340a2b292a2b562a55b4a50b8ab14ab7a3444b1' +
  '97a2b9a48b68a12b10a4b2a785b68a331b4ab27ab2aba2bab10ab4ababa6ba4bababab3ab2aba2bababababab2aba2b4ab7ab4ab4abab1' +
  '0ab17a5b3ab5ab17a52b2a270b44a4b100a12b15a2b15ab15ab37a10b13a3b92a4b61a57b26cb2a13c10bc20bc2b9ca4c9a7b2a14c6a15' +
  '4b634cb41cb300c2b2a11b13a3b4c6a6b116a12b89a39b12a4b56a8b10a6b40a8b30a82b12a4b9c38ac49a2c4a3cac4b5c30a13c10a6bc' +
  '2a13c48a96b14a1426c65534a2c65534a720898b65534a2b65534a2';

let widths: Uint8Array | undefined;

function widthTable(): Uint8Array {
  const table = new Uint8Array(0x110000);
  let position = 0;
  for (const match of WIDTH_RUNS.matchAll(/([abc])(\d*)/g)) {
    const count = match[2] === '' ? 1 : Number(match[2]);
    if (match[1] !== 'a') table.fill(match[1] === 'b' ? 1 : 2, position, position + count);
    position += count;
  }
  return table;
}

export function codePointWidth(codePoint: number): number {
  if (codePoint < 0x300) return codePoint < 32 || codePoint >= 127 && codePoint < 160 || codePoint === 173 ? 0 : 1;
  widths ??= widthTable();
  return widths[codePoint] ?? 0;
}

function isAsciiText(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 32 || code > 126) return false;
  }
  return true;
}

/** Number of terminal columns of a text; a tab advances to the next multiple of eight, counted from `prefix`. */
export function displayWidth(text: string, prefix = 0): number {
  if (isAsciiText(text)) return text.length;
  // eslint-disable-next-line no-control-regex
  if (text.includes('\u001b')) text = text.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|[^[])/g, '');
  let width = 0;
  for (const character of text) {
    if (character === '\t') width += 8 - (prefix + width) % 8;
    else width += codePointWidth(character.codePointAt(0)!);
  }
  return width;
}

/** The longest start of the text that fits into `limit` columns. */
export function textBeforeWidth(text: string, prefix: number, limit: number): string {
  if (isAsciiText(text)) return text.slice(0, limit);
  let width = 0;
  let end = 0;
  for (const character of text) {
    width += character === '\t' ? 8 - (prefix + width) % 8 : codePointWidth(character.codePointAt(0)!);
    if (width > limit) break;
    end += character.length;
  }
  return text.slice(0, end);
}
