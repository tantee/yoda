import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from './fixtures'

// The Chrome Web Store / Edge Add-ons screenshots in docs/store/images (1280x800), from the real extension against the
// stub Yoda and the synthetic app under test. Opt-in: STORE_SHOTS=1 pnpm --filter @yoda/extension e2e store-shots
// (after build:e2e); skipped otherwise.
test.skip(!process.env.STORE_SHOTS, 'STORE_SHOTS=1 writes the store screenshots')

const out = fileURLToPath(new URL('../../../docs/store/images', import.meta.url))
const SIZE = { width: 1280, height: 800 }

test('store screenshots', async ({ context, app, openPopup, connect, tabIdOf }) => {
  mkdirSync(out, { recursive: true })
  const options = await connect()

  // 1. The popup over the app under test, composed on one 1280x800 canvas.
  const page = await context.newPage()
  await page.setViewportSize(SIZE)
  await page.goto(app.url)
  const tabId = await tabIdOf(app.url)
  const popup = await openPopup(tabId)
  await popup.setViewportSize({ width: 380, height: 450 })
  await expect(popup.getByTestId('action-screenshot')).toBeEnabled()
  await popup.getByTestId('action-arm').click()
  await expect(popup.getByTestId('popup-capture')).toContainText(/log/)
  await popup.waitForTimeout(400)
  const popupPng = (await popup.locator('body').screenshot()).toString('base64')
  await page.bringToFront()
  await page.click('#fail')
  await page.waitForTimeout(800)
  const appPng = (await page.screenshot()).toString('base64')
  const compose = await context.newPage()
  await compose.setViewportSize(SIZE)
  await compose.setContent(`<!doctype html><body style="margin:0;width:1280px;height:800px;position:relative;overflow:hidden">
    <img src="data:image/png;base64,${appPng}" style="position:absolute;inset:0;width:1280px;height:800px">
    <img src="data:image/png;base64,${popupPng}" style="position:absolute;top:8px;right:16px;border-radius:8px;box-shadow:0 8px 28px rgba(11,37,69,.35)">
  </body>`)
  await compose.waitForTimeout(300)
  writeFileSync(join(out, 'screenshot-1-popup.png'), await compose.screenshot())
  await compose.close()
  // The capture is of the active tab: the app again.
  await page.bringToFront()

  // 2. The editor: mosaic over the (synthetic) patient band, an arrow and a step number, the form filled in.
  const editorP = context.waitForEvent('page')
  await popup.getByTestId('action-screenshot').click()
  const editor = await editorP
  await editor.setViewportSize(SIZE)
  const canvas = editor.getByTestId('editor-canvas')
  await expect(canvas).toBeVisible()
  await expect(editor.getByTestId('report-project')).toContainText('ระบบนัดหมาย OPD')
  const natural = await canvas.evaluate((c: HTMLCanvasElement) => c.width)
  const at = async (x: number, y: number) => {
    const box = (await canvas.boundingBox())!
    const s = box.width / natural
    return [box.x + x * s, box.y + y * s] as const
  }
  const drag = async (from: [number, number], to: [number, number]) => {
    await editor.mouse.move(...(await at(...from)))
    await editor.mouse.down()
    await editor.mouse.move(...(await at(...to)), { steps: 6 })
    await editor.mouse.up()
  }
  await editor.getByTestId('tool-mosaic').click()
  await drag([40, 80], [640, 176])
  await editor.getByTestId('tool-arrow').click()
  await drag([420, 330], [240, 250])
  await editor.getByTestId('tool-step').click()
  await editor.mouse.click(...(await at(220, 240)))
  await editor.getByTestId('report-title').locator('input').fill('เลื่อนคิวแล้วขึ้น Error 500')
  await editor.getByTestId('report-step-0').locator('input').fill('กดปุ่ม "เลื่อนคิว"')
  await editor.getByTestId('report-actual').locator('textarea:not([readonly])').fill('ขึ้น Error 500 คิวไม่ถูกเลื่อน')
  await editor.waitForTimeout(500)
  writeFileSync(join(out, 'screenshot-2-editor.png'), await editor.screenshot())

  // 3. Settings: the connected Yoda.
  await options.setViewportSize(SIZE)
  await options.bringToFront()
  await options.reload()
  await expect(options.getByTestId('profile-row')).toContainText('Yoda ทดสอบ')
  // The e2e build's own <all_urls> grant (a release build never has it) stays out of the picture.
  await options.evaluate(() => {
    for (const el of document.querySelectorAll('body *'))
      if (el.childElementCount === 0 && el.textContent?.trim() === '<all_urls>') (el.closest('.v-card, section, .card') as HTMLElement | null)?.style.setProperty('visibility', 'hidden')
  })
  await options.waitForTimeout(400)
  writeFileSync(join(out, 'screenshot-3-settings.png'), await options.screenshot())
})
