import { describe, expect, it } from 'vitest';
import { checkHuntReadiness, type ReadinessProduct } from '../../src/dashboard/lib/treasureHuntReadiness';

const now = new Date('2026-12-10T10:00:00Z');
const product = (id: string, over: Partial<ReadinessProduct> = {}): ReadinessProduct => ({
  id, name: `Product ${id}`, status: 'published', manage_stock: true, stock_quantity: 3, stock_status: 'instock', ...over,
});
const base = {
  startDate: '2026-12-11T10:00:00Z',
  endDate: '2026-12-12T10:00:00Z',
  treasures: [{ productId: 'a', clueText: 'I keep you cool' }],
  products: new Map([['a', product('a')]]),
  prizeVoucher: { status: 'active', valid_until: null, product_ids: ['p'] },
  prizeProducts: [product('p')],
  now,
};

describe('checkHuntReadiness', () => {
  it('passes a complete hunt', () => {
    expect(checkHuntReadiness(base).errors).toEqual([]);
  });

  it('blocks no clues, missing/past end, start after end', () => {
    expect(checkHuntReadiness({ ...base, treasures: [] }).errors).toContain('Add at least one treasure.');
    expect(checkHuntReadiness({ ...base, endDate: null }).errors).toContain('Set an end date and time.');
    expect(checkHuntReadiness({ ...base, endDate: '2026-12-01T00:00:00Z', startDate: null }).errors).toContain('The end date is in the past.');
    expect(checkHuntReadiness({ ...base, startDate: '2026-12-13T00:00:00Z' }).errors).toContain('The start must be before the end.');
  });

  it('blocks unpublished, missing and duplicate products and empty clues', () => {
    const r = checkHuntReadiness({
      ...base,
      treasures: [{ productId: 'a', clueText: ' ' }, { productId: 'a', clueText: 'x' }, { productId: 'gone', clueText: 'y' }, { productId: 'd', clueText: 'z' }],
      products: new Map([['a', product('a')], ['d', product('d', { status: 'draft' })]]),
    });
    expect(r.errors).toEqual(expect.arrayContaining([
      'Clue 1 has no text.',
      'Clue 2: "Product a" is already used by another clue.',
      'Clue 3: the product no longer exists.',
      'Clue 4: "Product d" is not published, so shoppers can\'t find it.',
    ]));
  });

  it('warns when a clue names its answer', () => {
    const r = checkHuntReadiness({ ...base, treasures: [{ productId: 'a', clueText: 'Find the product A fast' }] });
    expect(r.warnings).toContain("Clue 1 contains the product's name, which gives the answer away.");
  });

  it('blocks a missing/inactive prize and an out-of-stock prize product', () => {
    expect(checkHuntReadiness({ ...base, prizeVoucher: null }).errors).toContain('Choose the prize voucher template.');
    expect(checkHuntReadiness({ ...base, prizeVoucher: { ...base.prizeVoucher, status: 'used' } }).errors).toContain('The prize voucher template is not active.');
    expect(checkHuntReadiness({ ...base, prizeProducts: [product('p', { stock_quantity: 0 })] }).errors)
      .toContain('Prize "Product p" is out of stock. Set a unit aside before publishing.');
  });
});
