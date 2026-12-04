import { describe, expect, it, vi } from 'vitest';

vi.mock('../../netlify/functions/services/auditLog.js', () => ({ recordAudit: vi.fn() }));
vi.mock('../../netlify/functions/services/productSubmissionNotify.js', () => ({ notifyVendorAboutSubmission: vi.fn() }));

const { buildProductUpdate } = await import('../../netlify/functions/services/productUpdate.js');

const IMG1 = '33333333-3333-4333-8333-333333333333';
const IMG2 = '44444444-4444-4444-8444-444444444444';
const VAR = '55555555-5555-4555-8555-555555555555';
const current = {
  regular_price: '5000', sale_price: null, manage_stock: false, stock_quantity: null, stock_status: 'instock',
  status: 'published', vendor_id: null, sku: 'ABC-1', is_virtual: true, weight: null, length: null, width: null, height: null,
  warranty_type: null, warranty_months: null, slug: 'tab', type: 'variable',
  variations: [{ id: VAR, regular_price: '5000', sale_price: null, manage_stock: false, stock_quantity: null, stock_status: 'instock', sku: null, is_active: true }],
  images: [{ id: IMG1, src: 'https://x/1.jpg', alt: 'a' }, { id: IMG2, src: 'https://x/2.jpg', alt: 'b' }],
};
const run = (changes: object) => buildProductUpdate(current, { changes, reason: 'vendor confirmed' });

describe('buildProductUpdate', () => {
  it('keeps only real changes and treats numeric strings as equal', () => {
    const r = run({ regular_price: 5000, is_virtual: false, weight: 0.4 });
    expect(r.product).toEqual({ is_virtual: false, weight: 0.4 });
    expect(r.changed).toEqual(['is_virtual', 'weight']);
  });

  it('requires a reason and refuses unknown or content fields', () => {
    expect(() => buildProductUpdate(current, { changes: { weight: 1 } })).toThrow(/reason/);
    expect(() => run({ description: 'x' })).toThrow(/revision/);
    expect(() => run({ status: 'trash' })).toThrow(/status/);
  });

  it('rejects a sale price at or above the regular price, product and variation', () => {
    expect(() => run({ sale_price: 6000 })).toThrow(/lower/);
    expect(() => run({ variations: [{ id: VAR, sale_price: 5000 }] })).toThrow(/lower/);
    expect(run({ variations: [{ id: VAR, sale_price: 4500 }] }).variations).toEqual([{ id: VAR, sale_price: 4500 }]);
  });

  it('guards type against the variations the product has', () => {
    expect(() => run({ type: 'simple' })).toThrow(/active variations/);
    expect(() => run({ variations: [{ id: 'nope' }] })).toThrow(/not a variation/);
  });

  it('reorders, removes and adds photos; the first is the main photo', () => {
    const r = run({ images: [{ id: IMG2 }, { src: 'https://res.cloudinary.com/n.jpg', alt: 'new' }] });
    expect(r.images).toEqual([{ id: IMG2, alt: 'b', position: 0 }, { src: 'https://res.cloudinary.com/n.jpg', alt: 'new', position: 1 }]);
    expect(() => run({ images: [{ id: 'other' }] })).toThrow(/gallery/);
    expect(() => run({ images: [{ id: IMG1 }, { id: IMG2 }] })).toThrow(/Nothing would change/);
  });

  it('validates slug, warranty and stock values', () => {
    expect(run({ slug: 'PlayLite 10 Tab' }).product).toEqual({ slug: 'playlite-10-tab' });
    expect(() => run({ warranty_months: 0 })).toThrow(/1-240/);
    expect(() => run({ warranty_type: 'lifetime' })).toThrow(/warranty_type/);
    expect(() => run({ stock_quantity: -1 })).toThrow(/whole number/);
  });
});
