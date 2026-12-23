// Checks run on an image's bytes before the browser decodes or renders it. Repository images are
// untrusted: a 389 KB PNG declared 20000×20000 pixels (2 GB decoded), and a 1.6 KB SVG of nested
// <use> references expanded to a million elements and hung the page. Pure functions (tested).

/** Most pixels an image may declare (about 200 MB decoded). */
export const MAX_PIXELS = 50_000_000;
/** Most elements an SVG's <use> references may expand to. */
export const MAX_SVG_USES = 10_000;

/** Width and height from a PNG, GIF, JPEG, WebP or BMP header; null when unknown or unreadable. */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const u32be = (o: number) => ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]!;
  const u16le = (o: number) => b[o]! | (b[o + 1]! << 8);
  const u16be = (o: number) => (b[o]! << 8) | b[o + 1]!;
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { w: u32be(16), h: u32be(20) }; // PNG IHDR (also APNG)
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { w: u16le(6), h: u16le(8) }; // GIF logical screen
  if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d) {
    const w = Math.abs(new DataView(b.buffer, b.byteOffset).getInt32(18, true));
    const h = Math.abs(new DataView(b.buffer, b.byteOffset).getInt32(22, true));
    return { w, h }; // BMP (negative height = top-down)
  }
  if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const kind = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (kind === "VP8X") return { w: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), h: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    if (kind === "VP8L") {
      const v = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return { w: 1 + (v & 0x3fff), h: 1 + ((v >>> 14) & 0x3fff) };
    }
    if (kind === "VP8 ") return { w: u16le(26) & 0x3fff, h: u16le(28) & 0x3fff };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the segments to the first SOFn, skipping any run of 0xFF fill bytes before each marker.
    let o = 2;
    while (o < b.length) {
      if (b[o] !== 0xff) return null;
      while (o < b.length && b[o] === 0xff) o++;
      if (o >= b.length) return null;
      const marker = b[o]!;
      o++;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (o + 2 > b.length) return null;
      const len = u16be(o);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return o + 7 <= b.length ? { w: u16be(o + 5), h: u16be(o + 3) } : null;
      }
      if (len < 2) return null;
      o += len;
    }
    return null;
  }
  return null;
}

/**
 * Strips XML comments, CDATA sections and processing instructions in O(n) time so fake tags inside
 * them cannot desync nesting. Declarations (`<!DOCTYPE ...>`) are emitted verbatim while respecting
 * quoted literals so `SYSTEM "<!--"` cannot swallow the rest of the document.
 */
function stripXmlNoise(svg: string): string {
  let out = "";
  let i = 0;
  const n = svg.length;
  while (i < n) {
    const lt = svg.indexOf("<", i);
    if (lt < 0) return out + svg.slice(i);
    if (svg.startsWith("<!--", lt)) {
      out += svg.slice(i, lt);
      const end = svg.indexOf("-->", lt + 4);
      if (end < 0) return out;
      i = end + 3;
    } else if (svg.startsWith("<![CDATA[", lt)) {
      out += svg.slice(i, lt);
      const end = svg.indexOf("]]>", lt + 9);
      if (end < 0) return out;
      i = end + 3;
    } else if (svg.startsWith("<?", lt)) {
      out += svg.slice(i, lt);
      const end = svg.indexOf("?>", lt + 2);
      if (end < 0) return out;
      i = end + 2;
    } else if (svg.startsWith("<!", lt)) {
      // Emit declaration verbatim, skipping quoted strings and tracking `[` ... `]` internal subsets.
      let j = lt + 2;
      let quote = "";
      let depth = 0;
      while (j < n) {
        const ch = svg[j++]!;
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          depth++;
        } else if (ch === "]") {
          if (depth > 0) depth--;
        } else if (ch === ">" && depth === 0) {
          break;
        }
      }
      out += svg.slice(i, j);
      i = j;
    } else {
      out += svg.slice(i, lt + 1);
      i = lt + 1;
    }
  }
  return out;
}

const XML_NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes XML character references in an attribute value so `&#35;id` and `&#00000035;id` match `#id`. */
function decodeXmlAttr(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#([0-9]+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g, (m, dec?: string, hex?: string, named?: string) => {
    if (named) return XML_NAMED[named]!;
    const raw = (dec ?? hex!).replace(/^0+/, "") || "0";
    if (raw.length > 7) return m;
    const cp = parseInt(raw, dec ? 10 : 16);
    if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return m;
    return String.fromCodePoint(cp);
  });
}

