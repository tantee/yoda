import { expect, test } from './fixtures'

/** 1.38: several screenshots in one report, added from the editor through the popup, captioned, reordered, sent. */
test('add a second capture to the open report, caption and reorder them, send', async ({ context, yoda, app, openPopup, connect, tabIdOf, frame }) => {
  await connect()
  const page = await context.newPage()
  await page.goto(app.url)
  const tabId = await tabIdOf(app.url)

  // 1. The first screenshot opens the editor.
  const popup = await openPopup(tabId)
  await expect(popup.getByTestId('action-screenshot')).toBeEnabled()
  const editorP = context.waitForEvent('page')
  await popup.getByTestId('action-screenshot').click()
  const editor = await editorP
  await expect(editor.getByTestId('editor-canvas')).toBeVisible()
  await expect(editor.getByTestId('capture-0')).toBeVisible()
  await editor.getByTestId('capture-caption').locator('input').fill('หน้าแรกก่อนกด')
  await popup.close()

  // 2. "Add screenshot/video": choose a region; the editor waits and sends the tester to the page.
  await editor.getByTestId('capture-add').click()
  await expect(editor.getByTestId('editor-add-dialog')).toBeVisible()
  if (process.env.SHOTS) await editor.screenshot({ path: `${process.env.SHOTS}/editor-add-dialog.png` })
  await editor.getByTestId('editor-add-region').click()
  await expect(editor.getByTestId('editor-add-waiting')).toBeVisible()

  // 3. The popup on the page offers the open report, preselected, with the region button picked out.
  await page.bringToFront()
  await page.click('#fail')
  const again = await openPopup(tabId)
  await expect(again.getByTestId('popup-target')).toBeVisible()
  await expect(again.getByTestId('popup-adding')).toBeVisible()
  await expect(again.getByTestId('action-text')).toHaveCount(0)
  if (process.env.SHOTS) {
    await again.setViewportSize({ width: 360, height: 640 })
    await again.waitForTimeout(300)
    await again.screenshot({ path: `${process.env.SHOTS}/popup-add-to-report.png` })
  }
  await again.getByTestId('action-region').click()

  // 4. The editor shows the second capture, selected, with the crop tool.
  await expect(editor.getByTestId('capture-1')).toBeVisible()
  await expect(editor.getByTestId('editor-add-waiting')).toHaveCount(0)
  await expect(editor.getByTestId('capture-select-1')).toHaveAttribute('aria-pressed', 'true')
  await expect(editor.getByTestId('capture-page')).toContainText('นัดหมายผู้ป่วยนอก')
  await editor.getByTestId('capture-caption').locator('input').fill('ข้อความ Error หลังกด')
  await frame(editor, 2)

  // 5. Move it first with the keyboard (Alt+Left): the numbers follow, and the move is read out.
  await editor.getByTestId('capture-select-1').focus()
  await editor.keyboard.press('Alt+ArrowLeft')
  await expect(editor.getByTestId('capture-announce')).not.toBeEmpty()
  await expect(editor.getByTestId('capture-0')).toContainText('ข้อความ Error หลังกด')
  await expect(editor.getByTestId('capture-1')).toContainText('หน้าแรกก่อนกด')

  // The review lists each capture with its own tick and the space left.
  await expect(editor.getByTestId('review-capture')).toHaveCount(2)
  await expect(editor.getByTestId('review-space')).toContainText('2 จาก 20')
  if (process.env.SHOTS) {
    await editor.waitForTimeout(300)
    await editor.screenshot({ path: `${process.env.SHOTS}/editor-captures.png` })
    await editor.setViewportSize({ width: 820, height: 900 })
    await editor.waitForTimeout(300)
    await editor.screenshot({ path: `${process.env.SHOTS}/editor-captures-narrow.png`, fullPage: true })
  }
  // Nothing in the editor spills sideways at a narrow width.
  await editor.setViewportSize({ width: 820, height: 900 })
  expect(await editor.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)

  // 6. Send.
  await editor.getByTestId('report-title').locator('input').fill('กดเลื่อนคิวแล้วขึ้น Error 500')
  await editor.getByTestId('report-actual').locator('textarea:not([readonly])').fill('Error 500')
  await editor.getByTestId('review-confirm').locator('input').check()
  await editor.getByTestId('report-send').click()
  await expect(editor.getByTestId('report-sent')).toBeVisible()

  // Yoda got both, in the new order, each with its caption and page.
  const [got] = yoda.reports
  const media = got!.report.attachments.filter((a) => a.role === 'screenshot')
  expect(media.map((a) => [a.name, a.capture?.index, a.capture?.caption])).toEqual([
    ['01-screenshot.png', 0, 'ข้อความ Error หลังกด'],
    ['02-screenshot.png', 1, 'หน้าแรกก่อนกด'],
  ])
  expect(media[0]!.capture!.page?.url).toContain('localhost')
  expect(got!.files.filter((f) => f.name.endsWith('.png'))).toHaveLength(2)
})
