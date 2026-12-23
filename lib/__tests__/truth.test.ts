import { it, expect } from "vitest";
import { eligibility, normalized, greenhouseLinked } from "../research/truth";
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
it('parses explicit lists but abstains on a negated invitation', () => {
  const line = 'This role is open to applicants based in Kenya, Ghana, and Nigeria.'
  expect(eligibility(line,true).countries).toEqual(['Kenya','Ghana','Nigeria'])
  expect(eligibility('It is not true that '+line,true).outcome).toBe('uncertain')
  expect(eligibility(line+' We cannot hire in Kenya.',true).outcome).toBe('uncertain')
})
it('binds a reviewed Greenhouse role to one board and top-level identity', () => {
  const job = {source:'greenhouse',source_id:'greenhouse:fixture:712',apply_url:'https://boards.greenhouse.io/fixture/jobs/712',title:'Engineer',company:'Fixture',id:'fixture',location:'',posted_at:'',created_at:'',content_hash:''}
  const ats = {id:712,company_name:job.company,title:job.title,absolute_url:job.apply_url}
  const page='https://job-boards.greenhouse.io/fixture/jobs/712'
  const api='https://boards-api.greenhouse.io/v1/boards/fixture/jobs/712'
  const check = (data:unknown, dest=page, url=api) => greenhouseLinked(job,dest,url,JSON.stringify(data))
  expect(check(ats)).toBe(true)
  expect(check({nested:ats})).toBe(false)
  expect(check({...ats,title:'Former title'})).toBe(false)
  expect(check(ats,page+'?gh_jid=9')).toBe(false)
  expect(check(ats,page,api.replace('fixture','other'))).toBe(false)
  expect(check({...ats,company_name:'Other'})).toBe(false)
})
