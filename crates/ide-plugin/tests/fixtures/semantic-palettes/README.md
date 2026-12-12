# Semantic palettes test fixture

This fixture uses the Rust SDK's `PaletteSemanticTokens` provider in plain text, with no language server or additional capabilities. Install it as a development plugin from this directory, or build it with `plugins/build.sh crates/ide-plugin/tests/fixtures/semantic-palettes` at the repository root.

In a `.txt` file, use the exact line `abcdefghijklmnopqrstuvwxyz012345 legacy unmarked`. The first 32 characters use different palette entries, `legacy` is a regular property token, and `unmarked` stays plain. `overlap`, `invalid`, and `😀漢` on their own lines exercise precedence, invalid references and ranges, and UTF-16 boundaries. All other lines are unchanged.

The minimum contrast ratios of the 32 declared entries against the default editor backgrounds are 4.81:1 on Islands Light (`#FFFFFF`) and 4.88:1 on Islands Dark (`#191A1C`). This does not guarantee contrast on selection, diff, or other theme backgrounds.
