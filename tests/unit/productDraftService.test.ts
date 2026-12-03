import { describe, expect, it } from 'vitest';
import {
  buildDraftPayload,
  canAgentTransition,
  missingCommercialInfo,
  normalizeSubmissionRaw,
  sniffImageType,
  submissionProblems,
  sanitizeProductHtml,
  slugify,
  variationKey,
} from '../../netlify/functions/services/productDraftService.js';
import { CAPABILITIES } from '../../netlify/functions/services/capabilityCatalog.js';

const IMG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IMG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const urls = new Map([[IMG_A, 'https://cdn/a.jpg'], [IMG_B, 'https://cdn/b.jpg']]);
const vendor = { id: 'vendor-1', hub_id: 'hub-1' };

const simpleSubmission = {
  id: 's1', type: 'simple',
  raw: { name: 'shoe', regular_price: 15000, sale_price: '', manage_stock: true, stock_quantity: 5, weight: 1.2, sku: 'SH-1' },
};
const variableSubmission = {
  id: 's2', type: 'variable',
  raw: {
    weight: 1,
    variations: [
      { attributes: [{ name: 'Colour', value: 'Black' }, { name: 'Size', value: '40' }], regular_price: 15000, manage_stock: true, stock_quantity: 5 },
      { attributes: [{ name: 'Colour', value: 'Brown' }, { name: 'Size', value: '41' }], regular_price: 16000, manage_stock: true, stock_quantity: 2, image_id: IMG_B },
    ],
  },
};

describe('sanitizeProductHtml', () => {
  it('keeps allowed tags without attributes', () => {
    expect(sanitizeProductHtml('<p class="x" onclick="evil()">Hi <strong style="c">there</strong></p>')).toBe('<p>Hi <strong>there</strong></p>');
  });
  it('drops scripts, iframes, images and links', () => {
    const out = sanitizeProductHtml('<script>alert(1)</script><iframe src=x></iframe><img src=x onerror=alert(1)><a href="javascript:x">t</a><p>ok</p>');
    expect(out).toBe('t<p>ok</p>');
  });
  it('escapes leftover angle brackets so no tag can form', () => {
    expect(sanitizeProductHtml('<img src=x onerror=alert(1)')).toBe('&lt;img src=x onerror=alert(1)');
    expect(sanitizeProductHtml('5 < 6')).toBe('5 &lt; 6');
  });
});

describe('slugify / variationKey', () => {
  it('makes url-safe slugs', () => expect(slugify("Men's Casual Shoes — Brown!")).toBe('men-s-casual-shoes-brown'));
  it('ignores attribute order and case', () => {
    expect(variationKey([{ name: 'Size', value: '40' }, { name: 'Colour', value: 'Black' }]))
      .toBe(variationKey([{ name: 'colour', value: 'black' }, { name: 'size', value: '40' }]));
  });
});

describe('buildDraftPayload', () => {
  it('takes prices, stock, sku and weight from the submission, not the agent', () => {
    const p = buildDraftPayload({
      submission: simpleSubmission, vendor, imageUrls: urls, isCreate: true,
      content: { name: 'Men Shoe', regular_price: 1, stock_quantity: 999, vendor_id: 'evil', sku: 'X', weight: 0, status: 'published' },
    });
    expect(p).toMatchObject({ regular_price: 15000, sale_price: null, stock_quantity: 5, sku: 'SH-1', weight: 1.2, hub_id: 'hub-1', type: 'simple' });
    expect(p).not.toHaveProperty('vendor_id');
    expect(p).not.toHaveProperty('status');
  });

  it('requires a name on create and builds a slug', () => {
    expect(() => buildDraftPayload({ submission: simpleSubmission, vendor, imageUrls: urls, isCreate: true, content: {} })).toThrow(/name/);
    expect(buildDraftPayload({ submission: simpleSubmission, vendor, imageUrls: urls, isCreate: true, content: { name: 'Leather Shoe' } }).slug).toBe('leather-shoe');
  });

  it('maps photos by submission id and refuses foreign photos', () => {
    const p = buildDraftPayload({ submission: simpleSubmission, vendor, imageUrls: urls, isCreate: true, content: { name: 'x', images: [{ image_id: IMG_B, alt: 'side' }, { image_id: IMG_A, is_thumbnail: true }] } });
    expect(p.images).toEqual([
      { src: 'https://cdn/b.jpg', alt: 'side', position: 0, is_thumbnail: false },
      { src: 'https://cdn/a.jpg', alt: '', position: 1, is_thumbnail: true },
    ]);
    expect(() => buildDraftPayload({ submission: simpleSubmission, vendor, imageUrls: urls, isCreate: true, content: { name: 'x', images: [{ image_id: 'https://evil.example/x.jpg' }] } })).toThrow(/not a photo/);
  });

  it('builds variations only from submitted combinations, keeping existing ids', () => {
    const p = buildDraftPayload({
      submission: variableSubmission, vendor, imageUrls: urls, isCreate: false,
      existingVariations: [{ id: 'var-black', attributes: [{ name: 'colour', value: 'black' }, { name: 'size', value: '40' }] }],
      content: { variation_images: [{ attributes: [{ name: 'Colour', value: 'Black' }, { name: 'Size', value: '40' }], image_id: IMG_A }] },
    });
    expect(p.regular_price).toBeNull();
    expect(p.variations).toHaveLength(2);
    expect(p.variations[0]).toMatchObject({ id: 'var-black', regular_price: 15000, stock_quantity: 5, image_url: 'https://cdn/a.jpg' });
    expect(p.variations[1]).toMatchObject({ regular_price: 16000, image_url: 'https://cdn/b.jpg' });
    expect(p.variations[1]).not.toHaveProperty('id');
    // Black/41 and Brown/40 were never submitted, so they are not offered as options pairs — only used values appear.
    expect(p.attributes).toEqual([
      { name: 'Colour', options: ['Black', 'Brown'], is_variation: true },
      { name: 'Size', options: ['40', '41'], is_variation: true },
    ]);
  });

  it('refuses a variation image for a combination that was not submitted', () => {
    expect(() => buildDraftPayload({
      submission: variableSubmission, vendor, imageUrls: urls, isCreate: false,
      content: { variation_images: [{ attributes: [{ name: 'Colour', value: 'Red' }], image_id: IMG_A }] },
    })).toThrow(/no submitted variation/);
  });

  it('rejects non-uuid category ids', () => {
    expect(() => buildDraftPayload({ submission: simpleSubmission, vendor, imageUrls: urls, isCreate: true, content: { name: 'x', category_ids: ['1 or 1=1'] } })).toThrow(/uuid/);
  });
});

