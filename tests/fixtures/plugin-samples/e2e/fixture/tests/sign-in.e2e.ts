import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
test.describe('Sign in', () => {
  test('opens the sign-in form from the home page', async ({ app, screen }) => {
    await app.open('/');
    await screen.getByRole('link', { name: 'Sign in' }).click();
    await expect(screen.getByRole('heading', { level: 1 })).toHaveText('Sign in');
  });
});
