// Search with a few operators, as people know them from Gmail: from:, to:, subject:,
// has:attachment, is:unread, is:flagged, in:, label:, before:, after:. Everything else is words,
// found anywhere (subject, people, text), each as the start of a word.

export interface SearchQuery {
  /** An FTS5 query; empty when only filters were given. */
  match: string;
  /** SQL conditions on the messages table, with their parameters. */
  where: string[];
  params: (string | number)[];
}

/** Splits into terms; "quoted phrases" stay together, also after an operator. */
export function tokens(q: string): { key?: string; value: string }[] {
  const out: { key?: string; value: string }[] = [];
  const re = /(?:([a-z]+):)?(?:"([^"]*)"?|(\S+))/gi;
  for (const m of q.matchAll(re)) {
    const key = m[1]?.toLowerCase();
    const value = (m[2] ?? m[3] ?? "").trim();
    if (!value && !key) continue;
    if (key) out.push({ key, value });
    else out.push({ value });
  }
  return out;
}

/** A phrase for FTS5: its words, in quotes, the last one as a prefix. */
function phrase(value: string): string | undefined {
  const words = value
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => w.replace(/"/g, '""'));
  if (words.length === 0) return undefined;
  return `"${words.join(" ")}"*`;
}

/** The first moment of a day, month or year ("2019", "2019-05", "2019/05/01"), in UTC. */
export function dayStart(value: string): number | undefined {
  const m = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?$/.exec(value.trim());
  if (!m) return undefined;
  return Date.UTC(Number(m[1]), m[2] ? Number(m[2]) - 1 : 0, m[3] ? Number(m[3]) : 1);
}

/** The first moment after a day, month or year. */
function dayEnd(value: string): number | undefined {
  const m = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?$/.exec(value.trim());
  if (!m) return undefined;
  const y = Number(m[1]);
  if (!m[2]) return Date.UTC(y + 1, 0, 1);
  if (!m[3]) return Date.UTC(y, Number(m[2]), 1);
  return Date.UTC(y, Number(m[2]) - 1, Number(m[3]) + 1);
}

export function parseSearch(q: string): SearchQuery {
  const match: string[] = [];
  const where: string[] = [];
  const params: (string | number)[] = [];
  const column = (name: string, value: string) => {
    const p = phrase(value);
    if (p) match.push(`${name} : ${p}`);
  };
  for (const { key, value } of tokens(q)) {
    switch (key) {
      case "from":
        column("sender", value);
        break;
      case "to":
      case "cc":
        column("recipients", value);
        break;
      case "subject":
        column("subject", value);
        break;
      case "has":
        if (/^attachments?$/i.test(value)) where.push("attachments > 0");
        break;
      case "is":
        if (/^unread$/i.test(value)) where.push("instr(flags, 'S') = 0");
        else if (/^read$/i.test(value)) where.push("instr(flags, 'S') > 0");
        else if (/^(flagged|starred)$/i.test(value)) where.push("instr(flags, 'F') > 0");
        break;
      case "in":
      case "folder":
        where.push("(folder = ? COLLATE NOCASE OR folder LIKE ? ESCAPE '\\')");
        params.push(value, `%/${value.replace(/[%_\\]/g, (c) => `\\${c}`)}`);
        break;
      case "label":
        where.push(
          "EXISTS (SELECT 1 FROM json_each(messages.labels) WHERE value = ? COLLATE NOCASE)",
        );
        params.push(value);
        break;
      case "before": {
        const at = dayStart(value);
        if (at !== undefined) {
          where.push("date_ms < ?");
          params.push(at);
        }
        break;
      }
      case "after": {
        // Gmail's after: takes the day itself in; so does this.
        const at = dayStart(value);
        if (at !== undefined) {
          where.push("date_ms >= ?");
          params.push(at);
        }
        break;
      }
      case "on": {
        const start = dayStart(value);
        const end = dayEnd(value);
        if (start !== undefined && end !== undefined) {
          where.push("date_ms >= ? AND date_ms < ?");
          params.push(start, end);
        }
        break;
      }
      default: {
        // An unknown "word:" is a word with a colon in it (a time, a URL).
        const p = phrase(key ? `${key} ${value}` : value);
        if (p) match.push(p);
      }
    }
  }
  return { match: match.join(" AND "), where, params };
}
