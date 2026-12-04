import { expect, test } from './fixtures'

/** Trim and crop a recorded clip: the handles and the crop by keyboard and pointer, apply, and what Yoda receives. */
test('record a clip, trim it to its middle and crop it, apply, send', async ({ context, yoda, app, openPopup, connect, tabIdOf, frame }) => {
  await connect()
  const page = await context.newPage()
  await page.goto(app.url)
  const tabId = await tabIdOf(app.url)
  const popup = await openPopup(tabId)
  await expect(popup.getByTestId('action-record')).toBeEnabled()
  const closed = popup.waitForEvent('close')
  await popup.getByTestId('action-record').click()
  await Promise.race([closed, expect(popup.getByTestId('popup-error')).toHaveCount(0, { timeout: 15_000 }).then(() => closed)])
  await page.bringToFront()
  for (let i = 0; i < 10; i++) {
    await page.click('#fail')
    await page.waitForTimeout(500)
  }
  const again = await openPopup(tabId)
  const editorP = context.waitForEvent('page')
  await again.getByTestId('action-stop').click()
  const editor = await editorP
  await editor.bringToFront()
  await editor.setViewportSize({ width: 1280, height: 900 })
  const shot = async (name: string) => {
    if (!process.env.SHOTS) return
    await editor.waitForTimeout(400)
    await editor.screenshot({ path: `${process.env.SHOTS}/${name}.png` })
  }

  // 1. The edit panel: the whole clip and frame to start with.
  await expect(editor.getByTestId('video-edit')).toBeVisible()
  await expect(editor.getByTestId('video-crop-label')).toHaveText('ทั้งภาพ')
  const src = await editor.getByTestId('editor-video').evaluate((v: HTMLVideoElement) => ({ w: v.videoWidth, h: v.videoHeight }))

  await expect(editor.getByTestId('video-time')).not.toContainText('/ 0.0')
  // 2. Trim with the keyboard: the start handle 1 s later, the end handle 1 s earlier.
  const thumbs = editor.getByTestId('video-trim-range').locator('.v-slider-thumb')
  await thumbs.nth(0).focus()
  for (let i = 0; i < 10; i++) await editor.keyboard.press('ArrowRight')
  await thumbs.nth(1).focus()
  for (let i = 0; i < 10; i++) await editor.keyboard.press('ArrowLeft')
  const label = (await editor.getByTestId('video-trim-label').textContent())!
  const [from, to] = label.match(/[\d.]+/g)!.map(Number) as [number, number]
  expect(from).toBeCloseTo(1, 1)
  expect(to).toBeGreaterThan(from + 2)

  // 3. Crop: drag the middle of the frame, then move it right with the arrow keys.
  await editor.getByTestId('video-tool-crop').click()
  const box = (await editor.getByTestId('video-overlay').boundingBox())!
  await editor.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2)
  await editor.mouse.down()
  await editor.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.7, { steps: 8 })
  await editor.mouse.up()
  const cropBox = editor.getByTestId('video-crop-box')
  await expect(cropBox).toBeVisible()
  const rect = async () => (await cropBox.getAttribute('data-rect'))!.split(',').map(Number) as [number, number, number, number]
  const [x0, , w0] = await rect()
  await cropBox.focus()
  await editor.keyboard.press('ArrowRight')
  const [x1, y1, w1, h1] = await rect()
  expect(x1).toBeGreaterThan(x0)
  expect(w1).toBe(w0)
  expect(w1 % 2).toBe(0)
  await expect(editor.getByTestId('video-crop-label')).toContainText(`${w1}×${h1}`)
  await expect(editor.getByTestId('video-result')).toContainText(`${w1}×${h1}`)
  await expect(editor.getByTestId('video-result')).toContainText(`${(to - from).toFixed(1)} วินาที`)
  await frame(editor, 3)
  await shot('video-edit-before-apply')

  // Unapplied trim and crop block Send, like an unapplied mosaic.
  await editor.getByTestId('report-title').locator('input').fill('วิดีโอ: ตัดช่วงและครอบภาพ')
  await editor.getByTestId('review-confirm').locator('input').check()
  await expect(editor.getByTestId('video-pending')).toBeVisible()
  await expect(editor.getByTestId('report-mosaic-pending')).toBeVisible()
  await expect(editor.getByTestId('report-send')).toBeDisabled()

  // 4. Apply: re-encoded, trimmed and cropped.
  await editor.getByTestId('video-apply').click()
  await expect(editor.getByTestId('video-edited')).toBeVisible({ timeout: 90_000 })
  await expect(editor.getByTestId('video-crop-label')).toHaveText('ทั้งภาพ')
  await frame(editor, 3)
  await shot('video-edit-applied')
  await expect(editor.getByTestId('report-send')).toBeEnabled()
  await editor.getByTestId('report-send').click()
  await expect(editor.getByTestId('report-sent')).toBeVisible()

  // 5. What Yoda received: the crop's size, the trim's length.
  const [got] = yoda.reports
  const video = got!.files.find((f) => f.name === '01-video.webm')!
  const out = await editor.evaluate(async (b64) => {
    const v = document.createElement('video')
    v.muted = true
    v.src = URL.createObjectURL(await (await fetch(`data:video/webm;base64,${b64}`)).blob())
    await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }))
    if (!Number.isFinite(v.duration)) {
      v.currentTime = 1e9
      await new Promise((r) => v.addEventListener('durationchange', r, { once: true }))
    }
    return { w: v.videoWidth, h: v.videoHeight, duration: v.duration }
  }, video.bytes.toString('base64'))
  expect(out).toMatchObject({ w: w1, h: h1 })
  expect(Math.abs(out.duration - (to - from))).toBeLessThan(0.15)
  await expect(editor.getByTestId('video-edited')).toContainText(`${(to - from).toFixed(1)} วินาที`)
  // Only a trim and a crop: no mosaic is said to be burned in.
  await expect(editor.getByTestId('video-applied')).toHaveCount(0)
  expect(src.w).toBeGreaterThan(w1)
  expect(y1).toBeGreaterThan(0)
})
