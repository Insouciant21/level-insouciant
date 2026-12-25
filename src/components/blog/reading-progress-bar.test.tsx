// @vitest-environment jsdom
import { render } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { ReadingProgressBar } from "./reading-progress-bar"

const { useScroll, useReducedMotion, bar } = vi.hoisted(() => ({
  useScroll: vi.fn(),
  useReducedMotion: vi.fn(),
  bar: vi.fn<(props: unknown) => null>(() => null),
}))
vi.mock("motion/react", () => ({
  motion: { div: bar },
  useReducedMotion,
  useScroll,
  useSpring: () => 0.4,
}))

it.each([
  [true, 0.6],
  [false, 0.4],
] as const)(
  "tracks the enclosing article with reduced motion set to %s",
  (reduced, scaleX) => {
    useReducedMotion.mockReturnValue(reduced)
    useScroll.mockReturnValue({ scrollYProgress: 0.6 })
    const { container, unmount } = render(
      <article id="article-reading-root">
        <div>
          <ReadingProgressBar />
        </div>
      </article>
    )
    const [{ target, offset }] = useScroll.mock.lastCall!
    expect(target.current).toBe(container.querySelector("article"))
    expect(offset).toEqual(["start 96px", "end 35vh"])
    expect(bar.mock.lastCall?.[0]).toMatchObject({ style: { scaleX } })
    unmount()
    expect(target.current).toBeNull()
  }
)
