import { describe, expect, it, vi } from 'vitest';

vi.mock('../../netlify/functions/services/global-sourcing-utils.js', () => ({
  requireAdmin: vi.fn(), adminClient: {}, jsonResponse: vi.fn(), parseJsonBody: vi.fn(), headers: {},
}));

const { coreName, sanitizeClues, buildCluePrompt } = await import('../../netlify/functions/admin-ai-treasure-clues.js');

describe('admin-ai-treasure-clues helpers', () => {
  it('reduces a catalogue name to its searchable core', () => {
    expect(coreName('JD Jindian 16-Inch Solar Standing Fan with Rechargeable Battery & LED Light (JD-FG)'))
      .toBe('jd jindian 16-inch solar standing fan');
    expect(coreName('Set of 4 Premium Gold Accented Decorative Wall Clocks')).toBe('set of 4 premium gold accented decorative wall clocks');
  });

  it('drops clues that give the name away, trims and keeps at most 3', () => {
    const name = 'JD Jindian 16-Inch Solar Standing Fan with Rechargeable Battery (JD-FG)';
    const out = sanitizeClues(
      ['  I keep you cool when NEPA takes light. ', 'Grab the JD Jindian 16-inch Solar Standing Fan!', '', 'Sun-fed breeze.', 'Tall and breezy.', 'Fourth one'],
      name
    );
    expect(out).toEqual(['I keep you cool when NEPA takes light.', 'Sun-fed breeze.', 'Tall and breezy.']);
    expect(sanitizeClues(undefined, name)).toEqual([]);
  });

  it('puts look-alikes and the current draft in the prompt', () => {
    const prompt = buildCluePrompt({
      items: [{ id: 'p1', name: 'Solar Fan', categories: ['Home'], description: 'Runs on sun', lookAlikes: ['Desk Fan'], currentClue: 'cool breeze' }],
      huntTitle: 'Xmas Hunt', communityName: 'UNIBEN', difficulty: 'hard', context: '',
    });
    expect(prompt).toContain('with UNIBEN');
    expect(prompt).toContain('look-alikes: Desk Fan');
    expect(prompt).toContain('improve on it): cool breeze');
    expect(prompt).toContain('Difficulty: hard');
  });
});
