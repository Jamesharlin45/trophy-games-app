-- Idempotent odds cache tables for API-Football odds/bets mapping.
CREATE TABLE IF NOT EXISTS api_football_bet_catalog (
  bet_id integer PRIMARY KEY,
  bet_name text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_football_fixture_odds (
  fixture_id bigint NOT NULL,
  market text NOT NULL,
  selection text NOT NULL,
  line numeric NOT NULL DEFAULT -999999,
  pick_odds numeric NULL,
  odds_bookmakers integer NOT NULL DEFAULT 0,
  odds_fetched_at timestamptz NOT NULL DEFAULT now(),
  bookmaker_id integer NULL,
  PRIMARY KEY (fixture_id, market, selection, line)
);

CREATE INDEX IF NOT EXISTS idx_api_football_fixture_odds_fetched
  ON api_football_fixture_odds (fixture_id, odds_fetched_at DESC);
