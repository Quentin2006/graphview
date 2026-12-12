// Regression: an Architect approval in the activity list was labelled "Held command: ".
import { describe, expect, it } from "vitest";
import { heldPrefix } from "./App.tsx";

describe("heldPrefix", () => {
  it("labels an Architect approval as an approval, not a command", () => {
    expect(heldPrefix("architect control")).toBe("Architect approval: ");
    expect(heldPrefix("graph PR merge")).toBe("Held merge: ");
    expect(heldPrefix("risky command")).toBe("Held command: ");
  });
});
