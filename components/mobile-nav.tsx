'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Building2, Briefcase, Bookmark, BookOpen, Settings } from 'lucide-react'
import { cn } from '@/lib/utils'

const items = [
  
  { href: '/jobs', label: 'Jobs', icon: Briefcase },
  { href: '/saved', label: 'Saved', icon: Bookmark },
  { href: '/companies', label: 'Companies', icon: Building2 },
  { href: '/research', label: 'Research', icon: BookOpen },
  { href: '/settings', label: 'Settings', icon: Settings },
]

export function MobileNav() {
  const pathname = usePathname()

  return (
    <nav
      aria-label="Mobile"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border/60 bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden"
    >
      <ul className="mx-auto grid max-w-md grid-cols-5">
        {items.map(({ href, label, icon: Icon }) => {
          const active =
            href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`)
          return (
            <li key={href}>
              <Link
                href={href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors',
                  active ? 'text-accent' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Icon className="h-5 w-5" strokeWidth={active ? 2.25 : 1.75} />
                <span>{label}</span>
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
