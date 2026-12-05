-- One-line captions a describer model made of the owner's images, for models
-- that cannot see (buddi-planning/specs/vision-processor.md, BD-152). Keyed by
-- the image's bytes (sha256), the describer (engine: "gemma4:12b") and its
-- revision (model and the owner's language), so a later turn, another
-- conversation with the same picture, or a restart does not ask again. Only a
-- caption is kept: a failure never is.
create table core.image_captions (
  sha256     text not null,
  engine     text not null,
  revision   text not null,
  caption    text not null,
  created_at timestamptz not null default now(),
  primary key (sha256, engine, revision)
);
