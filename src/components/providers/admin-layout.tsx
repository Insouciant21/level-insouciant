import type { ComponentProps } from "react"
import { AdminShell } from "@/components/admin/admin-shell"
import { MotionReveal } from "@/components/motion/page-transition"
import { LocationContext } from "@/lib/navigation"
export default function AdminLayout({
  location,
  ...props
}: ComponentProps<typeof AdminShell> & { location: string }) {
  return (
    <LocationContext.Provider value={location}>
      <AdminShell {...props}>
        <MotionReveal variant="terminal">{props.children}</MotionReveal>
      </AdminShell>
    </LocationContext.Provider>
  )
}
