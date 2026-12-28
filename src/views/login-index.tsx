import Link from "@/lib/navigation"
import { userLoginAction } from "@/lib/action-links"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { MotionReveal } from "@/components/motion/page-transition"
import type { load } from "@/server/pages/login-index"
import { IslandProvider } from "@/components/providers/island-provider"

const authPanelClass =
  "public-summary-panel-document px-6 py-8 sm:px-8 lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]"
const authNoteClass =
  "public-summary-card-muted border-dashed bg-[#aaa891]/28 px-5 py-5 shadow-[inset_0_1px_0_rgba(255,252,225,0.14),0_12px_24px_-24px_rgba(0,0,0,0.24)]"

function View({ next, error }: Awaited<ReturnType<typeof load>>) {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 items-center px-5 py-12 sm:px-6 lg:px-8">
      <MotionReveal variant="scale" className="w-full">
        <section className={`grid w-full gap-8 ${authPanelClass}`}>
          <div className="space-y-4">
            <p className="utility-kicker">Sign In // Clearance</p>
            <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-5xl">
              登录后参与互动
            </h1>
            <p className="max-w-xl text-sm leading-7 text-muted-foreground sm:text-base">
              游客只能浏览文章、阅读评论和查看互动数据。登录后才可以点赞与评论。
            </p>
            <div className={authNoteClass}>
              <p className="utility-kicker">Permission</p>
              <p className="mt-2.5 text-sm leading-7 text-muted-foreground">
                登录后会回到你原本访问的页面，评论与点赞入口会直接解锁。
              </p>
            </div>
          </div>

          <form
            method="post"
            action={userLoginAction}
            data-astro-reload=""
            className="grid gap-4"
          >
            <input type="hidden" name="redirectTo" value={next} />

            <div className="grid gap-2">
              <Label htmlFor="login-email">邮箱</Label>
              <Input
                id="login-email"
                type="email"
                name="email"
                required
                placeholder="you@example.com"
                className="field-input h-11"
              />
            </div>

            <div className="grid gap-2">
              <Label htmlFor="login-password">密码</Label>
              <Input
                id="login-password"
                type="password"
                name="password"
                required
                placeholder="输入你的密码"
                className="field-input h-11"
              />
            </div>

            {error ? (
              <div
                role="alert"
                className="border-l-2 border-destructive bg-destructive/8 px-4 py-2.5 text-sm text-destructive"
              >
                {error}
              </div>
            ) : null}

            <Button type="submit" className="justify-center">
              登录
            </Button>

            <Separator className="bg-border/70" />

            <p className="text-sm text-muted-foreground">
              还没有账号？
              <Link
                href={`/register?next=${encodeURIComponent(next)}`}
                className="ml-2 text-[#8a4f34] underline underline-offset-4 transition hover:text-[#6f3f28]"
              >
                去注册
              </Link>
            </p>
          </form>
        </section>
      </MotionReveal>
    </main>
  )
}

export default function Page(
  props: Awaited<ReturnType<typeof load>> & { location: string }
) {
  return (
    <IslandProvider location={props.location}>
      <View {...props} />
    </IslandProvider>
  )
}
