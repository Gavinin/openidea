# Frozen API 1.22 semantic-tokens guest

`plugin.toml` and `dist/plugin.wasm` are unmodified from OpenIDEA `v0.1.59`
(commit `d63a0b9f5c0ceb86777fb662656c304871606fb2`), at
`crates/ide-plugin/tests/fixtures/semantic-tokens/` in that release. The component
was built against `openidea:plugin@1.22.0`; its Git blob is
`c6ee529764413492b06065534a2d8fbd29cc13a7`. Its PHP provider source is `src/lib.rs`
in the release's fixture directory.

Keep this component frozen. There is no `Cargo.toml` here so `plugins/build.sh`
will not rebuild it; use the sibling `semantic-tokens` fixture for current SDK
builds. Both fixtures use the same plugin ID, so install them in separate hosts.
