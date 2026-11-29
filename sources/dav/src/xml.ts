// A small XML reader for WebDAV answers: elements with their local names (namespace prefixes
// differ from server to server and are dropped), their attributes, text with entities decoded.
// Enough for multistatus; not a general XML parser.

export interface XmlNode {
  name: string;
  /** Attributes by local name. */
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#")
      return String.fromCodePoint(
        e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1)),
      );
    return ENTITY[e.toLowerCase()] ?? all;
  });
}

/** Parses XML into a tree (the document's root element). Throws on what isn't XML at all. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const re =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([^\s/>]+)([^>]*?)(\/?)>|([^<]+)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const top = stack.at(-1) as XmlNode;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += decodeEntities(m[6]);
    else if (m[3]) {
      const name = m[3].includes(":") ? (m[3].split(":").at(-1) as string) : m[3];
      if (m[2]) {
        if (stack.length > 1) stack.pop();
      } else {
        const attrs: Record<string, string> = {};
        for (const a of (m[4] ?? "").matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
          const key = (a[1] as string).split(":").at(-1) as string;
          attrs[key] = decodeEntities(a[3] ?? a[4] ?? "");
        }
        const node: XmlNode = { name, attrs, children: [], text: "" };
        top.children.push(node);
        if (!m[5]) stack.push(node);
      }
    }
  }
  const first = root.children[0];
  if (!first) throw new Error("not XML");
  return first;
}

/** The children with this local name. */
export const kids = (n: XmlNode | undefined, name: string) =>
  n ? n.children.filter((c) => c.name === name) : [];
/** The first child with this local name. */
export const kid = (n: XmlNode | undefined, name: string) =>
  n?.children.find((c) => c.name === name);
/** Every element below with this local name. */
export function find(n: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (x: XmlNode) => {
    for (const c of x.children) {
      if (c.name === name) out.push(c);
      walk(c);
    }
  };
  walk(n);
  return out;
}
