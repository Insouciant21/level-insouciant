import { z } from "zod"

const seriesSlugPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/

function isSafeCoverUrl(value: string): boolean {
  if (!value) return true
  if (value.startsWith("/") && !value.startsWith("//")) return true
  try {
    const parsed = new URL(value)
    return parsed.protocol === "https:" || parsed.protocol === "http:"
  } catch {
    return false
  }
}

export const seriesInputSchema = z.object({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine((value) => seriesSlugPattern.test(value), {
      message: "Invalid series slug",
    }),
  title: z.string().trim().min(1).max(120),
  desc: z.string().trim().max(500).default(""),
  cover: z
    .string()
    .nullable()
    .optional()
    .transform((value) => (value ?? "").trim())
    .refine((value) => value.length <= 1000, { message: "Cover URL too long" })
    .refine(isSafeCoverUrl, { message: "Invalid cover URL" })
    .transform((value) => value || null),
})

export type SeriesInput = z.infer<typeof seriesInputSchema>
