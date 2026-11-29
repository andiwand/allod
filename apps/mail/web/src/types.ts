// What the Mail API answers (see server/src/mail.ts and apps/mail/server).

export interface Person {
  name: string;
  address: string;
}

export interface MessageSummary {
  uid: string;
  account: string;
  folder: string;
  from: Person | null;
  to: Person[];
  subject: string;
  date: string | null;
  size: number;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  attachments: number;
  snippet: string;
  labels: string[];
  thread: string;
  threadSize?: number;
  /** Kept encrypted on the server. */
  encrypted?: true;
  /** Encrypted and not opened (the server holds no key for this session): only when it came. */
  locked?: true;
}

export interface AttachmentInfo {
  part: number;
  name: string;
  type: string;
  size: number;
  inline: boolean;
}

export interface MessageDetail extends MessageSummary {
  messageId: string | null;
  cc: Person[];
  replyTo: Person[];
  text: string;
  hasHtml: boolean;
  remoteContent: boolean;
  attachmentList: AttachmentInfo[];
  path: string;
}

export interface FolderInfo {
  account: string;
  path: string;
  name: string;
  depth: number;
  holder?: boolean;
  total: number;
  unread: number;
}

export interface LabelInfo {
  account: string;
  label: string;
  total: number;
  unread: number;
}

export interface JobView {
  id: number;
  status: "queued" | "running" | "done" | "failed";
  progress: { phase?: string; done?: number; total?: number; message?: string } | null;
  summary: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface Account {
  name: string;
  address: string | null;
  source: "imap" | "import" | "folder";
  imap: {
    host: string;
    port: number;
    tls: boolean;
    user: string;
    every: number;
    gmail?: boolean;
  } | null;
  hasPassword: boolean;
  imports: { kind: string; file: string; at: string; added: number }[];
  lastSync: string | null;
  lastError: string | null;
  job: JobView | null;
}

/** "3 minutes ago", "yesterday": for sync times. */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.round((now - Date.parse(iso)) / 1000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (s < 45) return "just now";
  if (s < 3600) return rtf.format(-Math.round(s / 60), "minute");
  if (s < 86_400) return rtf.format(-Math.round(s / 3600), "hour");
  return rtf.format(-Math.round(s / 86_400), "day");
}

/** How lists show a date: the time today, the day this week, the date before. */
export function shortDate(iso: string | null, now = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86_400_000);
  if (days === 0) return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (days > 0 && days < 7) return d.toLocaleDateString(undefined, { weekday: "short" });
  if (d.getFullYear() === now.getFullYear())
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function longDate(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const who = (p: Person | null | undefined) => (p ? p.name || p.address : "(nobody)");

/** "INBOX" as people say it. */
export const folderName = (name: string) => (name === "INBOX" ? "Inbox" : name);
