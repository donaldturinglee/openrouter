import * as crypto from 'node:crypto';
interface AcNode {
  readonly next: Map<number, number>;
  fail: number;
  dictLink: number;
  outputs: number[];
}

export interface KeywordMatch {
  readonly keyword: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Deterministic UTF-16 code-unit Aho-Corasick multi-pattern matcher (`ROADMAP.md:377, 383`).
 */
export class AhoCorasickMatcher {
  private readonly keywords: readonly string[];
  private readonly caseInsensitive: boolean;
  private readonly nodes: AcNode[];
  /** Maximum UTF-16 length across all patterns (used for streaming hold-back window sizing!). */
  readonly maxKeywordLength: number;

  constructor(rawKeywords: readonly string[], caseInsensitive = true) {
    this.caseInsensitive = caseInsensitive;
    const deduped = [
      ...new Set(
        rawKeywords
          .map((k) => (caseInsensitive ? k.toLowerCase() : k))
          .filter((k) => k.length > 0),
      ),
    ];
    this.keywords = deduped;
    this.maxKeywordLength = deduped.reduce(
      (acc, k) => Math.max(acc, k.length),
      0,
    );

    this.nodes = [{next: new Map(), fail: 0, dictLink: 0, outputs: []}];

    // 1. Build trie
    for (let kwIdx = 0; kwIdx < deduped.length; kwIdx += 1) {
      const kw = deduped[kwIdx]!;
      let cur = 0;
      for (let i = 0; i < kw.length; i += 1) {
        const ch = kw.charCodeAt(i);
        let nxt = this.nodes[cur]!.next.get(ch);
        if (nxt === undefined) {
          nxt = this.nodes.length;
          this.nodes.push({next: new Map(), fail: 0, dictLink: 0, outputs: []});
          this.nodes[cur]!.next.set(ch, nxt);
        }
        cur = nxt;
      }
      this.nodes[cur]!.outputs.push(kwIdx);
    }

    // 2. BFS failure links & dictionary suffix links
    const queue: number[] = [];
    for (const child of this.nodes[0]!.next.values()) {
      this.nodes[child]!.fail = 0;
      this.nodes[child]!.dictLink = 0;
      queue.push(child);
    }

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++]!;
      const uNode = this.nodes[u]!;
      for (const [ch, v] of uNode.next.entries()) {
        let f = uNode.fail;
        while (f !== 0 && !this.nodes[f]!.next.has(ch)) {
          f = this.nodes[f]!.fail;
        }
        const failTarget = this.nodes[f]!.next.get(ch) ?? 0;
        const vNode = this.nodes[v]!;
        vNode.fail = failTarget;
        vNode.dictLink =
          this.nodes[failTarget]!.outputs.length > 0
            ? failTarget
            : this.nodes[failTarget]!.dictLink;
        queue.push(v);
      }
    }
  }

  containsAny(text: string): boolean {
    if (this.keywords.length === 0 || text.length === 0) {
      return false;
    }
    const hay = this.caseInsensitive ? text.toLowerCase() : text;
    let state = 0;
    for (let i = 0; i < hay.length; i += 1) {
      const ch = hay.charCodeAt(i);
      while (state !== 0 && !this.nodes[state]!.next.has(ch)) {
        state = this.nodes[state]!.fail;
      }
      state = this.nodes[state]!.next.get(ch) ?? 0;
      if (
        this.nodes[state]!.outputs.length > 0 ||
        this.nodes[state]!.dictLink !== 0
      ) {
        return true;
      }
    }
    return false;
  }

  findAll(text: string): KeywordMatch[] {
    if (this.keywords.length === 0 || text.length === 0) {
      return [];
    }
    const hay = this.caseInsensitive ? text.toLowerCase() : text;
    const matches: KeywordMatch[] = [];
    let state = 0;
    for (let i = 0; i < hay.length; i += 1) {
      const ch = hay.charCodeAt(i);
      while (state !== 0 && !this.nodes[state]!.next.has(ch)) {
        state = this.nodes[state]!.fail;
      }
      state = this.nodes[state]!.next.get(ch) ?? 0;

      let outState = state;
      while (outState !== 0) {
        const node = this.nodes[outState]!;
        for (const kwIdx of node.outputs) {
          const kw = this.keywords[kwIdx]!;
          const end = i + 1;
          const start = end - kw.length;
          matches.push({
            keyword: text.slice(start, end),
            start,
            end,
          });
        }
        outState = node.dictLink;
      }
    }
    matches.sort((a, b) => a.start - b.start || b.end - a.end);
    return matches;
  }

  replaceAll(text: string, mask = '***'): {text: string; count: number} {
    const matches = this.findAll(text);
    if (matches.length === 0) {
      return {text, count: 0};
    }
    // Merge/select non-overlapping leftmost-longest spans
    const spans: Array<{start: number; end: number}> = [];
    let cursor = 0;
    for (const m of matches) {
      if (m.start >= cursor) {
        spans.push({start: m.start, end: m.end});
        cursor = m.end;
      }
    }
    let out = '';
    let prev = 0;
    for (const sp of spans) {
      out += text.slice(prev, sp.start) + mask;
      prev = sp.end;
    }
    out += text.slice(prev);
    return {text: out, count: spans.length};
  }
}

const AC_CACHE = new Map<string, AhoCorasickMatcher>();
const MAX_AC_CACHE_ENTRIES = 128;

export function getCachedAhoCorasickMatcher(
  keywords: readonly string[],
  caseInsensitive = true,
): AhoCorasickMatcher {
  const sig = crypto
    .createHash('sha256')
    .update(
      `${caseInsensitive ? 'i' : 's'}:${JSON.stringify(keywords)}`,
      'utf8',
    )
    .digest('hex');
  const existing = AC_CACHE.get(sig);
  if (existing) {
    AC_CACHE.delete(sig);
    AC_CACHE.set(sig, existing);
    return existing;
  }
  const built = new AhoCorasickMatcher(keywords, caseInsensitive);
  if (AC_CACHE.size >= MAX_AC_CACHE_ENTRIES) {
    const oldest = AC_CACHE.keys().next().value;
    if (oldest !== undefined) {
      AC_CACHE.delete(oldest);
    }
  }
  AC_CACHE.set(sig, built);
  return built;
}
