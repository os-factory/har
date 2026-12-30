import { browser, $, expect } from '@wdio/globals'

describe('Sign in', () => {
  it('opens the sign-in form from the home page', async () => {
    await browser.url('/')
    await $('#sign-in').click()
    await expect(browser).toHaveTitle('Sign in · Acme Shop')
    await expect($('#email')).toBeDisplayed()
  })
})
