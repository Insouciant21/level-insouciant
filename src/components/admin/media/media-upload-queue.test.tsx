// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { MediaUploadQueue } from "./media-upload-queue"
import type { MediaAssetSummary } from "@/lib/media/assets"
import { uploadMediaFile } from "./media-api"

vi.mock("./media-api", () => ({ uploadMediaFile: vi.fn() }))
afterEach(cleanup)

function image(name: string, mb = 1) {
  const file = new File([], name, { type: "image/png" })
  return Object.defineProperty(file, "size", { value: mb * 1024 * 1024 })
}

it("drains before a large file, refills on failure and queues retries behind active uploads", async () => {
  const jobs: PromiseWithResolvers<MediaAssetSummary>[] = []
  vi.mocked(uploadMediaFile).mockImplementation(() => {
    const job = Promise.withResolvers<MediaAssetSummary>()
    jobs.push(job)
    return job.promise
  })
  const settled = vi.fn()
  render(<MediaUploadQueue onUploaded={vi.fn()} onQueueSettled={settled} />)
  const input = screen.getByLabelText("选择图片")
  fireEvent.change(input, {
    target: { files: [image("a"), image("b"), image("big", 20)] },
  })
  expect(jobs).toHaveLength(2)
  const finish = async (index: number) => {
    await act(async () => {
      jobs[index].resolve({} as MediaAssetSummary)
    })
  }
  await finish(0)
  expect(jobs).toHaveLength(2)
  await finish(1)
  fireEvent.change(input, {
    target: { files: [image("c"), image("d"), image("e")] },
  })
  expect(jobs).toHaveLength(3)
  await act(async () => {
    jobs[2].reject(new Error("failed"))
  })
  expect(jobs).toHaveLength(6)
  fireEvent.click(screen.getByLabelText("重试上传 big"))
  await finish(3)
  await finish(4)
  expect(jobs).toHaveLength(6)
  await finish(5)
  expect(jobs).toHaveLength(7)
  expect(settled).not.toHaveBeenCalled()
  await finish(6)
  expect(settled).toHaveBeenCalledExactlyOnceWith(6)
})
