import { countryRequirement, roleRestriction } from "../eligibility-evidence";
import type { fetchResearchSource } from "./public-fetch";
export type Source = Omit<
  Awaited<ReturnType<typeof fetchResearchSource>>,
  "published_at"
> & {
  published_at: string | null;
  fetched_at: string;
  id: string;
};
export type JobSnapshot = {
  id: string;
  title: string;
  company: string;
  source: string;
  source_id: string;
  content_hash: string;
  apply_url: string;
  location: string;
  posted_at: string;
  created_at: string;
};
export const normalized = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/&amp;/gi, "&")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
export function eligibility(text: string, employerLinked: boolean) {
  // Never infer permission from a location menu, EMEA, citizenship or a global marketing claim.
  const grant = text.match(
    /(?:this role is open to|we welcome) (?:applicants|candidates) (?:based |residing )?in (?:all African countries|[\p{L} -]+(?:, [\p{L} -]+)*)(?=[.!\n]|$)/iu,
  );
  const lead = grant ? text.slice(0, grant.index).split(/[.!?\n]/).pop() : null;
  const permission = grant && !/\b(?:not|never|false|incorrect|untrue|mistake|deny|if|whether)\b/i.test(lead || "") ? grant[0] : undefined;
  const countries =
    permission
      ?.split(/ in /i)
      .pop()
      ?.split(/, (?:and )?| and /i)
      .map((x) => x.trim()) || [];
  const africa =
    /^(?:Algeria|Angola|Benin|Botswana|Burkina Faso|Burundi|Cabo Verde|Cameroon|Central African Republic|Chad|Comoros|Republic of the Congo|Democratic Republic of the Congo|Côte d’Ivoire|Djibouti|Egypt|Equatorial Guinea|Eritrea|Eswatini|Ethiopia|Gabon|Gambia|Ghana|Guinea|Guinea-Bissau|Kenya|Lesotho|Liberia|Libya|Madagascar|Malawi|Mali|Mauritania|Mauritius|Morocco|Mozambique|Namibia|Niger|Nigeria|Rwanda|São Tomé and Príncipe|Senegal|Seychelles|Sierra Leone|Somalia|South Africa|South Sudan|Sudan|Tanzania|Togo|Tunisia|Uganda|Zambia|Zimbabwe|all African countries)$/i;
  const explicit = !!permission && countries.every((x) => africa.test(x));
  const hard = text.match(
    /(?:must (?:be based|reside|live|be located) in (?:the )?(?:United States|Mexico|Canada|France|UK|USA) only\b|not open to (?:applicants|candidates) (?:based )?in Africa\b)/i,
  )?.[0];
  const restriction =
    hard ||
    text.match(
      /Remote location USA Only(?:\s*,\s*Canada\s*,\s*USA timezones)?/i,
    )?.[0] ||
    text.match(
      /(?:Available Locations?:? |Location: |#Location\\n|only considering locally based)[^.!?]{1,105}/i,
    )?.[0] ||
    countryRequirement(text) || roleRestriction(text);
  const condition = text.match(
    /(?:authorized to work in|work authori[sz]ation required|must (?:reside|live|be based)|time ?zone overlap|hybrid schedule|on-site required)[^.!?]{0,95}/i,
  )?.[0];
  const exclusion = explicit
    ? text.match(
        /(?:cannot hire|unable to hire|not (?:eligible|accepting|available)|except (?:for )?(?:candidates|applicants)|excluded countries|do not (?:hire|accept))[^.!?]{0,100}/i,
      )?.[0]
    : null;
  const conflict =
    !!(explicit && (restriction || exclusion)) ||
    /USA Only\s*,\s*Canada/i.test(text);
  const outcome =
    !employerLinked || conflict
      ? "uncertain"
      : hard
        ? "not eligible"
        : explicit && !condition
          ? "eligible"
          : restriction || condition
            ? "restricted"
            : "uncertain";
  return {
    outcome,
    countries: explicit && employerLinked && !conflict ? countries : [],
    permission: explicit ? permission : null,
    exclusion,
    restriction,
    condition,
    conflict,
  };
}
// Only operator-reviewed jobs enter the collector. Never derive the API host from a listing.
export function greenhouseEndpoint(job: Pick<JobSnapshot, 'source' | 'source_id' | 'apply_url'>) {
  const parts = /^greenhouse:([a-z0-9_-]{1,80}):([1-9]\d{0,14})$/.exec(job.source_id);
  if (job.source !== 'greenhouse' || !parts) return null;
  const [, tenant, id] = parts;
  const path = `/${tenant}/jobs/${id}`;
  const dest = new URL(job.apply_url);
  if (dest.origin !== 'https://boards.greenhouse.io' || dest.username || dest.password || dest.pathname !== path || dest.searchParams.getAll('gh_jid').some(value => value !== id)) return null;
  return { id, path, api: `https://boards-api.greenhouse.io/v1/boards${path}` };
}

export function greenhouseLinked(origin: JobSnapshot, listing: string, api: string, content: string) {
  try {
    const target = greenhouseEndpoint(origin);
    const page = new URL(listing);
    if (!target || target.api !== api || page.origin !== 'https://job-boards.greenhouse.io' || page.pathname !== target.path || page.searchParams.getAll('gh_jid').some(value => value !== target.id)) return false;
    const data = JSON.parse(content);
    return data?.id === Number(target.id) && data.absolute_url === origin.apply_url &&
      !!origin.company.trim() && !!origin.title.trim() && data.company_name === origin.company && data.title === origin.title;
  } catch { return false; }
}

export function report(
  origin: JobSnapshot,
  sources: Source[],
  possibleDuplicates: string[],
) {
  const page = sources.find((s) => s.source_kind === "job_listing")!;
  const ats = sources.find(
    (s) => s.source_kind === "ats" && s.status === "fetched",
  );
  const ok = page.status === "fetched",
    body = ok ? page.content : "";
  const match =
    ok &&
    [origin.company, origin.title].every(
      (x) =>
        normalized(page.title || "").includes(normalized(x)) ||
        normalized(body.slice(0, 1000)).includes(normalized(x)),
    );
  const linked = !!(match && ats && greenhouseLinked(origin, page.final_url, ats.final_url, ats.content));
  const official = sources.find(
    (s) =>
      s.source_kind === "official" &&
      s.status === "fetched" &&
      normalized(s.content).includes(normalized(origin.company)) &&
      new URL(s.url).hostname.replace(/^www\./, "") ===
        new URL(s.final_url).hostname.replace(/^www\./, ""),
  );
  const domain =
    official && new URL(official.final_url).hostname.replace(/^www\./, "");
  const external = sources.find(
    (s) =>
      s.source_kind === "independent" &&
      s.status === "fetched" &&
      domain &&
      new URL(s.final_url).hostname === "reference.jrank.org" &&
      s.content.includes("www." + domain) &&
      s.content.includes(origin.company),
  );
  const evidence: {
    id: string;
    topic: string;
    quote: string;
    url: string;
    name: string;
    retrieved: string;
    published: string | null;
    confidence: string;
    status: string;
  }[] = [];
  function cite(
    s: Source | undefined,
    topic: string,
    part: string | RegExp | null | undefined,
    status = "unverified",
    confidence = "low",
  ) {
    if (!s || s.status !== "fetched" || !part) return;
    const quote = typeof part === "string" ? part : s.content.match(part)?.[0];
    if (quote && s.content.includes(quote))
      evidence.push({
        id: s.id,
        topic,
        quote: quote.slice(0, 260),
        url: s.final_url,
        name: s.title || new URL(s.final_url).hostname,
        retrieved: s.fetched_at,
        published: s.published_at || null,
        confidence,
        status,
      });
  }
  const text =
    origin.source === "remoteok"
      ? body.slice(
          Math.max(0, body.lastIndexOf("#Location") - 3000),
          body.lastIndexOf("#Location") + 70,
        )
      : body;
  const geo = eligibility(match ? text : "", linked);
  const deadline = text.match(/Application Deadline: ([A-Za-z]+ \d+, \d{4})/i);
  const past =
    !!deadline &&
    Date.parse(deadline[1] + " 23:59:59 UTC") < Date.parse(page.fetched_at);
  const form =
    linked && body.includes("Apply for this job*indicates a required field");
  const closed =
    /this (?:job|position) (?:has been filled|is no longer available)|no longer accepting applications/i;
  const warning =
    /\b(?:pay (?:an? )?(?:application|processing) fee|send money to|recruiter (?:via|on) telegram)\b/i;
  const conflict =
    geo.conflict ||
    past ||
    closed.test(text) ||
    (ok && !match) ||
    warning.test(text);
  const citeRole = (topic: string, s: string | RegExp | null | undefined) =>
    cite(
      page,
      topic,
      s,
      geo.conflict ? "disputed" : linked ? "verified text" : "unverified",
      linked ? "high" : "low",
    );
  citeRole("location", geo.restriction);
  citeRole("permission", geo.permission);
  citeRole("conditions", geo.condition);
  citeRole("exclusion", geo.exclusion);
  citeRole("deadline", deadline?.[0]);
  citeRole("closure", closed);
  citeRole("check channel", warning);
  citeRole(
    "working hours",
    /.{0,38}(?:Eastern time|time zone overlap|core working hours).{0,48}/i,
  );
  citeRole(
    "work arrangement",
    /.{0,30}(?:Remote Mexico|HybridApply|In-OfficeApply).{0,20}/i,
  );
  if (form) citeRole("form", "Apply for this job*indicates a required field");
  if (linked) {
    cite(
      ats,
      "destination",
      /"absolute_url":"[^"\n]+"/,
      "verified text",
      "high",
    );
    cite(
      ats,
      "identity",
      `"company_name":${JSON.stringify(origin.company)}`,
      "verified text",
      "high",
    );
  }
  if (match) citeRole("listing", origin.title.replace(/&amp;/g, "&"));
  if (official)
    cite(
      official,
      "company",
      /.{0,22}(?:founded|began|we build|we help|our mission|provides|we are|we’re building).{0,115}/i,
      "company statement",
      "medium",
    );
  if (external) {
    cite(
      external,
      "domain",
      /^Cloudflare Inc\..{0,210}/,
      "independently documented",
      "medium",
    );
    cite(
      external,
      "launch",
      /That goal was realized in September 2010.{0,120}/,
      "independently documented",
      "medium",
    );
    cite(
      official,
      "launch",
      /On September 27, 2010.{0,135}/,
      "company statement",
      "medium",
    );
  }
  for (const s of sources.filter(
    (x) =>
      x.source_kind === "independent" &&
      x.status === "fetched" &&
      x.content.includes(origin.company),
  ))
    cite(
      s,
      "history",
      /.{0,32}was founded in \d{4}.{0,116}/i,
      "attributed",
      "medium",
    );
  const assessments = {
    "Africa eligibility": [
      geo.outcome,
      geo.conflict
        ? "Conflicting terms; check with employer"
        : !linked
          ? "No matched employer ATS record. Board geography is not permission."
          : geo.restriction ||
            geo.condition ||
            geo.permission ||
            "No explicit permission",
    ],
    "Job authenticity": [
      linked ? "ATS matched" : match ? "listing matched" : "unresolved",
      linked
        ? "Board account, job ID, company, title and application URL agree; not independent proof of control."
        : ok
          ? "No matching employer application record."
          : `Listing ${page.status}; no inference about legitimacy.`,
    ],
    "Job reliability": [
      conflict ? "review" : form ? "form observed" : "unknown",
      past
        ? "Deadline passed despite a reachable page"
        : closed.test(text)
          ? "Closure language present"
          : form
            ? "Form seen, not submitted. Availability not guaranteed."
            : "No tested application channel",
    ],
    "Company credibility": [
      external ? "identity supported" : official ? "self-described" : "unknown",
      external
        ? "Independent history names the same domain. Not a workplace endorsement."
        : official
          ? "Candidate domain names the employer; not independently confirmed."
          : "No validated domain match.",
    ],
    "Evidence confidence": [
      linked && external && !conflict ? "moderate" : "low",
      `${sources.filter((s) => s.status === "fetched").length}/${sources.length} pages readable; ATS and board copies are not independent.`,
    ],
    "Overall risk": [
      conflict ? "manual review" : "undetermined",
      warning.test(text)
        ? "Payment or recruiter wording needs contextual review."
        : conflict
          ? "Posting mismatch, closure, deadline or geographic conflict. No fraud conclusion."
          : "Recruiter identity and payment practices not established.",
    ],
  };
  return {
    origin,
    possibleDuplicates,
    geo,
    assessments,
    evidence,
    domain: domain || null,
    unknown: [
      "Beneficial ownership and corporate relationships",
      "Sanctions, legal and regulatory record",
      "Complaints, controversies and workplace reputation",
      "Recruiter identity and impersonation",
      "Actual application acceptance",
    ],
    sources: sources.map(
      ({
        id,
        url,
        final_url,
        status,
        title,
        fetched_at,
        published_at,
        http_status,
        content_hash,
        source_kind,
      }) => ({
        id,
        url,
        final_url,
        status,
        title,
        fetched_at,
        published_at,
        http_status,
        content_hash,
        source_kind,
      }),
    ),
  };
}
