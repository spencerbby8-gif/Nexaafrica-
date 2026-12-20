import { it, expect } from "vitest";
import { eligibility, normalized } from "../research/truth";
it("requires explicit, linked, uncontradicted permission", () => {
  const positive =
    "This role is open to applicants based in Nigeria and Kenya.";
  expect(eligibility(positive, true)).toMatchObject({
    outcome: "eligible",
    countries: ["Nigeria", "Kenya"],
  });
  for (const text of [
    "Worldwide",
    "Remote anywhere",
    "Customers in Africa",
    "Africa Kenya Ghana",
    "Remote EMEA",
    "We do not hire from Kenya.",
  ])
    expect(eligibility(text, true).outcome).toBe("uncertain");
  expect(
    eligibility(positive + " We cannot hire in Kenya.", true).outcome,
  ).toBe("uncertain");
  expect(eligibility(positive, false).outcome).toBe("uncertain");
  expect(
    eligibility(positive + " Must reside in Mexico only.", true).outcome,
  ).toBe("uncertain");
  expect(eligibility("Must reside in Mexico only.", true).outcome).toBe(
    "not eligible",
  );
  expect(
    eligibility("Available Locations: Mexico City, Mexico", true).outcome,
  ).toBe("restricted");
  expect(
    eligibility("Remote location USA Only , Canada , USA timezones", false)
      .conflict,
  ).toBe(true);
});
it("groups possible title copies without collapsing source IDs", () =>
  expect(normalized("Head of Marketing &amp; Communications")).toBe(
    normalized("head of Marketing & Communications"),
  ));
