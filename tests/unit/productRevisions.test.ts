import { describe, expect, it, vi } from 'vitest';

vi.mock('../../netlify/functions/services/auditLog.js', () => ({ recordAudit: vi.fn() }));

const { buildRevision } = await import('../../netlify/functions/services/productRevisions.js');

const CAT = '11111111-1111-4111-8111-111111111111';
const CAT2 = '22222222-2222-4222-8222-222222222222';
const IMG = '33333333-3333-4333-8333-333333333333';
const current = {
  name: 'Loafers',
  short_description: '',
  description: '<p>Nice.</p>',
  seo_title: null,
  seo_description: null,
  category_ids: [CAT],
  tag_ids: [],
  images: [{ id: IMG, alt: '' }],
};

describe('product suggestions', () => {
  it('keeps only fields that change, each with its reason', () => {
    const r = buildRevision(current, {
      changes: { name: 'Loafers', seo_title: 'Leather Loafers', category_ids: [CAT] },
      reasons: { seo_title: 'No SEO title' },
    });
    expect(r.proposed).toEqual({ seo_title: 'Leather Loafers' });
    expect(r.reasons).toEqual({ seo_title: 'No SEO title' });
  });

  it('refuses commercial fields', () => {
    expect(() => buildRevision(current, { changes: { regular_price: 1 }, reasons: { regular_price: 'x' } })).toThrow(/cannot be suggested/);
    expect(() => buildRevision(current, { changes: { vendor_id: CAT }, reasons: {} })).toThrow(/cannot be suggested/);
  });

  it('needs a reason for every change', () => {
    expect(() => buildRevision(current, { changes: { seo_title: 'New' }, reasons: {} })).toThrow(/reasons.seo_title/);
  });

  it('sanitises HTML from the agent', () => {
    const r = buildRevision(current, {
      changes: { description: '<p>Soft <script>alert(1)</script>leather</p><img src=x onerror=y>' },
      reasons: { description: 'Too short' },
    });
    expect(r.proposed.description).not.toMatch(/script|img|onerror/);
    expect(r.proposed.description).toContain('leather');
  });

  it('only accepts alt text for this product\'s photos', () => {
    expect(() => buildRevision(current, { changes: { image_alts: [{ image_id: CAT, alt: 'x' }] }, reasons: { image_alts: 'y' } })).toThrow(/not a photo of this product/);
    const r = buildRevision(current, { changes: { image_alts: [{ image_id: IMG, alt: 'Brown loafer, side view' }] }, reasons: { image_alts: 'Missing alt' } });
    expect(r.proposed.image_alts).toEqual([{ image_id: IMG, alt: 'Brown loafer, side view' }]);
  });

  it('compares categories as a set and refuses an empty list', () => {
    expect(() => buildRevision(current, { changes: { category_ids: [CAT] }, reasons: {} })).toThrow(/Nothing to change/);
    expect(() => buildRevision(current, { changes: { category_ids: [] }, reasons: {} })).toThrow(/cannot be empty/);
    const r = buildRevision(current, { changes: { category_ids: [CAT2, CAT] }, reasons: { category_ids: 'Also a gift' } });
    expect(r.proposed.category_ids).toEqual([CAT2, CAT]);
  });
});
