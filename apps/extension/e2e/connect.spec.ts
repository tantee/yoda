import { test, expect } from './fixtures'

// The 1.31.1 report: Connect showed "connection cancelled" at once, with no window. Chrome closes the auth flow when
// a page in it answers 4xx (there, Keycloak refusing the sign-in redirect); the options page now says so, and a
// refusal Yoda names comes back as its own message.
test.describe('connect failures say what happened', () => {
  for (const [mode, text] of [
    ['error_page', /answered with an error.*Authorization page could not be loaded/],
    ['refuse_not_allowed', /does not allow this extension \(ID [a-p]{32}\)/],
  ] as const) {
    test(mode, async ({ context, extensionId, yoda }) => {
      yoda.connectMode = mode
      const options = await context.newPage()
      await options.goto(`chrome-extension://${extensionId}/src/options/index.html`)
      await options.evaluate(() => chrome.storage.local.set({ locale: 'en' }))
      await options.reload()
      await options.getByTestId('connect-url').locator('input').fill(yoda.url)
      await options.getByTestId('connect-submit').click()
      await expect(options.getByText(text)).toBeVisible()
      await expect(options.getByText('Connection cancelled')).toHaveCount(0)
    })
  }
})
