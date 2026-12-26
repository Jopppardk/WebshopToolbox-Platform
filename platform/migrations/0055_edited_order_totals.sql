-- Salg showed an edited order (e.g. a line removed in Shopify) with its total from before the edit, because
-- Shopify keeps totalPriceSet unchanged on edits. The market step now stores the current total for edited
-- orders. All rows are marked for a refresh, which the market step does in portions. Data only.
UPDATE order_markets SET updated_at='2000-01-01 00:00:00';
