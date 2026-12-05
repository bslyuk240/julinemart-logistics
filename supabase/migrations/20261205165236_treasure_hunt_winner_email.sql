-- Winner email for treasure hunts (type widened in 20261205163744). Editable
-- afterwards through the existing email template admin like any other.
insert into email_templates (name, type, subject, html_content, text_content, variables, is_active)
select
  'Treasure Hunt Winner',
  'treasure_hunt_winner',
  'Congratulations! You won the {{campaignTitle}}',
  '<div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #1b1024;">
    <h1 style="color: #2a103b;">Congratulations, {{winnerName}}!</h1>
    <p>You were the first to find every treasure in <strong>{{campaignTitle}}</strong>. Your prize is <strong>{{prizeDescription}}</strong>.</p>
    <div style="background: #f7edd8; border-radius: 12px; padding: 20px; text-align: center; margin: 24px 0;">
      <p style="margin: 0 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: #5c4d68;">Your prize voucher</p>
      <p style="margin: 0; font-family: monospace; font-size: 22px; font-weight: 700; letter-spacing: 0.08em; color: #2a103b;">{{voucherCode}}</p>
      <p style="margin: 8px 0 0; font-size: 13px; color: #5c4d68;">Valid until {{validUntil}}</p>
    </div>
    <p>This voucher is linked to your JulineMart account and cannot be transferred. Log in to JulineMart, add your prize to your cart and apply the voucher at checkout.</p>
    <p style="text-align: center; margin: 28px 0;">
      <a href="{{resultsUrl}}" style="background: #d9480f; color: #ffffff; padding: 14px 28px; border-radius: 999px; text-decoration: none; font-weight: 700; display: inline-block;">View your result</a>
    </p>
    <p style="font-size: 13px; color: #5c4d68;">Thank you for taking part. The JulineMart Team</p>
  </div>',
  'Congratulations, {{winnerName}}!

You were the first to find every treasure in {{campaignTitle}}. Your prize is {{prizeDescription}}.

Your prize voucher: {{voucherCode}} (valid until {{validUntil}})

This voucher is linked to your JulineMart account and cannot be transferred. Log in to JulineMart, add your prize to your cart and apply the voucher at checkout.

View your result: {{resultsUrl}}

The JulineMart Team',
  '["winnerName", "campaignTitle", "prizeDescription", "voucherCode", "validUntil", "resultsUrl"]'::jsonb,
  true
where not exists (select 1 from email_templates where name = 'Treasure Hunt Winner');
