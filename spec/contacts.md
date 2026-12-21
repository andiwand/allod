# Contacts

Address books are folders of vCard files, as CardDAV servers keep them: phones sync them over
CardDAV, and any program that reads `.vcf` reads them.

## On disk

```
contacts/                      users/<name>/contacts, or a library an admin makes
  Contacts/                    an address book
    addressbook.toml           name = "Contacts"
    0b6f…-….vcf                a contact: one vCard per file
```

- What the web doesn't show (photos, custom fields, groups, social profiles) stays when it
  changes a contact; REV is set. Writes are checked against the etag they were read at.
- The server keeps each contact as read in `<config>/cache/contacts-<id>.json`, with its file's
  etag (size and time): the list reads only files that changed since.

## CardDAV

- `/.well-known/carddav` leads to `/dav/`; the principal's `addressbook-home-set` is
  `/dav/contacts/`; each address book is `/dav/contacts/<library>~<book>/`, with `getctag`.
- Items: GET, PUT (`If-Match`, `If-None-Match: *`), DELETE; REPORT `addressbook-multiget` and
  `addressbook-query`; PROPFIND with depth 1 for etags.
- Sync tokens (`sync-collection`), as for calendars (see "CalDAV" in
  [`calendar.md`](calendar.md)): each address book keeps a change log, `.allod-sync.jsonl`.
- A contact's picture is shown only when the card carries it (vCard 4 `data:` URI, vCard 3
  base64); a picture at a web address isn't loaded, as it would tell its host when the card is
  looked at.

## Web

- Everyone by name, grouped by letter, found as you type (name, company, email, phone); a card
  with phones, emails, addresses, birthday, note; making, changing and deleting contacts.
- Contacts are found by the search across apps.

## Import

- `.vcf` files (Google Takeout's Contacts, or the Takeout `.zip`; of its files only "All
  Contacts" when it is there), a file per contact; importing again updates.
