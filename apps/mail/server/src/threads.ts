// Threads, simply and robustly: messages that name each other (Message-ID, In-Reply-To,
// References) are one thread, whatever order they came in. Mail without those links whose
// subject is a reply ("Re: Lunch") joins the other mail of that subject, in the same account.

export interface ThreadInput {
  id: number;
  account: string;
  messageId: string | null;
  inReplyTo: string | null;
  /** Space-separated Message-IDs. */
  refs: string | null;
  subject: string;
}

const PREFIX = /^\s*((re|aw|sv|antw|vs|ref|fw|fwd|wg|tr|rv)\s*(\[\d+\])?\s*:\s*)+/i;

export function isReply(subject: string): boolean {
  return PREFIX.test(subject);
}

export function normalSubject(subject: string): string {
  return subject.replace(PREFIX, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** A thread key for each message id: the same for messages of one thread. */
export function threads(rows: ThreadInput[]): Map<number, string> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    for (let p = parent.get(root); p !== undefined && p !== root; p = parent.get(root)) root = p;
    // Path compression keeps later finds short.
    let node = x;
    while (node !== root) {
      const next = parent.get(node) as string;
      parent.set(node, root);
      node = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    // The smaller key wins, so a thread's key doesn't depend on the order of the mail.
    if (ra !== rb) {
      if (ra < rb) parent.set(rb, ra);
      else parent.set(ra, rb);
    }
  };
  const node = new Map<number, string>();
  const unlinked = new Map<string, ThreadInput[]>();
  for (const row of rows) {
    const own = row.messageId ? `m:${row.messageId}` : `u:${row.id}`;
    node.set(row.id, own);
    if (!parent.has(own)) parent.set(own, own);
    const links = [
      ...(row.refs ? row.refs.split(" ") : []),
      ...(row.inReplyTo ? [row.inReplyTo] : []),
    ];
    for (const link of links) if (link) union(own, `m:${link}`);
    if (links.length === 0) {
      const key = `${row.account}\0${normalSubject(row.subject)}`;
      if (normalSubject(row.subject)) {
        const list = unlinked.get(key) ?? [];
        list.push(row);
        unlinked.set(key, list);
      }
    }
  }
  for (const list of unlinked.values()) {
    if (list.length < 2 || !list.some((r) => isReply(r.subject))) continue;
    const first = node.get((list[0] as ThreadInput).id) as string;
    for (const r of list.slice(1)) union(first, node.get(r.id) as string);
  }
  const out = new Map<number, string>();
  for (const [id, n] of node) out.set(id, find(n));
  return out;
}
