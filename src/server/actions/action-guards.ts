import { ActionError } from "astro:actions"
import { getCurrentUser } from "@/lib/auth"

export async function requireActionUser() {
  const user = await getCurrentUser()
  if (!user) {
    throw new ActionError({
      code: "UNAUTHORIZED",
      message: "UNAUTHORIZED",
    })
  }
  return user
}

export async function requireActionAdmin() {
  const user = await requireActionUser()
  if (user.role !== "ADMIN") {
    throw new ActionError({
      code: "FORBIDDEN",
      message: "FORBIDDEN",
    })
  }
  return user
}
