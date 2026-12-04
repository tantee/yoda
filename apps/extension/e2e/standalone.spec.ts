import { strFromU8, unzipSync } from 'fflate'
import { readFileSync } from 'node:fs'
import { expect, test } from './fixtures'
import { LAB } from './stub-yoda'

/** Standalone mode: no Yoda, no profile. Capture, mosaic, save in the browser, export a .zip, then send to Yoda later. */
test('standalone: capture without Yoda, save, export, then send to Yoda once connected', async ({ context, yoda, app, openPopup, connect, tabIdOf, extensionId, frame }) => {
  // 1. The app, the popup with no Yoda connected: two first-class choices.
  const page = await context.newPage()
  await page.goto(app.url)
  const tabId = await tabIdOf(app.url)
  const popup = await openPopup(tabId)
  await expect(popup.getByTestId('popup-empty')).toBeVisible()
  await expect(popup.getByTestId('popup-standalone')).toContainText('ใช้งานแบบไม่เชื่อม Yoda')
  await frame(popup, 2)
  // SHOTS=<dir>: the screenshots for the PR.
  const shot = async (p: typeof popup, name: string) => {
    if (!process.env.SHOTS) return
    await p.waitForTimeout(500)
    await p.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true })
  }
  await popup.setViewportSize({ width: 380, height: 460 })
  await shot(popup, 'standalone-popup-choice')
  await popup.getByTestId('popup-standalone').click()
  await expect(popup.getByTestId('popup-local')).toBeVisible()
  await expect(popup.getByTestId('popup-project')).toHaveCount(0)
  // Video works without Yoda on a page not known to be production.
  await expect(popup.getByTestId('action-record')).toBeEnabled()
  await expect(popup.getByTestId('action-buffer-arm')).toBeEnabled()
  await popup.getByTestId('action-arm').click()
  await expect(popup.getByTestId('popup-capture')).toContainText(/log/)
  await popup.setViewportSize({ width: 380, height: 640 })
  await shot(popup, 'standalone-popup')
  await frame(popup, 2)
  await page.bringToFront()
  await page.click('#fail')
  await page.waitForTimeout(1200)

  // 2. Screenshot: the editor opens in standalone mode, with no project to pick.
  const editorP = context.waitForEvent('page')
  await popup.getByTestId('action-screenshot').click()
  const editor = await editorP
  const canvas = editor.getByTestId('editor-canvas')
  await expect(canvas).toBeVisible()
  await expect(editor.getByTestId('report-standalone')).toBeVisible()
  await expect(editor.getByTestId('report-project')).toHaveCount(0)
  await expect(editor.getByTestId('review-mock')).toBeVisible()
  // The URL is shared outside Yoda: its query string is left out unless the tester turns it on.
  await expect(editor.getByTestId('report-include-query').locator('input')).not.toBeChecked()

  // 3. Mosaic over the patient band, the form, the mock-data check.
  const natural = await canvas.evaluate((c: HTMLCanvasElement) => c.width)
  const at = async (x: number, y: number) => {
    const box = (await canvas.boundingBox())!
    const s = box.width / natural
    return [box.x + x * s, box.y + y * s] as const
  }
  await editor.getByTestId('tool-mosaic').click()
  await editor.mouse.move(...(await at(40, 80)))
  await editor.mouse.down()
  await editor.mouse.move(...(await at(640, 176)), { steps: 6 })
  await editor.mouse.up()
  await editor.getByTestId('report-title').locator('input').fill('เลื่อนคิวแล้วขึ้น Error 500')
  await editor.getByTestId('report-step-0').locator('input').fill('กดเลื่อนคิว')
  await editor.getByTestId('report-expected').locator('textarea:not([readonly])').fill('เลื่อนคิวสำเร็จ')
  await editor.getByTestId('report-actual').locator('textarea:not([readonly])').fill('Error 500')
  await expect(editor.getByTestId('report-save-local')).toBeDisabled()
  await editor.getByTestId('review-confirm').locator('input').check()
  await frame(editor, 3)
  await shot(editor, 'standalone-editor')

  // 4. Save: the tab becomes the saved report, with what is included and the exports.
  await editor.getByTestId('report-save-local').click()
  await expect(editor).toHaveURL(/src\/reports\/index\.html\?id=/)
  const reports = editor
  await expect(reports.getByTestId('report-detail-title')).toHaveText('เลื่อนคิวแล้วขึ้น Error 500')
  await expect(reports.getByTestId('reports-item')).toHaveCount(1)
  await expect(reports.getByTestId('report-file-screenshot')).toBeVisible()
  await expect(reports.getByTestId('report-file-console')).toContainText('ปิดบังข้อมูลลับแล้ว')
  await expect(reports.getByTestId('export-gitlab-open')).toBeDisabled()
  await expect(reports.getByTestId('export-line-text')).toContainText('🐞 [มาก] เลื่อนคิวแล้วขึ้น Error 500')
  await expect(reports.getByTestId('export-yoda')).toContainText('เชื่อมต่อ Yoda')
  await frame(reports, 3)
  await shot(reports, 'standalone-saved-reports')

  // The draft (the unredacted capture) is gone once saved.
  const count = (db: string) =>
    reports.evaluate(
      (name) =>
        new Promise<number>((res, rej) => {
          const open = indexedDB.open(name)
          open.onerror = () => rej(open.error)
          open.onsuccess = () => {
            const d = open.result
            const req = d.transaction(d.objectStoreNames[0]!).objectStore(d.objectStoreNames[0]!).count()
            req.onsuccess = () => res(req.result)
          }
        }),
      db,
    )
  expect(await count('yoda-drafts')).toBe(0)
  expect(await count('yoda-reports')).toBe(1)

  // 5. Untick the network log, download the zip.
  await reports.getByTestId('report-include-network.json').locator('input').uncheck()
  const download = reports.waitForEvent('download')
  await reports.getByTestId('export-zip').click()
  const zipPath = await (await download).path()
  const zip = unzipSync(new Uint8Array(readFileSync(zipPath)))
  const names = Object.keys(zip).filter((k) => !k.endsWith('/')).sort()
  expect(names).toEqual(['files/01-screenshot.png', 'files/console.json', 'report.json', 'report.md'])
  const md = strFromU8(zip['report.md']!)
  expect(md).toContain('# เลื่อนคิวแล้วขึ้น Error 500')
  expect(md).toContain('1. กดเลื่อนคิว')
  expect(md).toContain(`| หน้าเว็บ | \`${app.url}/\` |`)
  expect(md).toContain('![01-screenshot.png](files/01-screenshot.png)')
  const json = JSON.parse(strFromU8(zip['report.json']!)) as { client: { extensionVersion: string }; page: { url: string } }
  expect(json.client.extensionVersion).toMatch(/^\d+\.\d+\.\d+/)

  // 6. Later: connect a Yoda, map the page to a project, and send the saved report as a defect.
  yoda.rules = [{ pattern: `${app.url}/*`, projectId: LAB, environment: 'uat', production: false, source: 'app_url', build: null }]
  const options = await connect()
  await options.goto(`chrome-extension://${extensionId}/src/options/index.html#standalone`)
  await options.getByTestId('options-gitlab-url').locator('input').fill('https://gitlab.example.org/qa/opd-app')
  await options.getByTestId('options-gitlab-use-token').locator('input').check()
  await expect(options.getByTestId('options-gitlab-token-warning')).toBeVisible()
  await options.getByTestId('options-gitlab-use-token').locator('input').uncheck()
  await options.getByTestId('options-gitlab-save').click()
  await expect(options.getByTestId('options-gitlab-saved')).toBeVisible()
  if (process.env.SHOTS) await options.getByTestId('options-standalone').screenshot({ path: `${process.env.SHOTS}/standalone-options.png` })
  await options.close()
  await reports.reload()
  await expect(reports.getByTestId('export-yoda-send')).toBeVisible()
  await expect(reports.getByTestId('export-yoda-project')).toContainText('ระบบแล็บ')
  // The GitLab project from the options: "Open new issue" is offered with the prefilled link.
  await expect(reports.getByTestId('export-gitlab-open')).toBeEnabled()
  await expect(reports.getByTestId('export-gitlab')).toContainText('qa/opd-app')
  await expect(reports.getByTestId('export-gitlab-api')).toHaveCount(0)
  // The ticks are per view: untick the network log again for this send.
  await reports.getByTestId('report-include-network.json').locator('input').uncheck()
  await frame(reports, 2)
  await reports.getByTestId('export-yoda-send').click()
  await expect(reports.getByTestId('reports-sent-chip')).toBeVisible()
  await expect(reports.getByTestId('report-sent-link')).toHaveAttribute('href', /\/work-items\//)
  await frame(reports, 3)
  await shot(reports, 'standalone-sent-to-yoda')
  expect(yoda.reports).toHaveLength(1)
  const [got] = yoda.reports
  expect(got!.report).toMatchObject({ projectId: LAB, title: 'เลื่อนคิวแล้วขึ้น Error 500', steps: ['กดเลื่อนคิว'] })
  // The unticked network log stays behind; the console log went redacted.
  expect(got!.files.map((f) => f.name).sort()).toEqual(['01-screenshot.png', 'console.json'])

  // 7. Delete all.
  await reports.getByTestId('reports-delete-all').click()
  await reports.getByTestId('reports-delete-confirm').click()
  await expect(reports.getByTestId('reports-empty')).toBeVisible()
  expect(extensionId).toBeTruthy()
})
