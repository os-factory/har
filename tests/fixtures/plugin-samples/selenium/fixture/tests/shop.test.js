// Selenium tests of the sample app at BASE_URL, in headless Chrome.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { Builder, By } = require('selenium-webdriver');
const chrome = require('selenium-webdriver/chrome');

let driver;
before(async () => {
  const options = new chrome.Options().addArguments('--headless=new', '--no-sandbox', '--disable-dev-shm-usage');
  driver = await new Builder().forBrowser('chrome').setChromeOptions(options).build();
});
after(async () => { if (driver) await driver.quit(); });

test('home page shows the shop name', async () => {
  await driver.get(`${process.env.BASE_URL}/`);
  assert.strictEqual(await driver.findElement(By.css('h1')).getText(), 'Acme Shop');
});

test('sign-in link opens the sign-in form', async () => {
  await driver.get(`${process.env.BASE_URL}/`);
  await driver.findElement(By.id('sign-in')).click();
  assert.strictEqual(await driver.getTitle(), 'Sign in · Acme Shop');
  assert.ok(await driver.findElement(By.id('email')).isDisplayed());
});
