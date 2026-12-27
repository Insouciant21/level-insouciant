import { expect, it } from "vitest"
import { canStartUpload } from "@level-insouciant/media-client"

const mb = 1024 * 1024
it("allows three small uploads and two medium uploads", () => {
  expect(canStartUpload([1, 1], 1)).toBe(true)
  expect(canStartUpload([1, 1, 1], 1)).toBe(false)
  expect(canStartUpload([1], 5 * mb)).toBe(true)
  expect(canStartUpload([5 * mb, 1], 1)).toBe(false)
  expect(canStartUpload([1, 1], 5 * mb)).toBe(false)
})
it("drains active uploads before a large file and releases slots afterward", () => {
  expect(canStartUpload([1], 15 * mb)).toBe(false)
  expect(canStartUpload([], 50 * mb)).toBe(true)
  expect(canStartUpload([15 * mb], 1)).toBe(false)
  expect(canStartUpload([1, 1], 1)).toBe(true)
})
