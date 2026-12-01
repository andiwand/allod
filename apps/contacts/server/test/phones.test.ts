// Names for the numbers chats know people by, however the contact wrote the number.

import { expect, it } from "vitest";
import { type Contact, PhoneBook } from "../src/index.ts";

const card = (fullName: string, ...phones: string[]): Contact => ({
  book: "b",
  name: `${fullName}.vcf`,
  uid: fullName,
  fullName,
  emails: [],
  phones: phones.map((value) => ({ value })),
  addresses: [],
  etag: "",
});

const book = new PhoneBook([
  card("Anna Berg", "+43 664 123 45 67"),
  card("Ben Kurz", "0676 / 765 43 21"),
  card("Cleo", "0049 151 2345678"),
  card("Dan", "33612345678"),
  card("Twin A", "+43 699 1111111"),
  card("Twin B", "0699 1111111"),
  card("", "+43 660 0000000"),
  card("Short", "112"),
]);

it("matches numbers written with their country code, any way", () => {
  expect(book.name("+436641234567")).toBe("Anna Berg");
  expect(book.name("+491512345678")).toBe("Cleo");
  expect(book.name("+33612345678")).toBe("Dan");
});

it("matches a number written as dialled at home by its end", () => {
  expect(book.name("+436767654321")).toBe("Ben Kurz");
  // Not when what is left over can't be a country code.
  expect(book.name("+4312346767654321")).toBeUndefined();
});

it("leaves alone what isn't known, or is known by two names", () => {
  expect(book.name("+436990000000")).toBeUndefined();
  expect(book.name("+436991111111")).toBeUndefined();
  expect(book.name("+436600000000")).toBeUndefined();
});

it("finds the numbers in texts", () => {
  expect(
    book.names(["+436641234567 added you", "+436767654321", "call +491512345678 or +4399"]),
  ).toEqual({
    "+436641234567": "Anna Berg",
    "+436767654321": "Ben Kurz",
    "+491512345678": "Cleo",
  });
});
