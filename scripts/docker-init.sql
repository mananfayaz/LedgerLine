-- Runs once when the Docker container is first created.
-- The main "ledgerline" database is created by POSTGRES_DB; this adds the test one.
CREATE DATABASE ledgerline_test;
