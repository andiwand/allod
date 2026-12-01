// Names for phone numbers, from the user's contacts: chats from a backup know people only by
// their number. The server sends the names for the numbers in each answer; they are shown in
// place of the number, which stays as it is in the archive.

const known: Record<string, string> = $state({});

/** Takes in the names an answer brought. */
export function learn(names: Record<string, string> | undefined) {
  for (const [number, name] of Object.entries(names ?? {})) {
    if (known[number] !== name) known[number] = name;
  }
}

/** The text with the numbers the contacts know replaced by names: "+43664…" → "Anna Berg". */
export function who(text: string): string;
export function who(text: string | undefined): string | undefined;
export function who(text: string | undefined): string | undefined {
  return text?.replace(/\+\d{6,15}/g, (n) => known[n] ?? n);
}

/** The number behind a name shown in place of it, for a tooltip; undefined if none. */
export function numberOf(text: string | undefined): string | undefined {
  return text && /^\+\d{6,15}$/.test(text) && known[text] ? text : undefined;
}
