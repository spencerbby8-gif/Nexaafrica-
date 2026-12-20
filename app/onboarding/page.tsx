import { getJobBySlugWithAI } from '@/lib/queries'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getCurrentProfile } from '@/lib/profile/queries'
import { CvUpload } from '@/components/cv-upload'
import { SiteShell } from '@/components/site-shell'
export const dynamic = 'force-dynamic'

export const metadata = {
  title: 'Set up your profile',
  description:
    'Upload your CV. Nexa will format it for global remote applications.',
  robots: { index: false, follow: false },
}

export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; reupload?: string; role?: string }>
}) {
  const { next, reupload, role } = await searchParams
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const params = new URLSearchParams()
  if (role) params.set('role', role)
  if (reupload) params.set('reupload', reupload)
  if (next && /^\/[a-z]/i.test(next)) params.set('next', next)
  if (!user)
    redirect('/sign-in?next=' + encodeURIComponent('/onboarding?' + params))
  const { profile, skills, experience } = await getCurrentProfile()
  if (profile?.status === 'ready' && !role && reupload !== '1')
    redirect(params.get('next') || '/profile')
  const job = role ? await getJobBySlugWithAI(role) : null
  return (
    <SiteShell>
      <div className="mx-auto max-w-3xl px-4 py-10 sm:px-6 md:py-16">
        <p className="text-xs font-medium uppercase tracking-[0.18em] text-muted-foreground">
          Your profile · Private CVs
        </p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight md:text-3xl">
          {job ? 'Tailor your CV' : 'Upload your CV'}
        </h1>
        {role && !job && (
          <p role="alert">
            This role is no longer available. Choose another target or enter a
            description.
          </p>
        )}
        <CvUpload
          key={role || 'general'}
          next={params.get('next') || undefined}
          job={
            job
              ? {
                  title: job.title,
                  company: job.company,
                  slug: job.slug,
                  description: job.description_md.slice(0, 30000),
                }
              : undefined
          }
          profile={
            profile
              ? { ...profile, raw_cv_text: null, share_token: null }
              : undefined
          }
          skills={skills}
          experience={experience}
        />
      </div>
    </SiteShell>
  )
}
