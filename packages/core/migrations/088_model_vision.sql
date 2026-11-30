-- Whether each of an account's models takes images, as last learned: the
-- host's own word ('sees', 'blind': Ollama's `vision` capability) or a
-- refusal in a run ('refused'). A map model id -> one of those. Overrides the
-- provider row's `multimodalImage` for that model when a run is built, and is
-- cleared when the account's endpoint changes.
alter table core.provider_accounts add column model_vision jsonb not null default '{}'::jsonb;