describe('status rules', () => {
  it('lets agents move work forward but never approve or publish', () => {
    expect(canAgentTransition('queued', 'ai_processing')).toBe(true);
    expect(canAgentTransition('ai_processing', 'ready_for_review')).toBe(true);
    expect(canAgentTransition('ready_for_review', 'published')).toBe(false);
    expect(canAgentTransition('ai_processing', 'approved')).toBe(false);
    expect(canAgentTransition('rejected', 'ai_processing')).toBe(false);
  });
  it('reports missing commercial info', () => {
    expect(missingCommercialInfo({ type: 'simple', raw: {} })).toEqual(['regular_price', 'weight']);
    expect(missingCommercialInfo(variableSubmission)).toEqual([]);
  });
});

describe('capability manifest', () => {
  it('never offers agents a publish, delete or vendor-change capability for products', () => {
    const ids = CAPABILITIES.filter((c) => c.domain === 'catalogue').map((c) => c.id);
    expect(ids.filter((id) => /publish|delete|vendor/.test(id))).toEqual([]);
  });
  it('declares every new pool capability', () => {
    const ids = new Set(CAPABILITIES.map((c) => c.id));
    for (const id of ['product_submissions.list', 'product_submissions.read', 'product_submissions.images.read', 'product_submissions.status.update', 'product_submissions.request_information', 'products.draft.create', 'products.draft.update', 'tags.list']) {
      expect(ids.has(id)).toBe(true);
    }
  });
});

describe('submission form (Send to pool / Quick Submit)', () => {
  it('keeps only known fields and bounds numbers', () => {
    const raw = normalizeSubmissionRaw({ name: '  Loafers ', regular_price: '-5', sale_price: '4000', evil: '<script>', condition: 'stolen', manage_stock: false, stock_quantity: 9 }, 'simple');
    expect(raw.name).toBe('Loafers');
    expect(raw).not.toHaveProperty('evil');
    expect(raw.condition).toBe('');
    expect(raw.regular_price).toBeNull();
    expect(raw.sale_price).toBe(4000);
    expect(raw.stock_quantity).toBeNull();
  });

  it('dedupes variations by their options and drops ones without options', () => {
    const raw = normalizeSubmissionRaw({
      attributes: [{ name: 'Colour', options: ['Black', 'Black', 'Brown'] }],
      variations: [
        { attributes: [{ name: 'Colour', value: 'Black' }], regular_price: 100 },
        { attributes: [{ name: 'colour', value: 'black' }], regular_price: 200 },
        { attributes: [], regular_price: 300 },
        { attributes: [{ name: 'Colour', value: 'Brown' }], regular_price: 150, image_id: 'not-a-uuid' },
      ],
    }, 'variable');
    expect(raw.attributes[0].options).toEqual(['Black', 'Brown']);
    expect(raw.variations.map((v: any) => v.regular_price)).toEqual([100, 150]);
    expect(raw.variations[1].image_id).toBeNull();
    expect(raw).not.toHaveProperty('regular_price');
  });

  it('says what blocks sending', () => {
    expect(submissionProblems({ name: '' }, 'simple', 0)).toHaveLength(3);
    expect(submissionProblems({ name: 'x', regular_price: 100, sale_price: 100 }, 'simple', 1)).toEqual(['The sale price must be lower than the selling price.']);
    expect(submissionProblems({ name: 'x', regular_price: 100, sale_price: null }, 'simple', 1)).toEqual([]);
    expect(submissionProblems({ name: 'x', variations: [] }, 'variable', 1)[0]).toMatch(/variation/);
    expect(submissionProblems({ name: 'x', variations: [{ attributes: [{ name: 'Size', value: 'L' }], regular_price: null }] }, 'variable', 1)).toEqual(['Add the selling price for L.']);
  });

  it('identifies photos by their bytes, not their label', () => {
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(sniffImageType(new TextEncoder().encode('RIFF    WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageType(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
  });
});
