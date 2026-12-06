import { expect, type Locator, type Page } from '@playwright/test';

import { BasePage } from './base-page';

/**
 * 申請管理ページのPage Object
 *
 * ステータス絞り込みはタブから Select（ArkUI）へリデザイン済み。
 */
export class ApplicationsPage extends BasePage {
  /** ステータスフィルターの Select トリガー */
  readonly filterTrigger: Locator;

  constructor(page: Page) {
    super(page);
    this.filterTrigger = page.getByRole('combobox', {
      name: 'ステータスでフィルター',
    });
  }

  /** 申請管理ページに遷移 */
  async goto(sessionId: string) {
    await this.navigate(`/sessions/${sessionId}/applications`);
  }

  /** フィルター Select を開く */
  async openFilter() {
    await this.filterTrigger.click();
    await expect(this.filterTrigger).toHaveAttribute('aria-expanded', 'true');
  }

  /** ラベルからフィルターの選択肢ロケータを取得 */
  filterOption(label: string): Locator {
    return this.page
      .getByRole('listbox')
      .getByRole('option', { name: label, exact: true });
  }

  /** フィルターを選択（trigger を開いて option をクリック） */
  async selectFilter(label: string) {
    await this.openFilter();
    await this.filterOption(label).click();
  }
}
