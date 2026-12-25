import { useCallback, useRef } from "react"
import {
  motion as Motion,
  useReducedMotion,
  useScroll,
  useSpring,
} from "motion/react"

function ReadingProgressBar() {
  const targetRef = useRef<HTMLElement>(null)
  const bindArticle = useCallback((bar: HTMLDivElement | null) => {
    targetRef.current =
      bar?.closest<HTMLElement>("#article-reading-root") ?? null
  }, [])
  const reducedMotion = useReducedMotion()
  const { scrollYProgress } = useScroll({
    target: targetRef,
    offset: ["start 96px", "end 35vh"],
  })
  const progress = useSpring(scrollYProgress, {
    stiffness: 200,
    damping: 30,
    restDelta: 0.001,
  })

  return (
    <div
      ref={bindArticle}
      className="pointer-events-none fixed inset-x-0 top-0 z-50 h-[3px] bg-transparent"
    >
      <Motion.div
        className="h-full origin-left bg-primary shadow-[0_0_12px_rgb(var(--safety-exit-green-rgb)/45%)] will-change-transform"
        style={{ scaleX: reducedMotion ? scrollYProgress : progress }}
      />
    </div>
  )
}

export { ReadingProgressBar }
