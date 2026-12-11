-- Vision, after review (BD-156; buddi-planning/specs/vision-processor.md).
--
-- A model that turned an image down in a run, kept apart from what the host
-- says (`model_vision`), with when: a map model id -> ISO time. It holds for
-- seven days, and goes when the owner saves or tests the account. The host's
-- word in `model_vision` is now 'sees', 'blind' or 'remote' (it sees, but
-- Ollama forwards it to its cloud); refusals kept there before move here.
alter table core.provider_accounts add column model_refusals jsonb not null default '{}'::jsonb;

update core.provider_accounts
   set model_refusals = coalesce((select jsonb_object_agg(key, to_jsonb(to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) from jsonb_each(model_vision) where value = '"refused"'), '{}'::jsonb),
       model_vision = coalesce((select jsonb_object_agg(key, value) from jsonb_each(model_vision) where value <> '"refused"'), '{}'::jsonb)
 where model_vision::text like '%"refused"%';

-- The text a reader read from the owner's images, next to the captions, so a
-- restart does not read the same picture again. Keyed by the bytes (sha256),
-- the reader's engine and its revision. Only text is kept: a failure, a
-- refusal, a time-out or a pending card never is.
create table core.image_texts (
  sha256     text not null,
  engine     text not null,
  revision   text not null,
  text       text not null,
  -- The engine the reader said did the read, when it said one.
  read_by    text not null,
  created_at timestamptz not null default now(),
  primary key (sha256, engine, revision)
);
