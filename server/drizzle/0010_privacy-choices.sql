-- 2026-12-01. The per-user privacy choices (docs/DECISIONS.md that date):
-- may this person's receipt text go to Anthropic for suggestions, and may
-- their usage events be recorded. Additive: four nullable columns on
-- `users`, no default, nothing dropped, no constraint tightened.
--
-- Every existing row reads null - "never asked" - which is the truthful
-- state for both users today, and is what makes each client ask.
--
-- ORDERING: safe to run BEFORE the deploy that reads these columns. The
-- currently deployed build is unaffected: drizzle names every column it
-- selects or returns from its own schema, which does not list these four.
-- The reverse order is NOT safe: the new
-- build's GET /api/me, the parse route, the events route and the parse
-- sweep all read `ai_parse_allowed` / `usage_data_allowed`, and would fail
-- on a database without them.
ALTER TABLE "users" ADD COLUMN "ai_parse_allowed" boolean;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ai_parse_decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "usage_data_allowed" boolean;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "usage_data_decided_at" timestamp with time zone;
