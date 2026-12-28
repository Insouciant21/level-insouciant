import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

type TransitionVariant =
  "fade" | "fadeUp" | "left" | "right" | "scale" | "panel" | "terminal" | "wipe"

type MotionRevealProps = {
  children: ReactNode
  className?: string
  variant?: TransitionVariant
}

type MotionStaggerProps = {
  children: ReactNode
  className?: string
}

const variantRevealClass: Record<TransitionVariant, string> = {
  fade: "entry-reveal-fade",
  fadeUp: "entry-reveal-up",
  left: "entry-reveal-left",
  right: "entry-reveal-right",
  scale: "entry-reveal-scale",
  panel: "entry-reveal-up",
  terminal: "entry-reveal-up",
  wipe: "entry-reveal-fade",
}

function MotionReveal({ children, className, variant = "fadeUp" }: MotionRevealProps) {
  return (
    <div className={cn("entry-reveal", variantRevealClass[variant], className)}>
      {children}
    </div>
  )
}

function MotionStagger({ children, className }: MotionStaggerProps) {
  return <div className={cn("entry-stagger", className)}>{children}</div>
}

function MotionStaggerItem({ children, className }: MotionRevealProps) {
  return (
    <div className={cn("entry-reveal", "entry-reveal-fade", className)}>
      {children}
    </div>
  )
}

export { MotionReveal, MotionStagger, MotionStaggerItem }
