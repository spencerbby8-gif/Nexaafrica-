import Link from "next/link"
import { Logo } from "@/components/logo"
import { Button } from "@/components/ui/button"
import { createClient } from "@/lib/supabase/server"

export async function Navbar() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  return (
    <header className="sticky top-0 z-40 w-full border-b border-border/60 bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <nav
        aria-label="Primary"
        className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6"
      >
        <Link
          href="/"
          className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Logo />
        </Link>

        <div className="hidden items-center gap-1 lg:flex">
          <Link
            href="/jobs"
            className="rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            Jobs
          </Link>
          <Link href="/companies" className="rounded-md px-3 py-2 text-sm text-muted-foreground hover:text-foreground">Companies</Link>
          <Link href="/research" className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground">Research</Link>
          {user && (
            <>
              <Link
                href="/saved"
                className="rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                Saved
              </Link>
              <Link
                href="/settings"
                className="rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                Settings
              </Link>
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Link href="/workspace" className="px-2 py-3 text-sm hover:text-accent">Workspace</Link>
          {user ? (
            <Button asChild size="sm" variant="outline">
              <Link href="/profile">Profile</Link>
            </Button>
          ) : (
            <>
              <Button asChild size="sm">
                <Link href="/sign-in">Sign in</Link>
              </Button>
            </>
          )}
        </div>
      </nav>
    </header>
  )
}
