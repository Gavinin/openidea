use crate::common;
use ide_core::{DocId, IdeEvent, ServerId, event::LspRefreshKind};
use ide_host::plugins::{Consent, PluginHost, set_editor_providers};
use ide_host::{Host, HostConfig, ops};
use ide_jsonrpc::{Handler, Peer};
use ide_plugin::{Limits, ProviderDocument};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/semantic-tokens")
}

fn host(dir: &Path) -> PluginHost {
    let limits = Limits { edit_soft: Duration::from_secs(5), edit_hard: Duration::from_secs(10), ..Limits::default() };
    PluginHost::new(dir.join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap()
}

fn doc(dir: &Path, language: &str, text: &str) -> ProviderDocument {
    ProviderDocument { path: dir.join("Order.php"), language: language.into(), version: 1, text: text.into() }
}

const ORDER: &str =
    "<?php\nclass Order\n{\n    public function user() {}\n}\n$order->user;\n$order->total;\n$order->user();\n";

#[test]
fn relation_accesses_and_columns_get_their_own_kinds() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    host.install_from_dir(&fixture_dir(), &Consent::all()).unwrap();
    let tokens = host.provide_semantic_tokens(&doc(tmp.path(), "php", ORDER));
    let found: Vec<_> = tokens
        .iter()
        .map(|t| (t.range.start.line, t.range.start.col, t.range.end.line, t.range.end.col, t.kind.as_str()))
        .collect();
    assert_eq!(found, [(5, 8, 5, 12, "method"), (6, 8, 6, 13, "property")]);
    assert!(tokens.iter().all(|t| t.modifiers.is_empty()));
}

#[test]
fn only_declared_languages_are_asked() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    host.install_from_dir(&fixture_dir(), &Consent::all()).unwrap();
    assert!(host.provide_semantic_tokens(&doc(tmp.path(), "javascript", "a->b")).is_empty());
}

#[test]
fn the_kind_needs_plugin_api_1_3() {
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    let pkg = tmp.path().join("old");
    std::fs::create_dir_all(pkg.join("dist")).unwrap();
    std::fs::copy(fixture_dir().join("dist/plugin.wasm"), pkg.join("dist/plugin.wasm")).unwrap();
    let manifest = std::fs::read_to_string(fixture_dir().join("plugin.toml")).unwrap();
    std::fs::write(pkg.join("plugin.toml"), manifest.replace("\"^1.3\"", "\"^1.0\"")).unwrap();
    let err = host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("new in plugin API 1.3"), "{}", err.message);
}

const PALETTE_ID: &str = "test.semantic-palettes";
const COLORS: &str = "abcdefghijklmnopqrstuvwxyz012345 legacy unmarked";

fn palette_fixture() -> PathBuf {
    fixture_dir().with_file_name("semantic-palettes")
}

async fn trusted_project(host: &Host, window: &str, root: &Path, name: &str, text: &str) -> DocId {
    std::fs::create_dir_all(root).unwrap();
    let path = root.join(name);
    std::fs::write(&path, text).unwrap();
    let project = host.open_project(window, root).unwrap();
    project.lsp.set_servers_hook(Box::new(|_, _| vec![]));
    ops::project::project_trust_set(host, root.to_path_buf(), true, false).await.unwrap();
    ops::doc::doc_open(host, window, path).await.unwrap().id
}

async fn tokens(host: &Host, window: &str, doc: DocId) -> Value {
    serde_json::to_value(ops::lsp::lsp_semantic_tokens(host, window, doc).await.unwrap()).unwrap()
}

