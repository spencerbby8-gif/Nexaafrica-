'use client'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { FileText, Lock, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ProfileEditor } from '@/components/profile-editor'
import { TrackRole } from '@/components/workspace'
import type { ProfileRecord, ProfileExperience } from '@/lib/profile/types'
import {
  sections,
  splitCV,
  tailor,
  documentHTML,
  documentRTF,
  type CV,
} from '@/lib/profile/tailor'
const endpoint = '/api/profile/cv/versions'
async function store(name = '', method = 'GET', data?: object) {
  const res = await fetch(
    endpoint + (name ? '?name=' + encodeURIComponent(name) : ''),
    {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      cache: 'no-store',
    },
  )
  const body = await res.json()
  if (!res.ok) throw Error(body.error || 'Storage unavailable. Please retry.')
  return body
}
function download(cv: CV, rtf = false) {
  const url = URL.createObjectURL(
    rtf
      ? new Blob([documentRTF(cv)], { type: 'application/rtf' })
      : new Blob([documentHTML(cv)], { type: 'text/html;charset=utf-8' }),
  )
  const a = document.createElement('a')
  a.href = url
  a.download = rtf ? 'Nexa-CV.rtf' : 'Nexa-CV.html'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
type Props = {
  next?: string
  job?: { title: string; company: string; description: string; slug: string }
  profile?: ProfileRecord
  skills?: string[]
  experience?: ProfileExperience[]
}
export function CvUpload({
  next,
  job,
  profile,
  skills = [],
  experience = [],
}: Props) {
  const [role, setRole] = useState(job?.title.slice(0, 300) || ''),
    [description, setDescription] = useState(job?.description || '')
  const [original, setOriginal] = useState<CV>(splitCV('')),
    [edited, setEdited] = useState<CV>(splitCV(''))
  const [text, setText] = useState(''),
    [step, setStep] = useState(0),
    [busy, setBusy] = useState(false),
    [progress, setProgress] = useState(0)
  const [notice, setNotice] = useState(''),
    [noticeKind, setNoticeKind] = useState<'error' | 'success' | 'info'>('info'),
    [versions, setVersions] = useState<string[]>([]),
    [file, setFile] = useState<File>(),
    [editing, setEditing] = useState(false)
  const analysis = tailor(original, role, description)
  const xhrRef = useRef<XMLHttpRequest | null>(null)
  const cancelledRef = useRef(false)
  // One place decides how a message is announced: errors are assertive, so a
  // rejected file is never read out (or styled) as if it succeeded.
  function notify(message: string, kind: 'error' | 'success' | 'info' = 'info') {
    setNotice(message)
    setNoticeKind(kind)
  }
  function cancelUpload() {
    cancelledRef.current = true
    xhrRef.current?.abort()
  }
  useEffect(() => {
    store()
      .then(setVersions)
      .catch(() => notify('Saved versions unavailable. Refresh to retry.', 'error'))
  }, [])
  function go(n: number) {
    setStep(n)
    setEditing(false)
    setNotice('')
    setNoticeKind('info')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }
  function upload() {
    if (!file || busy) return
    setBusy(true)
    setProgress(0)
    setNotice('')
    cancelledRef.current = false
    const xhr = new XMLHttpRequest()
    xhrRef.current = xhr
    xhr.open('POST', '/api/profile/cv')
    xhr.timeout = 65000
    xhr.responseType = 'json'
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable)
        setProgress(Math.floor((100 * e.loaded) / e.total))
    }
    xhr.upload.onload = () => setProgress(100)
    xhr.onloadend = () => {
      setBusy(false)
      xhrRef.current = null
      if (cancelledRef.current) {
        notify('Upload cancelled. Your file is untouched — retry whenever you like.', 'info')
        return
      }
      if (xhr.status === 0) {
        notify(
          'We could not reach the server — the upload timed out or your connection dropped. Retry, or enter your CV manually.',
          'error',
        )
        return
      }
      if (xhr.status !== 200 || !xhr.response?.sections) {
        notify(
          xhr.response?.error ||
            'Upload interrupted. Check your connection and retry.',
          'error',
        )
        return
      }
      setOriginal(xhr.response.sections)
      setText(xhr.response.text)
      go(1)
    }
    const body = new FormData()
    body.append('file', file)
    xhr.send(body)
  }
  async function version(method: string, name = '') {
    if (busy) return
    if (
      method === 'DELETE' &&
      !confirm('Permanently delete this private version?')
    )
      return
    setBusy(true)
    setNotice('')
    try {
      const data = await store(
        name,
        method,
        method === 'POST' ? { original, edited, role, description } : undefined,
      )
      if (method === 'GET') {
        setOriginal(job ? data.edited : data.original)
        setEdited(data.edited)
        setText('')
        if (!job) {
          setRole(data.role)
          setDescription(data.description)
        }
        go(job ? 1 : 3)
      } else if (method === 'POST') {
        setVersions((v) => [data.name, ...v])
        notify('Private version saved to your account.', 'success')
      } else {
        setVersions((v) => v.filter((n) => n !== name))
        notify('Version deleted.', 'success')
      }
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Please retry.', 'error')
    } finally {
      setBusy(false)
    }
  }
  const label = ['Upload', 'Review', 'Compare', 'Preview'][step]
  return (
    <div className="mt-5 space-y-5 text-sm">
      {job && (
        <div className="rounded-lg border bg-card p-4">
          <Link
            className="font-medium hover:underline"
            href={'/role/' + job.slug}
          >
            {job.title} · {job.company} ↗
          </Link>
          <TrackRole {...job} />
        </div>
      )}
      <ol className="flex justify-between gap-1 border-b text-xs sm:text-sm">
        {['Upload', 'Review', 'Compare', 'Preview'].map((l, i) => (
          <li
            key={l}
            aria-current={l === label ? 'step' : undefined}
            className={
              'border-b-2 py-3 ' +
              (l === label
                ? 'border-accent text-accent'
                : 'border-transparent text-muted-foreground')
            }
          >
            {i + 1}. {l}
          </li>
        ))}
      </ol>
      {step === 0 && (
        <>
          <div className="space-y-4 rounded-2xl border bg-card p-5">
            <label className="flex cursor-pointer flex-col items-center gap-3 rounded-lg border border-dashed px-3 py-7 text-center hover:border-accent focus-within:border-accent">
              <Upload className="size-6 text-accent" />
              <strong className="break-all">
                {file?.name || 'Choose your CV'}
              </strong>
              <span className="text-xs text-muted-foreground">
                Text PDF · up to 4 MB and 12 pages · no scans or passwords
              </span>
              <input
                type="file"
                disabled={busy}
                className="sr-only"
                accept="application/pdf,.pdf"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  e.target.value = ''
                  const error =
                    !f || !f.size
                      ? 'Choose a non-empty file.'
                      : f.type !== 'application/pdf' ||
                          !f.name.toLowerCase().endsWith('.pdf')
                        ? 'Only PDF files are supported.'
                        : f.size > 4194304
                          ? 'Choose a PDF under 4 MB.'
                          : ''
                  if (error) notify(error, 'error')
                  else if (f) notify(f.name + ' ready. Choose “Read CV” to continue.', 'success')
                  setFile(error ? undefined : f)
                }}
              />
            </label>
            <p className="flex gap-2 text-xs leading-relaxed text-muted-foreground">
              <Lock className="size-4 shrink-0" />
              We read your PDF in memory. The file is not saved. Saving a
              version privately stores your reviewed text, edits and target in
              your account. Delete it below.
            </p>
            {busy && file && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
                  {progress === 100
                    ? 'Reading the PDF and finding sections…'
                    : `Uploading ${progress}%`}
                </p>
                <button type="button" className="nx-link text-xs" onClick={cancelUpload}>
                  Cancel upload
                </button>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button disabled={!file || busy} onClick={upload}>
                Read CV
              </Button>
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => {
                  setOriginal(splitCV(''))
                  setText('')
                  go(1)
                }}
              >
                Enter manually
              </Button>
            </div>
          </div>
          {versions.length > 0 && (
            <section>
              <h2 className="text-lg font-semibold">Private versions</h2>
              {versions.map((n) => (
                <div
                  key={n}
                  className="flex items-center justify-between gap-2 border-b"
                >
                  <button
                    className="nx-link text-left"
                    disabled={busy}
                    onClick={() => version('GET', n)}
                  >
                    {job ? 'Reuse' : 'Open'} ·{' '}
                    {new Date(Number(n.slice(0, 13))).toLocaleString()}
                  </button>
                  <button disabled={busy} onClick={() => version('DELETE', n)}>
                    Delete
                  </button>
                </div>
              ))}
            </section>
          )}
          <Link href={next || '/profile'} className="nx-link">
            Back to profile
          </Link>
        </>
      )}
      {step === 1 && (
        <>
          <h2 className="text-lg font-semibold">Check what we found</h2>
          <p className="text-muted-foreground">
            Sections are grouped by heading. Check names, dates and line breaks.
            Move misplaced text and leave anything missing blank.
          </p>
          {text && (
            <details>
              <summary className="nx-link">Extracted text</summary>
              <p className="whitespace-pre-wrap break-words">{text}</p>
            </details>
          )}
          <div className="space-y-4 rounded-2xl border bg-card p-4">
            {sections.map((k) => (
              <label key={k} className="block font-medium">
                {k}
                <textarea
                  aria-label={k}
                  className="nx-field mt-1 w-full py-2 font-normal"
                  maxLength={60000}
                  rows={Math.min(
                    14,
                    Math.max(2, original[k].split('\n').length + 1),
                  )}
                  placeholder={
                    k === 'Contact'
                      ? 'Name on first line, then contact details'
                      : k === 'Experience'
                        ? 'Employer, role, dates and work performed'
                        : k === 'Skills'
                          ? 'Separate skills with commas'
                          : ''
                  }
                  value={original[k]}
                  onChange={(e) =>
                    setOriginal({ ...original, [k]: e.target.value })
                  }
                />
              </label>
            ))}
          </div>
          <label className="block font-medium">
            Target role or direction
            <input
              maxLength={300}
              className="nx-field mt-1 block w-full"
              value={role}
              onChange={(e) => setRole(e.target.value)}
            />
          </label>
          <label className="block font-medium">
            Job description
            <textarea
              maxLength={30000}
              className="nx-field mt-1 block w-full py-2"
              rows={6}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <p className="text-muted-foreground">
            Enter a target and at least one non-contact section. Matching uses
            your words, not generated credentials.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => go(0)}>
              Start over
            </Button>
            <Button
              disabled={
                !role.trim() ||
                !sections.slice(1).some((k) => original[k].trim())
              }
              onClick={() => {
                setEdited(analysis.result)
                go(2)
              }}
            >
              Tailor CV
            </Button>
          </div>
        </>
      )}
      {step === 2 && (
        <>
          <h2 className="text-lg font-semibold">Changes for {role}</h2>
          <div className="space-y-3 rounded-xl border bg-card p-4">
            <p>
              Shared terms in the reviewed CV:{' '}
              {analysis.matches.join(', ') || 'No exact keyword matches'}
            </p>
            <p>
              Job terms absent from the reviewed CV:{' '}
              {analysis.missing.join(', ') || 'None detected'}
            </p>
            <p className="text-muted-foreground">
              These are text matches, not a qualification score. Add only what
              you can substantiate. We prioritize matching sentences, skills and
              achievements and keep employment history in order.
            </p>
          </div>
          {sections
            .filter((k) => original[k] || edited[k])
            .sort(
              (a, b) =>
                Number(original[b] !== analysis.result[b]) -
                Number(original[a] !== analysis.result[a]),
            )
            .map((k) => (
              <section
                key={k}
                className="space-y-2 border-b pb-4 motion-safe:animate-in motion-safe:fade-in"
              >
                <h3 className="font-semibold">
                  {k} · {edited[k] === original[k] ? 'Unchanged' : 'Revised'}
                </h3>
                {analysis.result[k] !== original[k] && (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {k === 'Summary'
                      ? 'The suggestion leads with your most relevant sentence, without rewriting your claims.'
                      : k === 'Skills'
                        ? 'The suggestion groups your existing skills by target keyword overlap.'
                        : 'The suggestion turns your achievement lines into bullets, prioritizing shared terms.'}
                  </p>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="min-w-0">
                    <span className="text-xs text-muted-foreground">
                      Reviewed original
                    </span>
                    <p className="mt-2 whitespace-pre-wrap break-words">
                      {original[k]}
                    </p>
                  </div>
                  <label className="text-xs text-muted-foreground">
                    Your version
                    <textarea
                      aria-label={'Edit ' + k}
                      className="nx-field mt-2 block w-full py-2"
                      maxLength={60000}
                      rows={Math.min(
                        18,
                        Math.max(4, edited[k].split('\n').length + 2),
                      )}
                      value={edited[k]}
                      onChange={(e) =>
                        setEdited({ ...edited, [k]: e.target.value })
                      }
                    />
                  </label>
                </div>
                <div className="flex gap-4">
                  <button
                    className="nx-link"
                    onClick={() => setEdited({ ...edited, [k]: original[k] })}
                  >
                    Restore original
                  </button>
                  {analysis.result[k] !== original[k] && (
                    <button
                      className="nx-link"
                      onClick={() =>
                        setEdited({ ...edited, [k]: analysis.result[k] })
                      }
                    >
                      Use suggestion
                    </button>
                  )}
                </div>
              </section>
            ))}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setOriginal(edited)
                go(1)
              }}
            >
              Retarget current version
            </Button>
            <Button onClick={() => go(3)}>Accept and preview</Button>
          </div>
        </>
      )}
      {step === 3 && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={() => go(2)}>
              Compare and edit
            </Button>
            <Button disabled={busy} onClick={() => version('POST')}>
              Save version
            </Button>
            <Button onClick={() => download(edited, true)}>
              <FileText />
              Download RTF
            </Button>
            <Button variant="outline" onClick={() => download(edited)}>
              <FileText />
              Download HTML
            </Button>
          </div>
          <p className="text-muted-foreground">
            Choose RTF for a word processor, or open the HTML in a browser to
            print or save as PDF.
          </p>
          <iframe
            title="CV preview"
            sandbox=""
            style={{ height: '70vh', minHeight: 420 }}
            className="w-full rounded-lg border bg-white"
            srcDoc={documentHTML(edited)}
          />
          <div className="flex flex-wrap gap-4">
            <button
              className="nx-link"
              onClick={() => {
                setFile(undefined)
                setOriginal(splitCV(''))
                setEdited(splitCV(''))
                setText('')
                go(0)
              }}
            >
              My versions
            </button>
            {profile && (
              <button className="nx-link" onClick={() => setEditing(!editing)}>
                Review profile update
              </button>
            )}
            <Link href="/workspace" className="nx-link">
              Application tracker →
            </Link>
          </div>
          {profile && editing && (
            <>
              <p>
                Review the summary and skills before saving to your separate
                profile. Employment records are not inferred. Add them manually
                below.
              </p>
              <ProfileEditor
                profile={{
                  ...profile,
                  summary: edited.Summary || profile.summary,
                }}
                skills={
                  edited.Skills
                    ? edited.Skills.split(/[,;·\n]/)
                        .map((v) => v.trim())
                        .filter(Boolean)
                    : skills
                }
                experience={experience}
                onClose={() => setEditing(false)}
              />
            </>
          )}
        </>
      )}
      {notice && (
        <p
          role={noticeKind === 'error' ? 'alert' : 'status'}
          aria-live={noticeKind === 'error' ? 'assertive' : 'polite'}
          className={
            'sticky bottom-20 rounded-lg border p-3 shadow-md ' +
            (noticeKind === 'error'
              ? 'border-destructive/40 bg-destructive/5 text-destructive'
              : noticeKind === 'success'
                ? 'border-accent/40 bg-card text-foreground'
                : 'bg-card text-muted-foreground')
          }
        >
          {notice}
        </p>
      )}
    </div>
  )
}
