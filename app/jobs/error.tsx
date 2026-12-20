'use client'

export default function JobsError({reset}:{reset:()=>void}) {
  return <main role="alert" className="mx-auto max-w-xl space-y-4 px-5 py-16">
    <h1 className="text-2xl font-semibold">Jobs could not load</h1>
    <p>Your search is still in the address bar. Try again in a moment.</p>
    <button className="nx-action" onClick={reset}>Try again</button>
  </main>
}
