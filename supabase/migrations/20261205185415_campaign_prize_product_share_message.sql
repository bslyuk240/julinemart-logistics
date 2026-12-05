-- The reward item shown when a hunt is shared (its photo is the share image)
-- and the staff-written message that goes with it. The winner's voucher stays
-- the thing that is scoped to this product.
alter table campaigns
  add column if not exists prize_product_id uuid references products(id) on delete set null,
  add column if not exists share_message text;
alter table campaigns
  add constraint campaigns_share_message_length check (share_message is null or char_length(share_message) <= 1000);
