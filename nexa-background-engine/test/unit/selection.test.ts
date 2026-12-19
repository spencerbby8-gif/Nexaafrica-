import { it, expect } from "vitest";
import { selection } from "../../src/lib/selection";
it("accepts parsed arrays and JSON without allowing invented references", () => {
  expect(selection([0, 1, 1], 2)).toEqual([0, 1]);
  expect(selection("[1]", 2)).toEqual([1]);
  for (const bad of [null, "claim [0]", [-1], [2], ["0"], [0.2], [0, 0, 0, 0]])
    expect(() => selection(bad, 2)).toThrow();
});
