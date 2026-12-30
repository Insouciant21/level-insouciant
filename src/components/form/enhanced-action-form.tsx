import * as React from "react"

import {
  canEnhanceFormAction,
  describeClientActionError,
  runClientFormAction,
} from "@/lib/client-form-actions"
import { safeRedirect } from "@/lib/safe-redirect"
import { Button } from "@/components/ui/button"

type EnhancedActionFormContextValue = {
  pending: boolean
}

const EnhancedActionFormContext =
  React.createContext<EnhancedActionFormContextValue>({ pending: false })

type EnhancedActionFormProps = {
  action: string
  className?: string
  children: React.ReactNode
  validate?: (formData: FormData) => string | null
  errorClassName?: string
  formRef?: React.Ref<HTMLFormElement>
  onBeforeSubmit?: (formData: FormData) => void
  onSuccess?: (result: { redirectTo?: string }) => boolean | void
  onNativeSubmit?: () => void
  /** Test / override hook; defaults to a full-document navigation. */
  navigate?: (url: string) => void
}

function defaultNavigate(url: string) {
  window.location.assign(url)
}

/**
 * Selectively enhances a native string-action form with client RPC after
 * hydration while keeping the string `action` + `data-astro-reload` so pre-JS
 * and no-JS submissions still follow the native /forms PRG path.
 *
 * On failure or network error, all unsubmitted input stays in the DOM untouched.
 */
export function EnhancedActionForm({
  action,
  className,
  children,
  validate,
  errorClassName,
  formRef,
  onBeforeSubmit,
  onSuccess,
  onNativeSubmit,
  navigate = defaultNavigate,
}: EnhancedActionFormProps) {
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const pendingRef = React.useRef(false)
  const enhanced = canEnhanceFormAction(action)

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    if (!enhanced) {
      // Unknown action mapping: fall back to native form submission.
      onNativeSubmit?.()
      return
    }
    event.preventDefault()

    if (pendingRef.current) {
      return
    }

    const formData = new FormData(event.currentTarget, event.submitter ?? null)

    const validationMessage = validate?.(formData)
    if (validationMessage) {
      setError(validationMessage)
      return
    }

    pendingRef.current = true
    setPending(true)
    setError(null)
    onBeforeSubmit?.(formData)

    try {
      const result = await runClientFormAction(action, formData)
      if (result.error) {
        setError(describeClientActionError(result.error))
        pendingRef.current = false
        setPending(false)
        return
      }

      const redirectTo =
        typeof result.data?.redirectTo === "string" && result.data.redirectTo
          ? result.data.redirectTo
          : undefined

      const shouldContinueNavigation = onSuccess?.({ redirectTo }) !== false

      if (shouldContinueNavigation && redirectTo) {
        navigate(safeRedirect(redirectTo))
        // Keep pending=true until the browser unloads the page.
        return
      }

      pendingRef.current = false
      setPending(false)
    } catch {
      setError("网络连接失败，已填写的内容已保留，请检查网络后重试。")
      pendingRef.current = false
      setPending(false)
    }
  }

  return (
    <EnhancedActionFormContext.Provider value={{ pending }}>
      <form
        ref={formRef}
        method="post"
        data-astro-reload=""
        action={action}
        className={className}
        aria-busy={pending || undefined}
        onSubmit={handleSubmit}
      >
        {children}
        {error ? (
          <p role="alert" className={errorClassName ?? "text-sm text-red-600"}>
            {error}
          </p>
        ) : null}
      </form>
    </EnhancedActionFormContext.Provider>
  )
}

type EnhancedSubmitButtonProps = React.ComponentProps<typeof Button> & {
  pendingLabel?: string
}

export function EnhancedSubmitButton({
  pendingLabel,
  disabled,
  children,
  ...rest
}: EnhancedSubmitButtonProps) {
  const { pending } = React.useContext(EnhancedActionFormContext)
  return (
    <Button {...rest} disabled={disabled || pending}>
      {pending && pendingLabel ? pendingLabel : children}
    </Button>
  )
}
