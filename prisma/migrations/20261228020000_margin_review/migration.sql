BEGIN;

ALTER TABLE upstream_margin_costs
    ADD COLUMN estimate_cny DECIMAL(32,16),
    ADD COLUMN verified_at TIMESTAMP(3),
    ADD COLUMN supplier_ref VARCHAR(240),
    ADD COLUMN corrections JSONB NOT NULL DEFAULT '[]';
CREATE UNIQUE INDEX upstream_margin_costs_supplier_ref_key ON upstream_margin_costs(supplier_ref);
UPDATE upstream_margin_costs SET verified_at = created_at WHERE status = 'verified';

CREATE TABLE margin_review_runs (
    day VARCHAR(10) PRIMARY KEY,
    started_at TIMESTAMP(3) NOT NULL,
    heartbeat_at TIMESTAMP(3) NOT NULL,
    finished_at TIMESTAMP(3),
    status TEXT NOT NULL,
    result JSONB,
    attempts INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE margin_media_prices (
    id BIGSERIAL PRIMARY KEY,
    tier TEXT NOT NULL,
    channel_id INTEGER NOT NULL,
    model TEXT NOT NULL,
    unit TEXT NOT NULL,
    condition TEXT NOT NULL,
    purchase_cny DECIMAL(20,8),
    effective_at TIMESTAMP(3) NOT NULL
);

-- Retail-only edits must not move an existing procurement price's effective date.
LOCK TABLE platform_media_pricing_rules IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO margin_media_prices (tier, channel_id, model, unit, condition, purchase_cny, effective_at)
SELECT tier, channel_id, upstream_model, unit, condition, purchase_fixed_cny, updated_at
FROM platform_media_pricing_rules WHERE purchase_fixed_cny IS NOT NULL;

CREATE FUNCTION record_margin_media_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND
       (OLD.tier, OLD.channel_id, OLD.upstream_model, OLD.unit, OLD.condition, OLD.purchase_fixed_cny)
       IS NOT DISTINCT FROM
       (NEW.tier, NEW.channel_id, NEW.upstream_model, NEW.unit, NEW.condition, NEW.purchase_fixed_cny)
    THEN RETURN NULL;
    END IF;
    IF TG_OP <> 'INSERT' AND OLD.purchase_fixed_cny IS NOT NULL THEN
        INSERT INTO margin_media_prices (tier,channel_id,model,unit,condition,purchase_cny,effective_at)
        VALUES (OLD.tier,OLD.channel_id,OLD.upstream_model,OLD.unit,OLD.condition,NULL,clock_timestamp() AT TIME ZONE 'UTC');
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.purchase_fixed_cny IS NOT NULL THEN
        INSERT INTO margin_media_prices (tier,channel_id,model,unit,condition,purchase_cny,effective_at)
        VALUES (NEW.tier,NEW.channel_id,NEW.upstream_model,NEW.unit,NEW.condition,NEW.purchase_fixed_cny,clock_timestamp() AT TIME ZONE 'UTC');
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER margin_media_price_history
AFTER INSERT OR UPDATE OR DELETE ON platform_media_pricing_rules
FOR EACH ROW EXECUTE FUNCTION record_margin_media_price();
COMMIT;