fn copy_palette(dir: &Path, edit: impl FnOnce(String) -> String) {
    std::fs::create_dir_all(dir.join("dist")).unwrap();
    std::fs::copy(palette_fixture().join("dist/plugin.wasm"), dir.join("dist/plugin.wasm")).unwrap();
    let manifest = std::fs::read_to_string(palette_fixture().join("plugin.toml")).unwrap();
    std::fs::write(dir.join("plugin.toml"), edit(manifest)).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn palettes_work_without_a_server_and_follow_lifecycle_on_the_execution_host() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let capture = events.clone();
    let app = Arc::new(Host::new(HostConfig {
        sink_for: Box::new(move |window| {
            let capture = capture.clone();
            let window = window.to_owned();
            Arc::new(move |event| {
                if matches!(event, IdeEvent::LspRefresh { kind: LspRefreshKind::SemanticTokens, server: ServerId(0) }) {
                    capture.lock().push(window.clone());
                }
            })
        }),
        ..common::host_config(&base)
    }));
    let doc = trusted_project(&app, "main", &base.join("project"), "colors.txt", COLORS).await;
    let edge = trusted_project(&app, "other", &base.join("other"), "edge.txt", "overlap\r\ninvalid\r\n😀漢").await;
    assert_eq!(tokens(&app, "main", doc).await, Value::Null);

    let plugins = Arc::new(host(&base));
    app.set_plugin_host(&plugins);
    let same_name = base.join("same-name");
    copy_palette(&same_name, |s| s.replace(PALETTE_ID, "test.other-palette").replace("#006747", "#123456"));
    plugins.install_from_dir(&palette_fixture(), &Consent::all()).unwrap();
    plugins.install_from_dir(&same_name, &Consent::all()).unwrap();
    plugins.flush_events();
    let mut refreshed = std::mem::take(&mut *events.lock());
    refreshed.sort();
    assert_eq!(refreshed, ["main", "other"], "one project refresh per batch");
    let first = tokens(&app, "main", doc).await;
    let palette = &first["pluginPalette"];
    assert_eq!(palette["version"], 1);
    assert_eq!(palette["styles"].as_array().unwrap().len(), 32);
    assert_eq!(palette["styles"][0], json!({"light": 0x006747, "dark": 0x65dba9}));
    assert_eq!(palette["data"], json!((0..32).flat_map(|i| [0, i, 1, i]).collect::<Vec<_>>()));
    assert!(palette.get("retry").is_none());
    assert_eq!(first["tokenTypes"], json!(["property"]));
    assert_eq!(first["data"], json!([0, 33, 6, 0, 0, 0, 33, 6, 0, 0]));

    let edge = tokens(&app, "other", edge).await;
    assert_eq!(edge["data"], json!([]));
    assert_eq!(edge["pluginPalette"]["data"], json!([0, 0, 4, 0, 0, 4, 3, 1, 2, 2, 1, 2]));
    for id in [PALETTE_ID, "test.other-palette"] {
        plugins.set_enabled(id, false).unwrap();
        let now = tokens(&app, "main", doc).await;
        if id == PALETTE_ID {
            assert_eq!(now["pluginPalette"]["styles"][0]["light"], 0x123456);
            assert_eq!(now["data"], json!([0, 33, 6, 0, 0]));
        } else {
            assert_eq!(now, Value::Null);
        }
    }
    plugins.flush_events();
    assert_eq!(events.lock().len(), 2, "disabling both coalesces again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_palette_is_not_run_for_another_project_or_a_restricted_document() {
    let _providers = common::editor_providers_guard();
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let app = Arc::new(Host::new(common::host_config(&base)));
    let root = base.join("project");
    let doc = trusted_project(&app, "main", &root, "colors.txt", COLORS).await;
    let other = trusted_project(&app, "other", &base.join("other"), "colors.txt", COLORS).await;
    copy_palette(&root.join(".openidea/plugins/palette"), |s| s);
    let plugins = Arc::new(host(&base));
    let weak = Arc::downgrade(&app);
    plugins.set_project_policy(Arc::new(move |path| weak.upgrade().is_some_and(|h| h.trust.trusted(path).unwrap())));
    plugins.sync_project(&root);
    plugins.grant(PALETTE_ID, &Consent::all()).unwrap();
    app.set_plugin_host(&plugins);
    assert!(tokens(&app, "main", doc).await.get("pluginPalette").is_some());
    assert_eq!(tokens(&app, "other", other).await, Value::Null);
    ops::project::project_trust_set(&app, root, false, false).await.unwrap();
    assert_eq!(tokens(&app, "main", doc).await, Value::Null);
    assert!(
        plugins
            .provide_semantic_tokens(&ProviderDocument {
                path: base.join("project/colors.txt"),
                language: "plaintext".into(),
                version: 1,
                text: COLORS.into(),
            })
            .is_empty()
    );
}

struct TokenServer;

impl Handler for TokenServer {
    fn on_notification(&self, _: &str, _: Value) {}

    fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
        Ok(match method {
            "initialize" => json!({"capabilities": {
                "textDocumentSync": 1,
                "semanticTokensProvider": {"full": true, "legend": {
                    "tokenTypes": ["variable", "property", "openidea-palette-v1"], "tokenModifiers": ["readonly"]
                }}
            }}),
            "textDocument/semanticTokens/full" => json!({
                "data": [0, 0, 5, 0, 0, 5, 8, 4, 1, 0, 1, 8, 5, 1, 0, 1, 8, 4, 2, 1],
                "pluginPalette": {"version": 1, "styles": [{"light": 0, "dark": 0}], "data": [0, 0, 5, 0]}
            }),
            _ => Value::Null,
        })
    }
}

struct ClearEditorProviders;
impl Drop for ClearEditorProviders {
    fn drop(&mut self) {
        set_editor_providers(None);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_frozen_released_guest_keeps_legacy_wire_output_and_merges_with_lsp() {
    let _providers = common::editor_providers_guard();
    let _clear = ClearEditorProviders;
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let app = Host::new(common::host_config(&base));
    let root = base.join("project");
    std::fs::create_dir(&root).unwrap();
    let path = root.join("Order.php");
    std::fs::write(&path, ORDER).unwrap();
    let project = app.open_project("main", &root).unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let (r, w) = stream.into_split();
        let _peer = Peer::connect(r, w, Arc::new(TokenServer));
        std::future::pending::<()>().await;
    });
    let cfg: ide_language::LanguageServerConfig =
        toml::from_str(&format!("name='semantic-test'\ncommand='no-process-required'\nconnect='127.0.0.1:{port}'"))
            .unwrap();
    project.lsp.set_servers_hook(Box::new(move |_, _| vec![cfg.clone()]));
    ops::project::project_trust_set(&app, root, true, false).await.unwrap();
    let doc = ops::doc::doc_open(&app, "main", path).await.unwrap().id;
    assert_eq!(
        tokens(&app, "main", doc).await,
        json!({
            "data": [0, 0, 5, 0, 0, 5, 8, 4, 1, 0, 6, 8, 5, 1, 0, 7, 8, 4, 2, 1],
            "tokenTypes": ["variable", "property", "openidea-palette-v1"], "tokenModifiers": ["readonly"]
        })
    );
    let plugins = Arc::new(host(&base));
    let released = fixture_dir().with_file_name("semantic-tokens-v1.22");
    plugins.install_from_dir(&released, &Consent::all()).unwrap();
    // The old editor-provider hookup remains sufficient for a released plugin.
    set_editor_providers(Some(&plugins));
    assert_eq!(
        tokens(&app, "main", doc).await,
        json!({
            "data": [0, 0, 5, 0, 0, 5, 8, 4, 3, 0, 6, 8, 5, 1, 0, 7, 8, 4, 2, 1],
            "tokenTypes": ["variable", "property", "openidea-palette-v1", "method"], "tokenModifiers": ["readonly"]
        })
    );
    task.abort();
}
