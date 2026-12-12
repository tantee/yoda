import { expect, test } from './fixtures'

/**
 * Check for updates (1.78): before the popup reloads the extension it asks each open editor. An editor that says "not
 * sending" holds Send and Save until the reload (ten seconds if none comes); one whose Send has just started says so
 * at once, in the same task as the click (no watcher a tick late).
 */
test('editor: held for the update reload, and a send just started counts', async ({ context, yoda, app, openPopup, connect, tabIdOf }) => {
  await connect()
  const page = await context.newPage()
  await page.goto(app.url)
  const popup = await openPopup(await tabIdOf(app.url))
  await expect(popup.getByTestId('action-screenshot')).toBeEnabled()
  const editorP = context.waitForEvent('page')
  await popup.getByTestId('action-screenshot').click()
  const editor = await editorP
  await expect(editor.getByTestId('editor-canvas')).toBeVisible()
  await expect(editor.getByTestId('report-project')).toBeVisible()
  await editor.getByTestId('report-title').locator('input').fill('Update reload')
  await editor.getByTestId('review-confirm').locator('input').check()
  const send = editor.getByTestId('report-send')
  const save = editor.getByTestId('report-save-local')
  await expect(send).toBeEnabled()

  type Answer = { draftId: string | null; sending: boolean }
  const ask = () => editor.evaluate(() => (window as unknown as { __yodaBeforeReload: () => Promise<Answer> }).__yodaBeforeReload())
  const answer = await ask()
  expect(answer.sending).toBe(false)
  expect(answer.draftId).toBeTruthy()
  await expect(send).toBeDisabled()
  await expect(save).toBeDisabled()
  // No reload came: the hold ends by itself.
  await expect(send).toBeEnabled({ timeout: 15_000 })
  await expect(save).toBeEnabled()

  // Send clicked and the question asked in one task: the editor already counts as sending.
  const racing = await editor.evaluate(() => {
    ;(document.querySelector('[data-testid="report-send"]') as HTMLButtonElement).click()
    return (window as unknown as { __yodaBeforeReload: () => Promise<Answer> }).__yodaBeforeReload()
  })
  expect(racing).toEqual({ draftId: null, sending: true })
  await expect(editor.getByTestId('report-sent')).toBeVisible()
  expect(yoda.reports).toHaveLength(1)
})
