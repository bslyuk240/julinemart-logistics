/**
 * Emails the vendor about a pool product (template "Vendor Pool Update"):
 *   question  — the agent needs more information (only when the vendor sent it; staff see staff submissions in JLO)
 *   rejected  — staff turned it down, with the reason
 *   published — its listing is live (also when staff submitted it on the vendor's behalf)
 * Best effort: a failed email never fails the action that triggered it.
 */
import { sendTransactionalEmail } from './emailNotifications.js';
import { recordSubmissionEvent } from './productSubmissionsApi.js';

const PORTAL = (process.env.VENDOR_PORTAL_URL || 'https://vendors.julinemart.com').replace(/\/$/, '');
const STOREFRONT = (process.env.STOREFRONT_URL || 'https://julinemart.com').replace(/\/$/, '');

/** The email's words for each kind. Pure, so it is unit-tested. */
export function poolEmailContent(kind, { submission, productName, productSlug, questions = [], reason = '' }) {
  const poolLink = `${PORTAL}/products/pool/${submission.id}`;
  if (kind === 'question') {
    return {
      subject: `A quick question about ${productName}`,
      headline: 'We need a little more information',
      message: `Our team is writing the listing for your product and needs a few details first:\n\n${questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}\n\nAnswer in the vendor portal and we'll carry on straight away.`,
      button_label: 'Answer now',
      link: poolLink,
    };
  }
  if (kind === 'rejected') {
    return {
      subject: `We couldn't list ${productName}`,
      headline: "We couldn't list this product",
      message: `Thank you for sending it. We weren't able to list it this time.\n\nReason: ${reason || 'not given'}\n\nYou can send it again with the changes, or add it yourself from My Products.`,
      button_label: 'See details',
      link: poolLink,
    };
  }
  return {
    subject: `${productName} is now live on JulineMart`,
    headline: 'Your product is live',
    message: 'Good news: the listing we prepared for you has been reviewed and is now live for shoppers. You can check it and edit price or stock any time from My Products.',
    button_label: 'View your product',
    link: productSlug ? `${STOREFRONT}/product/${productSlug}` : `${PORTAL}/products`,
  };
}

export async function notifyVendorAboutSubmission(adminClient, submissionId, kind, extra = {}) {
  try {
    const { data: s } = await adminClient
      .from('product_submissions')
      .select('id, reference, status, raw, vendor_id, product_id, submitted_by_type')
      .eq('id', submissionId)
      .maybeSingle();
    if (!s) return { sent: false, reason: 'not_found' };
    if (kind !== 'published' && s.submitted_by_type !== 'vendor') return { sent: false, reason: 'staff_submission' };

    const note = `vendor emailed (${kind})`;
    if (kind !== 'question') {
      const { count } = await adminClient.from('product_submission_events').select('id', { count: 'exact', head: true }).eq('submission_id', s.id).eq('note', note);
      if (count) return { sent: false, reason: 'already_sent' };
    }

    const [{ data: vendor }, { data: product }] = await Promise.all([
      adminClient.from('vendors').select('store_name, email').eq('id', s.vendor_id).maybeSingle(),
      s.product_id ? adminClient.from('products').select('name, slug').eq('id', s.product_id).maybeSingle() : { data: null },
    ]);
    if (!vendor?.email) return { sent: false, reason: 'no_email' };

    const productName = product?.name || s.raw?.name || 'your product';
    const content = poolEmailContent(kind, { submission: s, productName, productSlug: product?.slug, ...extra });
    const result = await sendTransactionalEmail({
      templateName: 'Vendor Pool Update',
      to: vendor.email,
      source: 'product_pool',
      data: { ...content, vendor_name: vendor.store_name || 'there', product_name: productName, reference: s.reference },
    });
    if (result?.sent) await recordSubmissionEvent(adminClient, s.id, s.status, s.status, 'system', null, note);
    return result;
  } catch (err) {
    console.error('[productSubmissionNotify]', kind, submissionId, err?.message);
    return { sent: false, reason: 'error' };
  }
}
