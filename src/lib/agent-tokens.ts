import { createHash, randomBytes } from "node:crypto"
import { z } from "zod"
import { prisma } from "@/lib/prisma"

const validDaysSchema = z.union([
  z.null(),
  z.coerce.number().int().min(1).max(365),
])

export const tokenSettings = z.object({
  name: z.string().trim().min(1).max(80),
  access: z.enum(["READ", "DRAFT", "PUBLISH"]),
  days: validDaysSchema,
})

export const tokenUpdateSettings = z
  .object({
    id: z.string().trim().min(1),
    access: z.enum(["READ", "DRAFT", "PUBLISH"]).optional(),
    days: validDaysSchema.optional(),
  })
  .refine(
    (value) => value.access !== undefined || value.days !== undefined,
    { message: "NO_CHANGES" }
  )

function digest(secret: string) {
  return createHash("sha256").update(secret).digest("hex")
}

function resolveExpiresAt(days: number | null): Date | null {
  return days === null ? null : new Date(Date.now() + days * 86_400_000)
}

export async function issueAgentToken(
  ownerId: string,
  settings: z.infer<typeof tokenSettings>
) {
  const secret = `li_${randomBytes(32).toString("base64url")}`
  await prisma.agentToken.create({
    data: {
      ownerId,
      name: settings.name,
      access: settings.access,
      digest: digest(secret),
      expiresAt: resolveExpiresAt(settings.days),
    },
  })
  return secret
}

export async function authenticateAgent(request: Request) {
  const match = /^Bearer (li_[A-Za-z0-9_-]{43})$/i.exec(
    request.headers.get("authorization") ?? ""
  )
  if (!match) return null
  return prisma.agentToken.findFirst({
    where: {
      digest: digest(match[1]),
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      owner: { role: "ADMIN" },
    },
    select: { id: true, name: true, access: true, ownerId: true },
  })
}

export async function listAgentTokens(ownerId: string) {
  return prisma.agentToken.findMany({
    where: { ownerId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      access: true,
      createdAt: true,
      expiresAt: true,
      revokedAt: true,
    },
  })
}

export async function revokeAgentToken(ownerId: string, id: string) {
  const result = await prisma.agentToken.updateMany({
    where: { id, ownerId, revokedAt: null },
    data: { revokedAt: new Date() },
  })
  return result.count > 0
}

export async function updateAgentToken(
  ownerId: string,
  input: z.infer<typeof tokenUpdateSettings>
) {
  const existing = await prisma.agentToken.findFirst({
    where: { id: input.id, ownerId },
    select: { id: true, revokedAt: true },
  })

  if (!existing) {
    return { status: "not_found" as const }
  }

  if (existing.revokedAt !== null) {
    return { status: "revoked" as const }
  }

  const token = await prisma.agentToken.update({
    where: { id: existing.id },
    data: {
      ...(input.access !== undefined ? { access: input.access } : {}),
      ...(input.days !== undefined
        ? { expiresAt: resolveExpiresAt(input.days) }
        : {}),
    },
    select: {
      id: true,
      name: true,
      access: true,
      createdAt: true,
      expiresAt: true,
      revokedAt: true,
    },
  })

  return { status: "updated" as const, token }
}