/** True if `s` contains an XML `<!ENTITY` declaration or an internal DTD subset (`<!DOCTYPE ... [...]>`). */
function hasInternalDtd(s: string): boolean {
  let i = 0;
  const n = s.length;
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt < 0 || lt + 2 >= n) return false;
    if (s[lt + 1] === "!") {
      const head = s.slice(lt + 2, lt + 9).toUpperCase();
      if (head.startsWith("ENTITY")) return true;
      if (head.startsWith("DOCTYPE")) {
        let j = lt + 9;
        let quote = "";
        while (j < n) {
          const ch = s[j]!;
          if (quote) {
            if (ch === quote) quote = "";
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === "[") {
            return true;
          } else if (ch === ">") {
            break;
          }
          j++;
        }
        i = j + 1;
        continue;
      }
    }
    i = lt + 1;
  }
  return false;
}

const isWs = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isNameStart = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c === 0x3a || c >= 0x80;
const isNameChar = (c: number) => isNameStart(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2e;

/**
 * How many elements the SVG's <use> references expand to (an upper bound): each <use> costs one
 * plus the expansion of everything inside the element it references. Cycles, internal DTDs and
 * the cap stop the walk early. Built in a single linear O(n) pass with direct parent→child edges
 * and evaluated iteratively (no O(depth × uses) blowup, no recursion stack overflow).
 */
export function svgUseExpansion(svg: string): number {
  const clean = stripXmlNoise(svg);
  if (hasInternalDtd(clean)) return MAX_SVG_USES + 1;

  // Graph of id-bearing elements: node 0 is unused sentinel; every element with id/xml:id gets a node.
  const idToNodes = new Map<string, number[]>();
  const childNodes: number[][] = [];
  const directUses: string[][] = [];
  const all: string[] = [];
  // Each open tag records the nearest enclosing node index (-1 if none).
  const openNode: number[] = [];

  const allocNode = (ids: string[], parentNode: number): number => {
    const idx = childNodes.length;
    childNodes.push([]);
    directUses.push([]);
    for (const id of ids) {
      let list = idToNodes.get(id);
      if (!list) {
        list = [];
        idToNodes.set(id, list);
      }
      list.push(idx);
    }
    if (parentNode >= 0) childNodes[parentNode]!.push(idx);
    return idx;
  };

  let i = 0;
  const n = clean.length;
  while (i < n) {
    const lt = clean.indexOf("<", i);
    if (lt < 0) break;
    i = lt + 1;
    if (i >= n) break;
    const c0 = clean.charCodeAt(i);
    if (c0 === 0x21 || c0 === 0x3f) {
      let quote = 0;
      while (i < n) {
        const ch = clean.charCodeAt(i++);
        if (quote) {
          if (ch === quote) quote = 0;
        } else if (ch === 0x22 || ch === 0x27) quote = ch;
        else if (ch === 0x3e) break;
      }
      continue;
    }
    const close = c0 === 0x2f; // '/'
    if (close) i++;
    if (i >= n || !isNameStart(clean.charCodeAt(i))) continue;
    const nameStart = i;
    while (i < n && isNameChar(clean.charCodeAt(i))) i++;
    const name = clean.slice(nameStart, i);
    if (close) {
      const gt = clean.indexOf(">", i);
      if (gt < 0) break;
      i = gt + 1;
      openNode.pop();
      continue;
    }
    const ids: string[] = [];
    const hrefs: string[] = [];
    let selfClose = false;
    let closedTag = false;
    while (i < n) {
      while (i < n && isWs(clean.charCodeAt(i))) i++;
      if (i >= n) break;
      const ch = clean.charCodeAt(i);
      if (ch === 0x3e) { // '>'
        i++;
        closedTag = true;
        break;
      }
      if (ch === 0x2f) { // '/'
        i++;
        if (i < n && clean.charCodeAt(i) === 0x3e) {
          selfClose = true;
          closedTag = true;
          i++;
          break;
        }
        continue;
      }
      if (ch === 0x3c) break; // unclosed tag before next '<': do not backtrack
      if (!isNameStart(ch)) {
        i++;
        continue;
      }
      const aStart = i;
      while (i < n && isNameChar(clean.charCodeAt(i))) i++;
      const aName = clean.slice(aStart, i);
      while (i < n && isWs(clean.charCodeAt(i))) i++;
      if (i >= n || clean.charCodeAt(i) !== 0x3d) continue; // '='
      i++;
      while (i < n && isWs(clean.charCodeAt(i))) i++;
      if (i >= n) break;
      const q = clean.charCodeAt(i);
      if (q === 0x22 || q === 0x27) {
        i++;
        const end = clean.indexOf(q === 0x22 ? '"' : "'", i);
        if (end < 0) {
          i = n;
          break;
        }
        const val = decodeXmlAttr(clean.slice(i, end));
        i = end + 1;
        if (aName === "id" || aName === "xml:id") {
          ids.push(val);
        } else if (aName === "href" || aName.endsWith(":href")) {
          hrefs.push(val);
        }
      } else {
        while (i < n && !isWs(clean.charCodeAt(i)) && clean.charCodeAt(i) !== 0x3e && clean.charCodeAt(i) !== 0x3c) i++;
      }
    }
    const parentNode = openNode.length ? openNode[openNode.length - 1]! : -1;
    const myNode = ids.length ? allocNode(ids, parentNode) : parentNode;
    const colon = name.lastIndexOf(":");
    const local = colon >= 0 ? name.slice(colon + 1) : name;
    if (local === "use") {
      for (const rawHref of hrefs) {
        const trimmed = rawHref.trim();
        if (!trimmed.startsWith("#")) continue;
        const target = trimmed.slice(1);
        all.push(target);
        if (myNode >= 0) directUses[myNode]!.push(target);
      }
    }
    if (closedTag && !selfClose) openNode.push(myNode);
    if (all.length > MAX_SVG_USES) return all.length;
  }

  // Iterative post-order evaluation of expansion counts (0 = unvisited, 1 = visiting, 2 = done).
  const nodeCount = childNodes.length;
  const state = new Uint8Array(nodeCount);
  const memo = new Float64Array(nodeCount).fill(-1);
  const stackNode: number[] = [];
  const stackPhase: number[] = [];

  const evalNode = (root: number): number => {
    if (memo[root]! >= 0) return memo[root]!;
    stackNode.push(root);
    stackPhase.push(0);
    while (stackNode.length) {
      const u = stackNode.pop()!;
      const phase = stackPhase.pop()!;
      if (phase === 0) {
        if (state[u] === 2) continue;
        if (state[u] === 1) return MAX_SVG_USES + 1; // cycle
        state[u] = 1;
        stackNode.push(u);
        stackPhase.push(1);
        for (const c of childNodes[u]!) {
          if (state[c] === 1) return MAX_SVG_USES + 1;
          if (state[c] === 0) {
            stackNode.push(c);
            stackPhase.push(0);
          }
        }
        for (const href of directUses[u]!) {
          const targets = idToNodes.get(href);
          if (!targets) continue;
          for (const t of targets) {
            if (state[t] === 1) return MAX_SVG_USES + 1;
            if (state[t] === 0) {
              stackNode.push(t);
              stackPhase.push(0);
            }
          }
        }
      } else {
        let sum = 0;
        for (const c of childNodes[u]!) {
          sum += memo[c]!;
          if (sum > MAX_SVG_USES) return sum;
        }
        for (const href of directUses[u]!) {
          sum += 1;
          const targets = idToNodes.get(href);
          if (targets) {
            for (const t of targets) {
              sum += memo[t]!;
              if (sum > MAX_SVG_USES) return sum;
            }
          }
          if (sum > MAX_SVG_USES) return sum;
        }
        state[u] = 2;
        memo[u] = sum;
      }
    }
    return memo[root]!;
  };

  let total = 0;
  for (const href of all) {
    total += 1;
    const targets = idToNodes.get(href);
    if (targets) {
      for (const t of targets) {
        total += evalNode(t);
        if (total > MAX_SVG_USES) return total;
      }
    }
    if (total > MAX_SVG_USES) return total;
  }
  return total;
}

/** True when `bytes` begins with a UTF-32 BOM or NUL-padded UTF-32 `<` prolog (unsupported by our scanner). */
function isUtf32(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const b0 = bytes[0]!;
  const b1 = bytes[1]!;
  const b2 = bytes[2]!;
  const b3 = bytes[3]!;
  if (b0 === 0xff && b1 === 0xfe && b2 === 0x00 && b3 === 0x00) return true; // UTF-32LE BOM
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0xfe && b3 === 0xff) return true; // UTF-32BE BOM
  if (b0 === 0x3c && b1 === 0x00 && b2 === 0x00 && b3 === 0x00) return true; // UTF-32LE '<'
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0x00 && b3 === 0x3c) return true; // UTF-32BE '<'
  return false;
}

/** Decodes SVG bytes honouring UTF-16 BOMs and NUL-padded UTF-16 XML prologs. */
function decodeSvgBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  }
  if (bytes.length >= 4) {
    if (bytes[0] === 0x3c && bytes[1] === 0x00 && bytes[3] === 0x00) return new TextDecoder("utf-16le").decode(bytes);
    if (bytes[0] === 0x00 && bytes[1] === 0x3c && bytes[2] === 0x00) return new TextDecoder("utf-16be").decode(bytes);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/** Why an image should not be rendered, or null when it is safe to draw. */
export function imageRefusal(bytes: Uint8Array, type: string): string | null {
  if (type === "image/svg+xml") {
    if (isUtf32(bytes)) return "This SVG uses an unsupported encoding and cannot be drawn safely.";
    return svgUseExpansion(decodeSvgBytes(bytes)) > MAX_SVG_USES ? "This SVG references itself too many times to draw safely." : null;
  }
  const size = imageSize(bytes);
  if (size && size.w * size.h > MAX_PIXELS) return `This image is ${size.w.toLocaleString()} × ${size.h.toLocaleString()} pixels, too large to draw safely.`;
  return null;
}
