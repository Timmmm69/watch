BEGIN;

-- The original installation currency remains the release bootstrap anchor.
CREATE TABLE shop_currencies (
  currency varchar(3) PRIMARY KEY CHECK (currency ~ '^[A-Z]{3}$')
);
INSERT INTO shop_currencies SELECT platform_currency FROM platform_settings;

CREATE FUNCTION register_initial_shop_currency() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO shop_currencies (currency) VALUES (NEW.platform_currency) ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER register_initial_shop_currency AFTER INSERT ON platform_settings
  FOR EACH ROW EXECUTE FUNCTION register_initial_shop_currency();

ALTER TABLE product_variants DROP CONSTRAINT product_variants_currency_fkey,
  ADD CONSTRAINT product_variants_currency_fkey FOREIGN KEY (currency) REFERENCES shop_currencies(currency);
ALTER TABLE orders DROP CONSTRAINT orders_currency_fkey,
  ADD CONSTRAINT orders_currency_fkey FOREIGN KEY (currency) REFERENCES shop_currencies(currency);
ALTER TABLE payouts DROP CONSTRAINT payouts_currency_fkey,
  ADD CONSTRAINT payouts_currency_fkey FOREIGN KEY (currency) REFERENCES shop_currencies(currency);

CREATE TABLE shop_settings (
  singleton_id smallint PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
  version integer NOT NULL CHECK (version > 0),
  shop_name varchar(120) NOT NULL CHECK (length(btrim(shop_name)) > 0),
  catalog_label varchar(80) NOT NULL CHECK (length(btrim(catalog_label)) > 0),
  currency varchar(3) NOT NULL REFERENCES shop_currencies(currency),
  timezone varchar(80) NOT NULL,
  fulfillment varchar(12) NOT NULL CHECK (fulfillment IN ('DELIVERY','PICKUP','BOTH')),
  partners_enabled boolean NOT NULL,
  effective_at timestamptz NOT NULL,
  changed_by uuid NOT NULL REFERENCES users(id)
);

COMMIT;
