import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
test('home shows the shop name', async ({ app, screen }) => {
  await app.open('/');
  await expect(screen.getByRole('heading', { level: 1 })).toHaveText('Acme Shop');
});
