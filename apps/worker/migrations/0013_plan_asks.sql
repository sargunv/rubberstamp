-- Rule question probabilities from CI planning, so CI logs and the dashboard
-- can show why ask-based rules fired or stayed quiet. Rows from before this
-- keep an empty list.
ALTER TABLE ci_plans ADD COLUMN asks TEXT NOT NULL DEFAULT '[]';
