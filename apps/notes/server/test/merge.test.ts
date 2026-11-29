import { describe, expect, it } from "vitest";
import { merge3 } from "../src/merge.ts";

describe("merging two people's changes to a note", () => {
  const base = "Shopping\n- [ ] milk\n- [ ] bread\n- [ ] eggs";
  it("keeps changes to different lines from both", () => {
    const theirs = base.replace("- [ ] milk", "- [x] milk");
    const mine = `${base.replace("eggs", "eggs (6)")}\n- [ ] apples`;
    expect(merge3(base, theirs, mine)).toEqual({
      text: "Shopping\n- [x] milk\n- [ ] bread\n- [ ] eggs (6)\n- [ ] apples",
      clean: true,
    });
  });
  it("takes one side when the other changed nothing, or both made the same change", () => {
    expect(merge3(base, base, "x")).toEqual({ text: "x", clean: true });
    expect(merge3(base, "y", base)).toEqual({ text: "y", clean: true });
    const same = base.replace("bread", "rye bread");
    expect(merge3(base, same, same)).toEqual({ text: same, clean: true });
  });
  it("keeps both versions of lines both changed, theirs first", () => {
    const theirs = base.replace("bread", "rye bread");
    const mine = base.replace("bread", "white bread");
    expect(merge3(base, theirs, mine)).toEqual({
      text: "Shopping\n- [ ] milk\n- [ ] rye bread\n- [ ] white bread\n- [ ] eggs",
      clean: false,
    });
  });
  it("keeps both lines added at the same place", () => {
    const theirs = `${base}\n- [ ] butter`;
    const mine = `${base}\n- [ ] cheese`;
    const r = merge3(base, theirs, mine);
    expect(r.text).toBe(`${base}\n- [ ] butter\n- [ ] cheese`);
  });
  it("lets one delete a line while the other changes another", () => {
    const theirs = base.replace("- [ ] bread\n", "");
    const mine = base.replace("Shopping", "Shopping for Sunday");
    expect(merge3(base, theirs, mine).text).toBe("Shopping for Sunday\n- [ ] milk\n- [ ] eggs");
  });
});
