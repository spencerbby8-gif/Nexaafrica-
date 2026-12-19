-- Deploy before enabling the new audit writer. NULL means a legacy, unclassified run.
-- A fetched record here means a normalized item submitted to persistence.
ALTER TABLE public.ingest_runs
  ADD COLUMN updated integer,
  ADD COLUMN unaccounted integer,
  ADD CONSTRAINT ingest_runs_accounted CHECK (
    (updated IS NULL AND unaccounted IS NULL) OR
    (updated IS NOT NULL AND unaccounted IS NOT NULL AND
     fetched IS NOT NULL AND inserted IS NOT NULL AND skipped IS NOT NULL AND rejected IS NOT NULL AND
     least(inserted, updated, skipped, rejected, unaccounted) >= 0 AND
     fetched::bigint = inserted::bigint + updated + skipped + rejected + unaccounted AND
     (unaccounted = 0 OR ok IS FALSE))
  ) NOT VALID;
