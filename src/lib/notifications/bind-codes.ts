import { createHash, randomInt } from "node:crypto"

import { prisma } from "@/lib/prisma"

// Crockford-like 32-char alphabet without ambiguous 0/O, 1/I/L, U, V
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTWXYZ"
const CODE_LENGTH = 8
export const BIND_CODE_TTL_MS = 10 * 60 * 1000

export function hashBindCode(code: string): string {
  return createHash("sha256").update(code.trim().toUpperCase()).digest("hex")
}

export function normalizeBindCodeInput(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "")
  // Only allow canonical alphabet characters after stripping O/o->0? Keep strict:
  // reject characters outside the canonical alphabet to avoid guessing collisions.
  if (cleaned.length !== CODE_LENGTH) return null
  for (const ch of cleaned) {
    if (!CODE_ALPHABET.includes(ch)) return null
  }
  return cleaned
}

function generateRandomCode(): string {
  let out = ""
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)]
  }
  return out
}

export type IssuedBindCode = {
  code: string
  expiresAt: string
}

export async function issueCommentBindCode(): Promise<IssuedBindCode> {
  const now = new Date()
  // Opportunistically clean up expired/used codes older than 24h.
  await prisma.commentBindCode
    .deleteMany({
      where: {
        expiresAt: { lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      },
    })
    .catch(() => undefined)

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateRandomCode()
    const codeHash = hashBindCode(code)
    const expiresAt = new Date(now.getTime() + BIND_CODE_TTL_MS)
    try {
      await prisma.commentBindCode.create({
        data: { codeHash, expiresAt },
      })
      return { code, expiresAt: expiresAt.toISOString() }
    } catch (error) {
      // P2002 unique constraint collision -> retry with fresh random code
      if (
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code === "P2002"
      ) {
        continue
      }
      throw error
    }
  }
  throw new Error("BIND_CODE_GENERATION_FAILED")
}

/**
 * Atomically consumes a one-time bind code. Returns true only once per code.
 */
export async function consumeCommentBindCode(
  rawCode: string
): Promise<boolean> {
  const normalized = normalizeBindCodeInput(rawCode)
  if (!normalized) return false
  const codeHash = hashBindCode(normalized)
  const now = new Date()
  const result = await prisma.commentBindCode.updateMany({
    where: {
      codeHash,
      usedAt: null,
      expiresAt: { gt: now },
    },
    data: { usedAt: now },
  })
  return result.count === 1
}
