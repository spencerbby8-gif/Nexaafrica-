import { expect, it } from 'vitest'
import { splitCV, documentHTML, documentRTF, tailor } from '../profile/tailor'
import { jobFilterParams, parseSearch } from '../jobs/filters'
import { cleanSearch } from '../workspace'
it('keeps countries, sorts and salary but not pages in saved searches', () => {
  const p = new URLSearchParams(
    'q=C%2B%2B&country=Kenya&location=Nairobi&annual=20000&level=lead&sort=company&page=3',
  )
  const f = parseSearch(p)
  expect(
    parseSearch(
      new URLSearchParams(cleanSearch(jobFilterParams(f).toString())),
    ),
  ).toEqual({ ...f, page: 1 })
})
it('ranks existing skills only, preserves dates, escapes markup', () => {
  const cv = splitCV(
    'A <script>\nSkills: Excel, Python\nWork experience\nAnalyst 2018–2022\nEducation\nBSc',
  )
  const { result } = tailor(cv, 'Python', 'Python SQL')
  expect(result.Skills).toBe('Python · Excel')
  expect(result.Experience).toBe(cv.Experience)
  expect(documentHTML(result)).not.toContain('<script>')
  expect(documentHTML(result)).not.toContain('SQL')
})
it('escapes RTF controls and preserves Unicode', () => {
  const doc = documentRTF(splitCV('Zoë {\\field}\nEducation\nMBA'))
  expect(doc).toContain('Zo\\u235? \\{\\\\field\\}')
  expect(doc).toContain('EDUCATION')
})
