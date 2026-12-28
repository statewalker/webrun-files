/** What a List Blobs answer says, read without an XML parser: a browser's Worker and workerd have
 * no DOMParser, and the service's answer has a fixed shape with every text escaped. */

export interface BlobEntry {
  name: string;
  /** A directory's marker, or a directory of an account with a hierarchical namespace. */
  directory: boolean;
  size: number;
  lastModified: number;
}

export interface BlobPage {
  blobs: BlobEntry[];
  /** The directories a delimited listing groups names under ("docs/"). */
  prefixes: string[];
  /** Where the next page starts; "" at the end. */
  next: string;
}

const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

const unescaped = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex, dec, name) => {
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    if (dec) return String.fromCodePoint(Number.parseInt(dec, 10));
    return NAMED[name] ?? whole;
  });

function nameIn(xml: string): string {
  const [, encoded, name = ""] = /<Name(\s+Encoded="true")?\s*>([^<]*)<\/Name>/i.exec(xml) ?? [];
  return encoded ? decodeURIComponent(unescaped(name)) : unescaped(name);
}

const textOf = (xml: string, tag: string) =>
  unescaped(new RegExp(`<${tag}>([^<]*)</${tag}>`, "i").exec(xml)?.[1] ?? "");

export function parseListing(xml: string): BlobPage {
  const blobs: BlobEntry[] = [];
  const prefixes: string[] = [];
  for (const [, tag, inner = ""] of xml.matchAll(/<(Blob|BlobPrefix)>(.*?)<\/\1>/gs)) {
    if (tag === "BlobPrefix") prefixes.push(nameIn(inner));
    else
      blobs.push({
        name: nameIn(inner),
        directory:
          textOf(inner, "hdi_isfolder") === "true" || textOf(inner, "ResourceType") === "directory",
        size: Number(textOf(inner, "Content-Length")),
        lastModified: Date.parse(textOf(inner, "Last-Modified")),
      });
  }
  return { blobs, prefixes, next: textOf(xml, "NextMarker") };
}
