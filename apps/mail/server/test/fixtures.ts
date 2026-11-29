// Mail made up for tests: plain, HTML with a remote image and an inline one, with attachments.

export interface Mail {
  from?: string;
  to?: string;
  subject?: string;
  date?: string;
  id?: string;
  inReplyTo?: string;
  references?: string[];
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: { name: string; type: string; content: Buffer; cid?: string }[];
}

/** A message as RFC 822 bytes, with LF line ends (as Maildirs and mbox files keep them). */
export function mail(m: Mail): Buffer {
  const head: string[] = [];
  for (const [k, v] of Object.entries(m.headers ?? {})) head.push(`${k}: ${v}`);
  head.push(`From: ${m.from ?? "Anna Berg <anna@example.org>"}`);
  head.push(`To: ${m.to ?? "Jonas <jonas@example.org>"}`);
  head.push(`Subject: ${m.subject ?? "Hello"}`);
  head.push(`Date: ${m.date ?? "Mon, 01 Jul 2024 10:00:00 +0200"}`);
  if (m.id !== "")
    head.push(`Message-ID: <${m.id ?? `${Math.random().toString(36).slice(2)}@example.org`}>`);
  if (m.inReplyTo) head.push(`In-Reply-To: <${m.inReplyTo}>`);
  if (m.references?.length) head.push(`References: ${m.references.map((r) => `<${r}>`).join(" ")}`);
  head.push("MIME-Version: 1.0");
  const text = m.text ?? "Hi Jonas,\n\nsee you on Friday.\n\nAnna";
  if (!m.html && !m.attachments?.length) {
    head.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit");
    return Buffer.from(`${head.join("\n")}\n\n${text}\n`);
  }
  const b = "BOUNDARY-allod-test";
  head.push(`Content-Type: multipart/mixed; boundary="${b}"`);
  const parts: string[] = [];
  if (m.html) {
    const alt = "ALT-allod-test";
    parts.push(
      `Content-Type: multipart/alternative; boundary="${alt}"\n\n--${alt}\nContent-Type: text/plain; charset=utf-8\n\n${text}\n--${alt}\nContent-Type: text/html; charset=utf-8\n\n${m.html}\n--${alt}--`,
    );
  } else parts.push(`Content-Type: text/plain; charset=utf-8\n\n${text}`);
  for (const a of m.attachments ?? []) {
    const b64 = a.content.toString("base64").replace(/.{1,76}/g, "$&\n");
    parts.push(
      `Content-Type: ${a.type}; name="${a.name}"\nContent-Disposition: ${a.cid ? "inline" : "attachment"}; filename="${a.name}"\nContent-Transfer-Encoding: base64${a.cid ? `\nContent-ID: <${a.cid}>` : ""}\n\n${b64}`,
    );
  }
  return Buffer.from(
    `${head.join("\n")}\n\n${parts.map((p) => `--${b}\n${p}`).join("\n")}\n--${b}--\n`,
  );
}

/** A 1×1 PNG. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** An mbox file's text from messages: "From " lines, ">From " escaped (mboxrd). */
export function mbox(messages: { bytes: Buffer; from?: string }[]): Buffer {
  return Buffer.concat(
    messages.map((m) => {
      const body = m.bytes.toString("latin1").replace(/^(>*From )/gm, ">$1");
      return Buffer.from(
        `From ${m.from ?? "1595826345284893329@xxx Mon Jul 27 06:02:55 +0000 2020"}\n${body}${body.endsWith("\n") ? "" : "\n"}\n`,
        "latin1",
      );
    }),
  );
}
