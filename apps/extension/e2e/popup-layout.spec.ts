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
