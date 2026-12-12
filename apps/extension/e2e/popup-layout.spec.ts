import { expect, test } from './fixtures'

/** The popup's action buttons fit at its width, in Thai and English: no label spills out of its button. */
for (const lang of ['th', 'en'] as const) {
  test(`popup buttons fit (${lang})`, async ({ context, app, openPopup, tabIdOf }) => {
    const page = await context.newPage()
    await page.goto(app.url)
    const popup = await openPopup(await tabIdOf(app.url))
    await popup.setViewportSize({ width: 360, height: 620 })
    await popup.getByTestId(`lang-${lang}`).click()
    await popup.getByTestId('popup-standalone').click()
    await expect(popup.getByTestId('action-record')).toBeVisible()
    if (process.env.SHOTS) {
      await popup.waitForTimeout(500)
      await popup.screenshot({ path: `${process.env.SHOTS}/popup-${lang}.png` })
    }
    // Every button's content stays inside the button.
    const spill = await popup.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.popup__actions .v-btn')].flatMap((b) => {
        const box = b.getBoundingClientRect()
        const c = (b.querySelector('.v-btn__content') as HTMLElement).getBoundingClientRect()
        return c.left < box.left - 0.5 || c.right > box.right + 0.5 || c.top < box.top - 0.5 || c.bottom > box.bottom + 0.5 ? [b.innerText.trim()] : []
      }),
    )
    expect(spill).toEqual([])
    // One height per row of the grid.
    const heights = await popup.evaluate(() => [...document.querySelectorAll<HTMLElement>('.popup__actions .v-btn:not(.popup__wide)')].map((b) => Math.round(b.getBoundingClientRect().height)))
    expect(new Set(heights).size).toBe(1)
  })
}

/** The header menu shows the installed version; "Check for updates" on this unpacked build says updates come from the store. */
for (const lang of ['th', 'en'] as const) {
  test(`popup menu: version and update check (${lang})`, async ({ context, app, openPopup, tabIdOf }) => {
    const page = await context.newPage()
    await page.goto(app.url)
    const popup = await openPopup(await tabIdOf(app.url))
    await popup.getByTestId(`lang-${lang}`).click()
    await popup.getByTestId('popup-menu').click()
    const version = await popup.evaluate(() => chrome.runtime.getManifest().version_name)
    await expect(popup.getByTestId('popup-version')).toContainText(version!)
    await expect(popup.getByTestId('popup-version')).toContainText(lang === 'th' ? 'Yoda เทสเตอร์' : 'Yoda Tester')
    // The browser says this build is loaded unpacked (no management permission is needed for getSelf).
    expect(await popup.evaluate(async () => (await chrome.management.getSelf()).installType)).toBe('development')
    await popup.getByTestId('popup-check-update').click()
    await expect(popup.getByTestId('popup-update-not-store')).toContainText('Chrome Web Store')
    await expect(popup.getByTestId('popup-update-reload')).toHaveCount(0)
    if (process.env.SHOTS) await popup.screenshot({ path: `${process.env.SHOTS}/popup-update-${lang}.png` })
  })
}
