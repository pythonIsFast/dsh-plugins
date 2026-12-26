/**
 * Screenshots for the vision planner.
 *
 * The planner used to see text only, so "click the best offer" could only be
 * answered with a question. Here the screen is captured and downscaled: the model
 * gets the picture and answers with coordinates in *image* pixels, which the
 * daemon scales back to screen pixels before clicking.
 *
 * ImageMagick's `import` does the capture (`import -window root`). It is the same
 * tool the test harness screenshots with, so no new daemon is involved.
 */

import { execFile } from 'node:child_process'
import { readFile, unlink } from 'node:fs/promises'

/** Widest image the model gets; smaller text would stop being readable. */
export const VISION_MAX_WIDTH = 1600
const JPEG_QUALITY = 82

/** Width/height of a JPEG from its SOF marker; null when it is not a JPEG. */
export function jpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrameHeader) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
      }
    }
    const length = buffer.readUInt16BE(offset + 2)
    if (!length) return null
    offset += 2 + length
  }
  return null
}

/**
 * Capture the whole screen as a downscaled JPEG.
 *
 * Returns `{ data, mediaType, width, height }` or null when the capture fails
 * (no ImageMagick, no X server): vision is an addition, never a precondition.
 */
export function captureScreen({ display, path, maxWidth = VISION_MAX_WIDTH } = {}) {
  return new Promise((resolve) => {
    const args = ['-window', 'root',
      '-resize', `${maxWidth}x`,
      '-quality', String(JPEG_QUALITY),
      path]
    execFile('import', args, { env: { ...process.env, DISPLAY: display ?? ':0' }, timeout: 5000 },
      async (error) => {
        if (error) {
          resolve(null)
          return
        }
        try {
          const data = await readFile(path)
          await unlink(path).catch(() => {})
          const size = jpegSize(data)
          if (!size) {
            resolve(null)
            return
          }
          resolve({ data, mediaType: 'image/jpeg', width: size.width, height: size.height })
        } catch {
          resolve(null)
        }
      })
  })
}

/**
 * Move `click` coordinates from image space into screen space.
 *
 * The model answers in the pixels of the picture it was shown; everything else in
 * a plan (scroll, keys, typing) needs no conversion.
 */
export function scaleClickPlan(plan, image, screen) {
  if (!plan || !Array.isArray(plan.steps) || !image?.width || !image?.height) return plan
  const sx = (screen?.width || image.width) / image.width
  const sy = (screen?.height || image.height) / image.height
  if (Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return plan
  return {
    ...plan,
    steps: plan.steps.map((step) => {
      if (!step || step.action !== 'click') return step
      const x = Number(step.x)
      const y = Number(step.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return step
      return {
        ...step,
        x: Math.max(0, Math.min(screen?.width ?? Infinity, Math.round(x * sx))),
        y: Math.max(0, Math.min(screen?.height ?? Infinity, Math.round(y * sy))),
      }
    }),
  }
}
