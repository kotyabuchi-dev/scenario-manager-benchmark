import { expect, test } from '@playwright/test';

import { SessionsPage } from '../pages/sessions-page';

/**
 * セッション公開卓のE2Eテスト
 */
test.describe('セッション公開卓', () => {
  let sessionsPage: SessionsPage;

  test.beforeEach(async ({ page }) => {
    sessionsPage = new SessionsPage(page);
    await sessionsPage.goto();
  });

  test(
    'セッション一覧ページが表示される',
    {
      tag: [
        '@case:legacy-public-sessions-overview',
        '@variant:default',
        '@binding:main',
      ],
    },
    async ({ page }) => {
      await expect(page).toHaveTitle(/セッション/);
      // 公開卓タブと件数表示を確認してからカードの有無を確認する。
      await expect(sessionsPage.resultCount).toBeVisible();
      await expect(sessionsPage.publicTabButton).toBeVisible();
      const countText = await sessionsPage.resultCount.textContent();
      const isZero = countText?.startsWith('0件');

      if (isZero) {
        await expect(
          page.getByText('条件に一致するセッションが見つかりませんでした'),
        ).toBeVisible();
      } else {
        await expect(sessionsPage.sessionCards.first()).toBeVisible();
      }
    },
  );

  test('ソートを変更するとURLに反映される', async ({ page }) => {
    await sessionsPage.selectSort('新着順');
    await expect(page).toHaveURL(/publicSort=created_desc/);
  });
});
