// Mail providers' IMAP servers, so people only give their address and an app password. Host and
// port only: nothing is looked up anywhere.

export interface Preset {
  id: string;
  name: string;
  host: string;
  port: number;
  /** Addresses that belong to it. */
  domains: RegExp;
  /** What to do there for a password that works here. */
  help: string;
}

export const PRESETS: Preset[] = [
  {
    id: "gmail",
    name: "Gmail",
    host: "imap.gmail.com",
    port: 993,
    domains: /@(gmail|googlemail)\.com$/i,
    help: "Create an app password at myaccount.google.com/apppasswords (2-Step Verification must be on). Allod copies All Mail once and keeps your labels.",
  },
  {
    id: "icloud",
    name: "iCloud",
    host: "imap.mail.me.com",
    port: 993,
    domains: /@(icloud|me|mac)\.com$/i,
    help: "Create an app-specific password at account.apple.com → Sign-In and Security.",
  },
  {
    id: "outlook",
    name: "Outlook, Hotmail",
    host: "outlook.office365.com",
    port: 993,
    domains: /@(outlook|hotmail|live|msn)\.[a-z.]+$/i,
    help: "Microsoft lets many accounts sign in to IMAP only with its own sign-in (OAuth), which Allod can't do yet. If the password is refused, export your mail instead.",
  },
  {
    id: "gmx",
    name: "GMX",
    host: "imap.gmx.net",
    port: 993,
    domains: /@gmx\.[a-z.]+$/i,
    help: "Turn on IMAP in GMX's settings (E-Mail → POP3/IMAP). With two-factor sign-in, use an app password.",
  },
  {
    id: "webde",
    name: "web.de",
    host: "imap.web.de",
    port: 993,
    domains: /@web\.de$/i,
    help: "Turn on IMAP in web.de's settings (E-Mail → POP3/IMAP). With two-factor sign-in, use an app password.",
  },
  {
    id: "posteo",
    name: "Posteo",
    host: "posteo.de",
    port: 993,
    domains: /@posteo\.[a-z.]+$/i,
    help: "Your Posteo password works; with two-factor sign-in, use an app password.",
  },
  {
    id: "mailbox",
    name: "mailbox.org",
    host: "imap.mailbox.org",
    port: 993,
    domains: /@mailbox\.org$/i,
    help: "Your mailbox.org password works; with two-factor sign-in, use an app password.",
  },
  {
    id: "fastmail",
    name: "Fastmail",
    host: "imap.fastmail.com",
    port: 993,
    domains: /@(fastmail\.[a-z.]+|fastmail\.fm)$/i,
    help: "Create an app password in Fastmail's settings (Privacy & Security → Integrations), with access to IMAP.",
  },
];

export function presetFor(address: string): Preset | undefined {
  return PRESETS.find((p) => p.domains.test(address.trim()));
}
