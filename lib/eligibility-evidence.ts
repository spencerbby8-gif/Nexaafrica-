/** Role-specific source evidence, not mentions of markets/customers or generic company reach. */
const REGION = String.raw`(?:u\.?s\.?a?\.?|united\s+states|u\.?k\.?|united\s+kingdom|canada|europe(?:an\s+union)?|eu|germany|france|spain|italy|netherlands|ireland|portugal|australia|new\s+zealand|india|singapore|japan|china|brazil|mexico)`
// A national residence requirement does not grant continent-wide eligibility.
const COUNTRY = String.raw`(?:Algeria|Angola|Benin|Botswana|Burkina\s+Faso|Burundi|Cabo\s+Verde|Cameroon|Central\s+African\s+Republic|Chad|Comoros|Republic\s+of\s+the\s+Congo|Democratic\s+Republic\s+of\s+the\s+Congo|Côte\s+d’Ivoire|Djibouti|Egypt|Equatorial\s+Guinea|Eritrea|Eswatini|Ethiopia|Gabon|Gambia|Ghana|Guinea|Guinea-Bissau|Kenya|Lesotho|Liberia|Libya|Madagascar|Malawi|Mali|Mauritania|Mauritius|Morocco|Mozambique|Namibia|Niger|Nigeria|Rwanda|São\s+Tomé\s+and\s+Príncipe|Senegal|Seychelles|Sierra\s+Leone|Somalia|South\s+Africa|South\s+Sudan|Sudan|Tanzania|Togo|Tunisia|Uganda|Zambia|Zimbabwe)`
const NATIONAL_LOCKS = [
  new RegExp(String.raw`\b(?:must|need\s+to|(?:are|is)\s+required\s+to)\s+(?:be\s+)?(?:currently\s+)?(?:based|located|resid(?:e|ing)|live|living)\s+(?:in|within)\s+(?:the\s+)?${COUNTRY}(?=\W|$)`, 'i'),
  new RegExp(String.raw`\b${COUNTRY}(?:[-\s]+based)?\s+(?:(?:residents?|citizens?|candidates?)\s+)?only\b`, 'i'),
 ]
export function countryRequirement(text: string): string | null {
  for (const pattern of NATIONAL_LOCKS) {
    const match = pattern.exec(text)
    if (match) return match[0]
  }
  return null
}
const ROLE_RESTRICTIONS = [
  // A role's stated residence overrides company-wide remote culture. Do not
  // match merely working US hours or serving overseas clients.
  /\blocated\s+in\s+(?:EST|CST|PST|MST)\s+(?:or|and|\/)\s+(?:EST|CST|PST|MST)\b/i,
  new RegExp(String.raw`\b(?:looking for|seeking|hiring)\b[^.!?\n]{0,100}\bbased\s+in\s+(?:the\s+)?${REGION}(?=\W|$)`, 'i'),
  new RegExp(String.raw`\b(?:remote(?:ly)?\s*(?:[-—:]\s*|(?:in|within|from)\s+)|anywhere\s+(?:in|within)\s+)(?:the\s+)?${REGION}(?=\W|$)`, 'i'),
  new RegExp(String.raw`\b(?:must\s+(?:be\s+)?(?:based|located|resid(?:e|ing)|live)|(?:candidates?|applicants?)\s+(?:must|need\s+to)\s+(?:be\s+)?(?:based|located|resid(?:e|ing)|live))\s+in\s+(?:the\s+)?${REGION}(?=\W|$)`, 'i'),
  new RegExp(String.raw`\b(?:authorized\s+to\s+work|work\s+authori[sz]ation\s+(?:required\s+)?)\s+(?:in|for)\s+(?:the\s+)?${REGION}(?=\W|$)`, 'i'),
  new RegExp(String.raw`\b${REGION}\s+(?:only|residents?\s+only|citizens?\s+only)(?=\W|$)`, 'i'),
]

export function roleRestriction(text: string): string | null {
  for (const pattern of ROLE_RESTRICTIONS) {
    const match = pattern.exec(text)
    if (match) return match[0]
  }
  return null
}

// eslint-disable-next-line no-useless-escape -- the escaped `[` inside a character class is intentional
const GLOBAL_HIRING = /\b(?:(?:hire|hiring|recruiting|recruit)\s+(?:remotely\s+|candidates?\s+|talent\s+|people\s+|from\s+|across\s+)*(?:worldwide|globally|anywhere|emea|any\s+time\s*zone)|(?:open\s+to|accepting|welcome)\s+(?:remote\s+)?(?:candidates?|applicants?|applications|talent)\s+(?:from\s+|across\s+|in\s+)*(?:worldwide|globally|anywhere|emea|africa)|(?:you\s+can\s+)?work\s+from\s+anywhere|globally\s+remote\s+(?:role|position|job)|remote\s*[\[(—,:-]?\s*(?:worldwide|global|anywhere|international|emea))\b/i
const AFRICAN_HIRING = /\b(?:hire|hiring|recruiting|recruit|open\s+to|accepting|welcome|candidates?\s+(?:in|from)|applicants?\s+(?:in|from)|(?:must\s+be\s+)?(?:based|located)\s+in|remote\s+(?:in|from)|work\s+from|location\s*:)\b[^.!?\n]{0,65}\b(?:africa|african|nigeria|kenya|ghana|south\s+africa|egypt|morocco|rwanda|uganda|ethiopia|tanzania|senegal|cameroon|zambia|zimbabwe|tunisia|algeria)\b/i

export function globalHiringEvidence(text: string): string | null {
  if (/\b(?:within|in)\s+(?:your|the)\s+country\s+of\s+employment\b/i.test(text)) return null
  if (countryRequirement(text) || roleRestriction(text) || /\banywhere\s+compan(?:y|ies)\b/i.test(text)) return null
  const match = GLOBAL_HIRING.exec(text)
  if (!match) return null
  // An explicit hiring verb ("we hire worldwide", "hiring globally") is evidence
  // about recruiting; the marketing guard below exists for product copy ("serves
  // customers worldwide", "lets users work from anywhere") and must not swallow it.
  if (/(?:hire|hiring|recruit)/i.test(match[0])) return match[0]
  const sentenceStart = Math.max(text.lastIndexOf('.', match.index), text.lastIndexOf('\n', match.index)) + 1
  const context = text.slice(sentenceStart, match.index).toLowerCase()
  if (/\b(?:customers?|clients?|products?|platform|software\s+enables|users?)\b/.test(context)) return null
  return match[0]
}

export function africanHiringEvidence(text: string): string | null {
  if (countryRequirement(text) || roleRestriction(text)) return null
  return AFRICAN_HIRING.exec(text)?.[0] ?? null
}
