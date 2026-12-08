import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

for (const fixed of [false, true]) {
  test(`accessible ${fixed ? 'fixed' : 'inline'} playlist supports keyboard selection`, async ({
    page,
  }) => {
    await page.goto('/');
    await page.addScriptTag({ url: '/APlayer.min.js' });
    await page.evaluate((fixed) => {
      window.player = new window.APlayer({
        container: document.querySelector<HTMLElement>('#player')!,
        fixed,
        preload: 'none',
        audio: [
          { name: 'Overture', artist: 'Quartet', url: '/native-fallback.wav' },
          { name: 'Finale', artist: 'Quartet', url: '/native-fallback.wav' },
        ],
      });
    }, fixed);
    const root = page.locator('#player');
    const menu = root.getByRole('button', { name: 'Playlist' });
    if (fixed) {
      await root.getByRole('button', { name: 'Toggle compact player' }).press('Enter');
      await expect(menu).toHaveAttribute('aria-expanded', 'false');
      await menu.press('Enter');
    }
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    const first = root.getByRole('button', { name: 'Overture — Quartet' });
    const last = root.getByRole('button', { name: 'Finale — Quartet' });
    await expect(first).toHaveAttribute('aria-current', 'true');
    await first.press('End');
    await expect(last).toBeFocused();
    await expect(first).toHaveAttribute('aria-current', 'true');
    await last.press('Space');
    await expect(last).toHaveAttribute('aria-current', 'true');
    await expect(first).not.toHaveAttribute('aria-current');
    await expect(root.locator('.aplayer-title')).toHaveText('Finale');
    await last.press('ArrowUp');
    await expect(first).toBeFocused();
    const report = await new AxeBuilder({ page })
      .include('#player')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(
      report.violations.map(({ id, nodes }) => ({ id, targets: nodes.map((n) => n.target) })),
    ).toEqual([]);
    await menu.press('Enter');
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(root.getByRole('button', { name: 'Finale — Quartet' })).toHaveCount(0);
  });
}
