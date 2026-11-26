-- Abonnements dans l'appli iPhone (achats intégrés Apple) : d'où vient l'abonnement, et son numéro chez Apple
alter table profiles add column if not exists store text;                          -- "apple" (sinon : Stripe / rien)
alter table profiles add column if not exists apple_original_transaction_id text;  -- le numéro de l'abonnement chez Apple
create unique index if not exists profiles_apple_original_transaction_id on profiles (apple_original_transaction_id);
