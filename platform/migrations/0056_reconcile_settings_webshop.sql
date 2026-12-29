-- Lager: a reconciliation of the company-wide inventory account may be approved from a webshop without bookkeeping
-- settings of its own (e.g. SafePets.dk). It follows the settings of the webshop whose booking start it used, named in
-- the claim as preferencesWebshop, or none (draft in Dinero) when preferencesRevision is null. Otherwise unchanged.
DROP TRIGGER IF EXISTS production_claim_requires_current_configuration;
CREATE TRIGGER production_claim_requires_current_configuration
BEFORE UPDATE OF phase ON production_receipts
WHEN NEW.phase IN ('creating','booking') AND OLD.phase IN ('prepared','draft')
 AND json_extract(NEW.payload_json,'$.connectionRevision') IS NOT NULL
 AND (NOT EXISTS(SELECT 1 FROM accounting_connections c WHERE c.company_id=NEW.company_id
 AND c.organization_id=NEW.destination AND c.revision=json_extract(NEW.payload_json,'$.connectionRevision'))
 OR (NOT (NEW.module='stocktake' AND json_extract(NEW.payload_json,'$.kind')='reconcile' AND json_type(NEW.payload_json,'$.preferencesRevision')='null')
 AND NOT EXISTS(SELECT 1 FROM tier1_preferences p WHERE p.company_id=NEW.company_id
 AND p.webshop_id=CASE WHEN NEW.module='stocktake' AND json_extract(NEW.payload_json,'$.kind')='reconcile' THEN COALESCE(json_extract(NEW.payload_json,'$.preferencesWebshop'),NEW.webshop_id) ELSE NEW.webshop_id END
 AND p.revision=json_extract(NEW.payload_json,'$.preferencesRevision')))
 OR NOT EXISTS(SELECT 1 FROM accounting_mapping m WHERE m.company_id=NEW.company_id
 AND m.accounts_json=json_extract(NEW.payload_json,'$.mappingJson'))
 OR (json_extract(NEW.payload_json,'$.paymentRevision') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM payment_connections pc WHERE pc.company_id=NEW.company_id AND pc.webshop_id=NEW.webshop_id AND pc.provider=NEW.provider AND pc.revision=json_extract(NEW.payload_json,'$.paymentRevision')))
 OR (json_extract(NEW.payload_json,'$.bookingDates') IS NOT NULL AND (
 EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.bookingDates') d WHERE NOT EXISTS(SELECT 1 FROM booking_start_dates b WHERE b.company_id=NEW.company_id AND b.webshop_id=NEW.webshop_id AND b.provider=json_extract(d.value,'$.provider') AND b.start_date=json_extract(d.value,'$.start_date')))
 OR (SELECT count(*) FROM booking_start_dates b WHERE b.company_id=NEW.company_id AND b.webshop_id=NEW.webshop_id)!=json_array_length(NEW.payload_json,'$.bookingDates'))))
BEGIN SELECT RAISE(ABORT,'Opsaetningen er aendret under kontrollen'); END;
