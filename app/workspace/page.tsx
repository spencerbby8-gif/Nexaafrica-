import { SiteShell } from '@/components/site-shell'
import { Workspace } from '@/components/workspace'
export const metadata={title:'Job workspace',robots:{index:false,follow:false}}
export default function WorkspacePage(){
 return <SiteShell><div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
   <h1 className="text-3xl font-semibold tracking-tight">My workspace</h1>
   <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground">This browser only. Anyone using this browser profile can read entries, even after sign-out. Avoid sensitive details. Clearing site data removes them. Tracking never sends an application.</p>
   <Workspace/>
 </div></SiteShell>
}
