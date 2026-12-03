import { describe, expect, it, vi } from 'vitest';

vi.mock('../../netlify/functions/services/emailNotifications.js', () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock('../../netlify/functions/services/productSubmissionsApi.js', () => ({ recordSubmissionEvent: vi.fn() }));

const { poolEmailContent } = await import('../../netlify/functions/services/productSubmissionNotify.js');
const submission = { id: 'sub-1' };

describe('vendor pool emails', () => {
  it('lists the agent questions and links to the answer form', () => {
    const c = poolEmailContent('question', { submission, productName: 'Loafers', questions: ['What size?', 'Leather or synthetic?'] });
    expect(c.message).toContain('1. What size?');
    expect(c.message).toContain('2. Leather or synthetic?');
    expect(c.link).toMatch(/\/products\/pool\/sub-1$/);
  });

  it('gives the rejection reason', () => {
    const c = poolEmailContent('rejected', { submission, productName: 'Loafers', reason: 'Counterfeit brand' });
    expect(c.message).toContain('Reason: Counterfeit brand');
  });

  it('links a live product to the storefront', () => {
    const c = poolEmailContent('published', { submission, productName: 'Loafers', productSlug: 'loafers' });
    expect(c.subject).toBe('Loafers is now live on JulineMart');
    expect(c.link).toMatch(/\/product\/loafers$/);
  });
});
