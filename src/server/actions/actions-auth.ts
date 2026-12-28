import { ActionError } from "astro:actions"
import { AuthError } from "@auth/core/errors"
import { safeRedirect } from "@/server/request-context"
import { ZodError } from "zod"

import { signIn, signOut } from "@/auth"
import {
  isAuthStorageEnabled,
  registerPasswordUser,
} from "@/lib/auth-credentials"
import { toFormErrorKey } from "@/lib/form-error-keys"
import {
  parseLoginFormData,
  parseRegistrationFormData,
} from "@/lib/validation/form-data"

function getString(formData: FormData, key: string) {
  return String(formData.get(key) ?? "").trim()
}

export function getSafeRedirectTarget(
  formData: FormData,
  fallback: string
): string {
  const value = getString(formData, "redirectTo")
  if (!value || !value.startsWith("/")) {
    return fallback
  }
  return safeRedirect(value, fallback)
}

export function throwFormError(
  key: string,
  code:
    | "BAD_REQUEST"
    | "UNAUTHORIZED"
    | "FORBIDDEN"
    | "NOT_FOUND"
    | "CONFLICT"
    | "UNPROCESSABLE_CONTENT"
    | "INTERNAL_SERVER_ERROR" = "BAD_REQUEST"
): never {
  throw new ActionError({ code, message: key })
}

export async function userLoginAction(formData: FormData) {
  if (!isAuthStorageEnabled()) {
    throwFormError("DATABASE_NOT_CONFIGURED")
  }

  const redirectTo = getSafeRedirectTarget(formData, "/")
  let credentials

  try {
    credentials = parseLoginFormData(formData)
  } catch (error) {
    if (error instanceof ZodError) {
      throwFormError("INVALID_CREDENTIALS", "UNAUTHORIZED")
    }
    throw error
  }

  try {
    await signIn("credentials", {
      email: credentials.email,
      password: credentials.password,
      redirectTo,
    })
  } catch (error) {
    if (error instanceof AuthError) {
      throwFormError("INVALID_CREDENTIALS", "UNAUTHORIZED")
    }
    throw error
  }

  return { redirectTo }
}

export async function adminLoginAction(formData: FormData) {
  if (!isAuthStorageEnabled()) {
    throwFormError("DATABASE_NOT_CONFIGURED")
  }

  let credentials

  try {
    credentials = parseLoginFormData(formData)
  } catch (error) {
    if (error instanceof ZodError) {
      throwFormError("INVALID_CREDENTIALS", "UNAUTHORIZED")
    }
    throw error
  }

  try {
    await signIn("admin-credentials", {
      email: credentials.email,
      password: credentials.password,
      redirectTo: "/admin/dashboard",
    })
  } catch (error) {
    if (error instanceof AuthError) {
      throwFormError("INVALID_CREDENTIALS", "UNAUTHORIZED")
    }
    throw error
  }

  return { redirectTo: "/admin/dashboard" }
}

export async function userRegisterAction(formData: FormData) {
  if (!isAuthStorageEnabled()) {
    throwFormError("DATABASE_NOT_CONFIGURED")
  }

  const redirectTo = getSafeRedirectTarget(formData, "/")
  let registration

  try {
    registration = parseRegistrationFormData(formData)
  } catch (error) {
    if (error instanceof ZodError) {
      throwFormError("INVALID_REGISTRATION_INPUT", "UNPROCESSABLE_CONTENT")
    }
    throw error
  }

  try {
    await registerPasswordUser(registration)
  } catch (error) {
    throwFormError(toFormErrorKey(error))
  }

  try {
    await signIn("credentials", {
      email: registration.email,
      password: registration.password,
      redirectTo,
    })
  } catch (error) {
    if (error instanceof AuthError) {
      throwFormError("INVALID_CREDENTIALS", "UNAUTHORIZED")
    }
    throw error
  }

  return { redirectTo }
}

export async function logoutAction(formData: FormData) {
  const redirectTo = getSafeRedirectTarget(formData, "/")
  const { redirectTo: target } = await signOut({ redirectTo })
  return { redirectTo: target }
}
