import { browser, $, expect } from '@wdio/globals'

describe('Home page', () => {
  it('shows the shop name', async () => {
    await browser.url('/')
    await expect($('h1')).toHaveText('Acme Shop')
  })
})
