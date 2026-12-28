/** A block of an upload; `last` marks the final one (the only one that may be short or empty). */
export interface Block {
  data: Uint8Array<ArrayBuffer>;
  last: boolean;
}

/**
 * Cuts `content` into blocks of exactly `size` bytes, whatever the sizes of its chunks; the last
 * may be shorter. Content of no bytes is one empty last block. Holds one block at a time.
 */
export async function* blocksOf(
  content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<Block> {
  let parts: Uint8Array[] = [];
  let length = 0;
  const take = (): Uint8Array<ArrayBuffer> => {
    const data = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      data.set(part, offset);
      offset += part.length;
    }
    parts = [];
    length = 0;
    return data;
  };
  for await (const chunk of content) {
    for (let start = 0; start < chunk.length; ) {
      // A full block is given only once more bytes follow it: until then it may be the last.
      if (length === size) yield { data: take(), last: false };
      const end = Math.min(chunk.length, start + size - length);
      // copied: the source may reuse its buffer once it is asked for the next chunk
      parts.push(chunk.slice(start, end));
      length += end - start;
      start = end;
    }
  }
  yield { data: take(), last: true };
}
