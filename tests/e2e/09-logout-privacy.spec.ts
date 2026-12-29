import { test, expect } from '@playwright/test';
import { login, openMenu } from './helpers';

/** Golden flow 9 (issue #24): logout wipes local user data — the next user never sees it. */
test('logout clears cards and IndexedDB so offline cannot resurrect them for the next user', async ({
	page,
	context
}) => {
	const idbCounts = () =>
		new Promise<{ cards: number; queue: number }>((resolve, reject) => {
			const req = indexedDB.open('loyalfamily');
			req.onsuccess = () => {
				const db = req.result;
				const tx = db.transaction(['cards', 'queue'], 'readonly');
				const cards = tx.objectStore('cards').count();
				const queue = tx.objectStore('queue').count();
				tx.oncomplete = () => resolve({ cards: cards.result, queue: queue.result });
				tx.onerror = () => reject(tx.error);
			};
			req.onerror = () => reject(req.error);
		});

	await login(page, 'papa', 'pass12345');

	// papa's cards render and are mirrored into IndexedDB (cache writes are fire-and-forget)
	await expect(page.locator('.tile').first()).toBeVisible();
	await expect
		.poll(async () => (await page.evaluate(idbCounts)).cards, { timeout: 5_000 })
		.toBeGreaterThan(0);

	// logout from the menu
	await openMenu(page);
	await page.getByRole('button', { name: 'Sign out' }).click();

	// server goes down: the app must not resurrect papa's cards for the next visitor
	await context.setOffline(true);
	await page.reload();

	// no session mirror → logged-out home, empty grid (scoped to main: the nav has its own link)
	await expect(page.getByRole('main').getByRole('link', { name: 'Sign in' })).toBeVisible();
	await expect(page.locator('.tile')).toHaveCount(0);

	// and nothing is left in IndexedDB to leak
	expect(await page.evaluate(idbCounts)).toEqual({ cards: 0, queue: 0 });
});