// Pre-publish checks for a treasure hunt (PRD §5.3, §5.4). Pure so it can be
// unit-tested; the page gathers the rows and calls this.

export interface ReadinessProduct {
  id: string;
  name: string;
  status: string;
  manage_stock: boolean;
  stock_quantity: number | null;
  stock_status: string | null;
}

export interface ReadinessInput {
  startDate: string | null;
  endDate: string | null;
  treasures: { productId: string; clueText: string }[];
  products: Map<string, ReadinessProduct>;
  prizeVoucher: { status: string | null; valid_until: string | null; product_ids: string[] | null } | null;
  prizeProducts: ReadinessProduct[];
  now?: Date;
}

export interface ReadinessResult {
  errors: string[];
  warnings: string[];
}

export function isInStock(p: ReadinessProduct): boolean {
  return p.manage_stock ? (p.stock_quantity ?? 0) > 0 : p.stock_status !== 'outofstock';
}

export function checkHuntReadiness(input: ReadinessInput): ReadinessResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const now = input.now ?? new Date();

  if (!input.endDate) errors.push('Set an end date and time.');
  else if (new Date(input.endDate) <= now) errors.push('The end date is in the past.');
  if (input.startDate && input.endDate && new Date(input.startDate) >= new Date(input.endDate)) {
    errors.push('The start must be before the end.');
  }

  if (input.treasures.length === 0) errors.push('Add at least one treasure.');
  const seen = new Set<string>();
  input.treasures.forEach((t, i) => {
    const n = i + 1;
    if (!t.clueText.trim()) errors.push(`Clue ${n} has no text.`);
    const p = input.products.get(t.productId);
    if (!p) {
      errors.push(`Clue ${n}: the product no longer exists.`);
      return;
    }
    if (p.status !== 'published') errors.push(`Clue ${n}: "${p.name}" is not published, so shoppers can't find it.`);
    else if (!isInStock(p)) warnings.push(`Clue ${n}: "${p.name}" is out of stock. It can still be found, but check it stays listed.`);
    if (seen.has(t.productId)) errors.push(`Clue ${n}: "${p.name}" is already used by another clue.`);
    seen.add(t.productId);
    if (t.clueText.toLowerCase().includes(p.name.toLowerCase())) {
      warnings.push(`Clue ${n} contains the product's name, which gives the answer away.`);
    }
  });
  if (input.treasures.length > 5) warnings.push('More than 5 clues: the recommended size for a first run is 1 to 5.');

  if (!input.prizeVoucher) {
    errors.push('Choose the prize voucher template.');
  } else {
    if (input.prizeVoucher.status !== 'active') errors.push('The prize voucher template is not active.');
    if (!input.prizeVoucher.product_ids?.length) {
      warnings.push('The prize voucher is not limited to a product, so it can be spent on anything.');
    }
    for (const p of input.prizeProducts) {
      if (!isInStock(p)) errors.push(`Prize "${p.name}" is out of stock. Set a unit aside before publishing.`);
    }
    if (input.prizeProducts.length) warnings.push('Remember the manual hold: set the prize unit aside before publishing.');
  }

  return { errors, warnings };
}
