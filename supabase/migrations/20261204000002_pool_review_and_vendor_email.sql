-- Phase 4: when a pool draft goes live (from any publish path: JLO moderation, product upload,
-- vendor portal), its submission becomes 'published'; if it is unpublished again before that,
-- nothing changes. Plus the one email template used to tell vendors about their pool products.

create or replace function public.sync_submission_on_publish()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from text;
begin
  if new.source_submission_id is null or new.status <> 'published' or old.status = 'published' then
    return new;
  end if;
  select status into v_from from product_submissions where id = new.source_submission_id for update;
  if not found or v_from in ('published', 'rejected') then
    return new;
  end if;
  update product_submissions set status = 'published', updated_at = now() where id = new.source_submission_id;
  insert into product_submission_events (submission_id, from_status, to_status, actor_type, note)
  values (new.source_submission_id, v_from, 'published', 'system', 'draft published');
  return new;
end;
$$;

revoke all on function public.sync_submission_on_publish() from public, anon, authenticated;

drop trigger if exists products_sync_submission_on_publish on public.products;
create trigger products_sync_submission_on_publish
  after update of status on public.products
  for each row
  when (new.source_submission_id is not null and new.status = 'published' and old.status is distinct from 'published')
  execute function public.sync_submission_on_publish();

alter table public.email_templates drop constraint if exists email_templates_type_check;
alter table public.email_templates add constraint email_templates_type_check check (type = any (array['influencer_report','order_cancelled','order_confirmation','order_processing','order_shipped','out_for_delivery','order_delivered','refund_completed','return_rejected','return_request_received','vendor_fez_pickup_confirmed','vendor_order_fez_pickup','vendor_order_hub_dropoff','vendor_waitlist_activation','vendor_waitlist_confirmation','support_chat_staff_alert','support_chat_customer_receipt','vendor_application_received','vendor_application_rejected','vendor_application_alert','contact_form','return_admin_alert','return_vendor_alert','return_approved','return_in_transit','return_delivered_to_hub','refund_failed','vendor_shipment_ready_fez_pickup','vendor_shipment_ready_fez_hub','abandoned_checkout_reminder','product_view_winback','vendor_activation_reminder','vendor_welcome','vendor_monthly_sales_report','vendor_promotional_campaign','vendor_account_update','giveaway_winner','account_deletion_confirm','account_deleted','vendor_pool_update']::text[]));

insert into public.email_templates (name, type, subject, html_content, text_content, variables, is_active)
select 'Vendor Pool Update', 'vendor_pool_update', '{{subject}}',
$html$<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<title>{{subject}} - JulineMart</title>
</head>
<body style="margin:0;padding:0;background:#f6f3f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f3f7;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background:#ffffff;border-top:4px solid #670779;">
<tr><td style="padding:32px 40px 0;">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="padding-right:12px;"><img src="https://res.cloudinary.com/dupgdbwrt/image/upload/v1759971092/icon-512x512.png_ygtda9.png" alt="" width="36" height="36" style="display:block;border:0;"></td>
<td style="font-family:Georgia,'Times New Roman',serif;font-size:20px;color:#2d0334;letter-spacing:-0.2px;">JulineMart</td>
</tr></table>
</td></tr>
<tr><td style="padding:40px 40px 8px;">
<h1 style="margin:0 0 20px;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:1.2;font-weight:normal;color:#1f1424;letter-spacing:-0.5px;">{{headline}}</h1>
<p style="margin:0 0 12px;font-size:16px;line-height:1.6;font-weight:600;color:#1f1424;">Hi {{vendor_name}},</p>
<p style="margin:0 0 24px;font-size:16px;line-height:1.6;color:#3d3543;white-space:pre-line;">{{message}}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e7e1e9;margin:0 0 28px;">
<tr><td style="padding:13px 0;border-bottom:1px solid #e7e1e9;font-size:14px;color:#6b6472;width:130px;vertical-align:top;">Product</td><td style="padding:13px 0;border-bottom:1px solid #e7e1e9;font-size:15px;font-weight:600;color:#1f1424;">{{product_name}}</td></tr>
<tr><td style="padding:13px 0;border-bottom:1px solid #e7e1e9;font-size:14px;color:#6b6472;width:130px;vertical-align:top;">Reference</td><td style="padding:13px 0;border-bottom:1px solid #e7e1e9;font-size:15px;color:#1f1424;">{{reference}}</td></tr>
</table>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 8px;"><tr><td style="background:#670779;border-radius:6px;">
<a href="{{link}}" style="display:inline-block;padding:13px 24px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;">{{button_label}}</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:32px 40px 40px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e7e1e9;"><tr>
<td style="padding-top:24px;font-size:13px;line-height:1.6;color:#6b6472;">Need a hand? <a href="https://julinemart.com/contact" style="color:#670779;">Contact our support team</a>.</td>
</tr></table>
</td></tr>
</table>
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;"><tr>
<td style="padding:20px 40px;font-size:12px;line-height:1.7;color:#6b6472;">JulineMart, Nigeria's trusted marketplace<br>Lagos &middot; Warri &middot; Abuja</td>
</tr></table>
</td></tr></table>
</body>
</html>$html$,
$txt$Hi {{vendor_name}},

{{message}}

Product: {{product_name}}
Reference: {{reference}}

{{button_label}}: {{link}}

— The JulineMart Team$txt$,
'["subject","headline","vendor_name","message","product_name","reference","button_label","link"]'::jsonb,
true
from (select 1) t
where true
  and not exists (select 1 from public.email_templates where name = 'Vendor Pool Update');
