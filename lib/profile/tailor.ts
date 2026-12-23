export const sections = [
  'Contact',
  'Summary',
  'Skills',
  'Experience',
  'Achievements',
  'Education',
  'Certifications',
  'Projects',
  'Additional information',
] as const
export type Section = (typeof sections)[number]
export type CV = Record<Section, string>
const headings: Record<Section, RegExp> = {
  Contact: /^contact( information| details)?$/i,
  Summary:
    /^(professional |career |personal |executive )?(summary|profile|objective|statement|about me)$/i,
  Skills:
    /^(technical |core |key |professional |relevant )?(skills|competencies|technologies|expertise)$/i,
  Experience:
    /^((professional|work|employment|relevant|career) )?(experience|history|employment)$/i,
  Achievements: /^(key )?(achievements|accomplishments|awards)$/i,
  Education: /^(education|academic background|qualifications)$/i,
  Certifications: /^(licenses and )?(certificates|certifications|licences)$/i,
  Projects: /^(selected |personal |key )?projects$/i,
  'Additional information': /^(additional information|other)$/i,
}
export function splitCV(text: string) {
  const cv = Object.fromEntries(sections.map((k) => [k, ''])) as CV
  let current: Section = 'Contact'
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const [heading, ...rest] = line.split(':')
    const found = sections.find((k) => headings[k].test(heading.trim()))
    if (found) current = found
    const content = found ? rest.join(':').trim() : line
    if (content) cv[current] += (cv[current] ? '\n' : '') + content
  }
  return cv
}
const stop = new Set(
  'the and for but not all our can are you has its out any was who may how via per new use each day fully upto job paid interview process hiring contract when between into ideal one two three part his her about being both any able those there here some need required preferred must good exceptional strong highly excellent company best global independent from why under only most this that from with have will your their they about role team work experience skills qualifications years must able company remote working ability position apply other including requirements people looking into required candidates responsibilities strong should would applicants through using than also more time join such across what which these opportunity support within related please here based hours full help jobs description'.split(
    ' ',
  ),
)
function tokens(text: string) {
  return (
    text
      .toLowerCase()
      .match(/[\p{L}][\p{L}\d+#-]{2,}/gu)
      ?.filter((t) => !stop.has(t)) || []
  )
}
export function tailor(cv: CV, role: string, description: string) {
  const counts = new Map<string, number>()
  for (const word of [...tokens(role), ...tokens(role), ...tokens(description)])
    counts.set(word, (counts.get(word) || 0) + 1)
  const terms = [...counts.keys()]
    .sort((a, b) => counts.get(b)! - counts.get(a)!)
    .slice(0, 40)
  const evidence = new Set(
    tokens(
      sections
        .filter((k) => k !== 'Contact')
        .map((k) => cv[k])
        .join(' '),
    ),
  )
  const score = (line: string) =>
    Array.from(new Set(tokens(line))).reduce(
      (n, t) => n + (counts.get(t) || 0),
      0,
    )
  const rank = (items: string[]) =>
    items
      .map((v) => v.trim())
      .filter(Boolean)
      .map((value) => ({ value, score: score(value) }))
      .sort((a, b) => b.score - a.score)
      .map((i) => i.value)
  const result = { ...cv }
  // Move whole statements only. Keep employment chronology, credentials and dates intact.
  if (cv.Summary)
    result.Summary = rank(cv.Summary.split(/(?<=[.!?])\s+(?=[A-Z])/)).join(' ')
  if (cv.Skills) result.Skills = rank(cv.Skills.split(/[,;|\n•·]+/)).join(' · ')
  if (cv.Achievements)
    result.Achievements = rank(cv.Achievements.split('\n'))
      .map((s) => '• ' + s.replace(/^[•*-]\s+/, ''))
      .join('\n')
  return {
    result,
    matches: terms.filter((t) => evidence.has(t)),
    missing: terms.filter((t) => !evidence.has(t)).slice(0, 8),
  }
}
export function documentHTML(cv: CV) {
  const escape = (v: string) =>
    v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const [name, ...contact] = cv.Contact.split('\n')
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Curriculum vitae</title><style>body{max-width:43rem;margin:2rem auto;padding:0 5%;font:11pt/1.5 Arial,sans-serif;color:#17232c;overflow-wrap:anywhere}h1,h2{break-after:avoid;margin-bottom:.35em}h2{font-size:12pt;letter-spacing:.06em;text-transform:uppercase;border-bottom:1px solid #788894}p{white-space:pre-line;margin:0 0 1em;orphans:3;widows:3}@media print{body{margin:0;padding:0}}@page{margin:18mm}</style><body><h1>${escape(name)}</h1><p>${escape(contact.join('\n'))}</p>${sections
    .slice(1)
    .filter((k) => cv[k].trim())
    .map((k) => `<h2>${k}</h2><p>${escape(cv[k])}</p>`)
    .join('')}</body></html>`
}

/** Static document only. Encode each UTF-16 code unit as signed RTF Unicode;
 * user-provided braces and backslashes must never become control words. */
export function documentRTF(cv: CV) {
  function literal(text: string) {
    return text
      .replace(/\r\n?/g, '\n')
      .split('')
      .map((c) => {
        if (c === '\n') return '\\line '
        if (c === '\\' || c === '{' || c === '}') return '\\' + c
        const unit = c.charCodeAt(0)
        if (unit < 32) return ' '
        return unit < 127 ? c : `\\u${unit > 32767 ? unit - 65536 : unit}?`
      })
      .join('')
  }
  const [name, ...details] = cv.Contact.split('\n')
  const lines = [
    String.raw`{\rtf1\ansi\ansicpg1252\deff0\uc1{\fonttbl{\f0\fswiss Arial;}}\paperw11907\paperh16840\margl1050\margr1050\margt1000\margb1000\widowctrl`,
    `\\pard\\keepn\\f0\\fs38\\b ${literal(name)}\\b0\\par`,
    `\\pard\\f0\\fs21 ${literal(details.join('\n'))}\\par`,
  ]
  for (const k of sections.slice(1))
    if (cv[k].trim())
      lines.push(
        `\\pard\\keepn\\sb250\\sa80\\fs24\\b ${k.toUpperCase()}\\b0\\par`,
        `\\pard\\fs22\\sl280\\slmult1 ${literal(cv[k])}\\par`,
      )
  return lines.join('\n') + '}'
}
