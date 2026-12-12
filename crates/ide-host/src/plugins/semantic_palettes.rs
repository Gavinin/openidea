use super::providers::{POINT_ID as PROVIDERS, ProviderKind, declares_provider};
use ide_core::Range;
use ide_extension::{ChangeListener, Disposable, ExtensionPoint, Manifest, Package, Placement, Prepared, decode};
use ide_lsp::types::{PluginSemanticPalette, PluginSemanticPaletteStyle as Style};
use ide_plugin::SemanticToken;
use parking_lot::RwLock;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

pub(super) const POINT_ID: &str = "semanticPalettes";
pub(super) const MARKER: &str = "openidea-palette-v1";
const MAX_PALETTES: usize = 8;
const MAX_SLOTS: usize = 64;
const MAX_STYLES: usize = 512;
const MAX_MARKS: usize = 65_536;

pub(super) fn opted_in(manifest: &Manifest) -> bool {
    manifest.contributes.contains_key(POINT_ID)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decl {
    id: String,
    light: Vec<String>,
    dark: Vec<String>,
}

fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=16).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..].iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn rgb(s: &str) -> Result<u32, String> {
    let hex = s.strip_prefix('#').filter(|hex| hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()));
    hex.and_then(|hex| u32::from_str_radix(hex, 16).ok()).ok_or_else(|| "expected a six-digit #RRGGBB color".into())
}

pub(super) struct Registration {
    generation: u64,
    manifest: Arc<Manifest>,
    slots: HashMap<String, Vec<Style>>,
    warned: AtomicBool,
}

impl Registration {
    pub(super) fn resolve(&self, token: SemanticToken) -> Option<Mark> {
        let [id, slot] = token.modifiers.as_slice() else { return None };
        // Shorter than the runtime's clipping limit; truncation cannot make these valid.
        if !valid_id(id)
            || slot.is_empty()
            || slot.len() > 2
            || (slot.len() > 1 && slot.starts_with('0'))
            || !slot.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let style = *self.slots.get(id)?.get(slot.parse::<usize>().ok()?)?;
        Some(Mark { range: token.range, style })
    }

    pub(super) fn warn_once(&self) {
        if !self.warned.swap(true, Ordering::Relaxed) {
            tracing::warn!(plugin = %self.manifest.id, self.generation, "ignored an invalid semantic palette mark");
        }
    }
}

#[derive(Default)]
pub(super) struct SemanticPalettes {
    registrations: RwLock<HashMap<String, Arc<Registration>>>,
    sequence: AtomicU64,
}

impl SemanticPalettes {
    pub(super) fn get(&self, pkg: &Package) -> Option<Arc<Registration>> {
        self.registrations.read().get(pkg.id()).filter(|reg| Arc::ptr_eq(&reg.manifest, &pkg.manifest)).cloned()
    }

    pub(super) fn is_current(&self, pkg: &Package, registration: &Registration) -> bool {
        self.registrations
            .read()
            .get(pkg.id())
            .is_some_and(|r| r.generation == registration.generation && Arc::ptr_eq(&r.manifest, &pkg.manifest))
    }

    pub(super) fn is_empty(&self) -> bool {
        self.registrations.read().is_empty()
    }

    fn add(
        self: &Arc<Self>,
        manifest: Arc<Manifest>,
        slots: HashMap<String, Vec<Style>>,
        changed: ChangeListener,
    ) -> Disposable {
        let plugin = manifest.id.clone();
        let generation = self.sequence.fetch_add(1, Ordering::Relaxed);
        self.registrations.write().insert(
            plugin.clone(),
            Arc::new(Registration { generation, manifest, slots, warned: AtomicBool::new(false) }),
        );
        changed(POINT_ID, &plugin);
        let store = Arc::downgrade(self);
        Disposable::new(move || {
            let Some(store) = store.upgrade() else { return };
            let removed = {
                let mut registrations = store.registrations.write();
                registrations.get(&plugin).is_some_and(|r| r.generation == generation)
                    && registrations.remove(&plugin).is_some()
            };
            if removed {
                changed(POINT_ID, &plugin);
            }
        })
    }
}

pub(super) struct SemanticPalettesPoint {
    store: Arc<SemanticPalettes>,
    changed: ChangeListener,
}

impl SemanticPalettesPoint {
    pub(super) fn new(store: Arc<SemanticPalettes>, changed: ChangeListener) -> Self {
        Self { store, changed }
    }
}

impl ExtensionPoint for SemanticPalettesPoint {
    fn id(&self) -> &'static str {
        POINT_ID
    }

    fn placement(&self) -> Placement {
        Placement::Workspace
    }

    fn declarations(&self, pkg: &Package) -> Vec<toml::Value> {
        pkg.manifest.contributes.get(POINT_ID).cloned().into_iter().collect()
    }

    fn prepare(&self, pkg: &Package, decl: toml::Value) -> Result<Prepared, String> {
        pkg.manifest.needs_api("contributes.semanticPalettes", 24)?;
        if pkg.manifest.wasm.is_none() {
            return Err("semantic palettes need code (`wasm`)".into());
        }
        if !declares_provider(pkg, ProviderKind::SemanticTokens)? {
            return Err(format!("semantic palettes need a `semantic-tokens` provider in `contributes.{PROVIDERS}`"));
        }
        let items = match decl {
            toml::Value::Array(items) if (1..=MAX_PALETTES).contains(&items.len()) => items,
            table @ toml::Value::Table(_) => vec![table],
            _ => return Err(format!("expected 1–{MAX_PALETTES} semantic palette declarations")),
        };
        let mut slots = HashMap::new();
        let mut ids = Vec::new();
        for decl in items {
            let d: Decl = decode(POINT_ID, decl)?;
            if !valid_id(&d.id) {
                return Err(format!("invalid palette id {:?}: expected 1–16 bytes matching [a-z][a-z0-9-]*", d.id));
            }
            if slots.contains_key(&d.id) {
                return Err(format!("duplicate palette id {:?}", d.id));
            }
            if !(1..=MAX_SLOTS).contains(&d.light.len()) || d.light.len() != d.dark.len() {
                return Err(format!(
                    "palette {:?}: `light` and `dark` must have the same length (1–{MAX_SLOTS})",
                    d.id
                ));
            }
            let colors = d
                .light
                .iter()
                .zip(&d.dark)
                .map(|(light, dark)| Ok(Style { light: rgb(light)?, dark: rgb(dark)? }))
                .collect::<Result<Vec<_>, String>>()?;
            ids.push(d.id.clone());
            slots.insert(d.id, colors);
        }
        let (store, manifest, changed) = (self.store.clone(), pkg.manifest.clone(), self.changed.clone());
        Ok(Prepared::new(ids.join(", "), move || Ok(store.add(manifest, slots, changed))))
    }
}

pub(super) struct Mark {
    pub range: Range,
    pub style: Style,
}

struct LineBounds {
    len: u32,
    inside_surrogate: Vec<u32>,
}

impl LineBounds {
    fn new(text: &str) -> Self {
        let mut out = Self { len: 0, inside_surrogate: Vec::new() };
        for c in text.chars() {
            if c.len_utf16() == 2 {
                out.inside_surrogate.push(out.len + 1);
            }
            out.len += c.len_utf16() as u32;
        }
        out
    }

    fn contains(&self, start: u32, end: u32) -> bool {
        end <= self.len
            && self.inside_surrogate.binary_search(&start).is_err()
            && self.inside_surrogate.binary_search(&end).is_err()
    }
}

pub(super) fn encode<'a>(
    text: &str,
    base_count: usize,
    batches: impl Iterator<Item = (&'a Registration, &'a [Mark])> + Clone,
    retry: bool,
) -> Option<PluginSemanticPalette> {
    let budget = MAX_MARKS.saturating_sub(base_count);
    let mut out = PluginSemanticPalette { version: 1, styles: Vec::new(), data: Vec::new(), retry };
    if budget == 0 {
        return retry.then_some(out);
    }
    let needed: BTreeSet<_> = batches
        .clone()
        .flat_map(|(_, marks)| {
            marks.iter().filter_map(|mark| {
                let (s, e) = (mark.range.start, mark.range.end);
                (s.line == e.line && s.col < e.col).then_some(s.line)
            })
        })
        .collect();
    let mut needed = needed.into_iter().peekable();
    let mut lines = HashMap::new();
    for (line, text) in (0u32..).zip(text.split('\n')) {
        let Some(&next) = needed.peek() else { break };
        if line == next {
            needed.next();
            lines.insert(line, LineBounds::new(text.strip_suffix('\r').unwrap_or(text)));
        }
    }

    let mut used = HashMap::new();
    let mut placed = BTreeMap::<(u32, u32), (u32, u32)>::new();
    'batches: for (registration, marks) in batches {
        for mark in marks {
            if placed.len() == budget {
                break 'batches;
            }
            let (s, e) = (mark.range.start, mark.range.end);
            if s.line != e.line || s.col >= e.col || !lines.get(&s.line).is_some_and(|line| line.contains(s.col, e.col))
            {
                registration.warn_once();
                continue;
            }
            if placed.range((s.line, 0)..=(s.line, s.col)).next_back().is_some_and(|(_, &(end, _))| end > s.col)
                || placed.range((s.line, s.col)..(s.line, e.col)).next().is_some()
            {
                continue;
            }
            let style = if let Some(&index) = used.get(&mark.style) {
                index
            } else if out.styles.len() < MAX_STYLES {
                let index = out.styles.len() as u32;
                out.styles.push(mark.style);
                used.insert(mark.style, index);
                index
            } else {
                continue;
            };
            placed.insert((s.line, s.col), (e.col, style));
        }
    }
    out.data = placed.into_iter().flat_map(|((line, start), (end, style))| [line, start, end - start, style]).collect();
    (retry || !out.data.is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::Pos;

    const MANIFEST: &str = r#"
        id = "test.palette"
        name = "Palette"
        version = "0.1.0"
        engines.openidea = "^1.24"
        wasm = "dist/plugin.wasm"
        [[contributes.providers]]
        kinds = ["semantic-tokens"]
        languages = ["plaintext"]
    "#;
    const PALETTE: &str = r##"
        [[contributes.semanticPalettes]]
        id = "same"
        light = ["#123456"]
        dark = ["#ABCDEF"]
    "##;

    fn package(src: &str) -> Package {
        Package::new(Manifest::parse(src).unwrap(), Default::default())
    }

    fn prepare(point: &SemanticPalettesPoint, pkg: &Package) -> Result<Prepared, String> {
        let mut declarations = point.declarations(pkg);
        assert_eq!(declarations.len(), 1);
        point.prepare(pkg, declarations.pop().unwrap())
    }

    #[test]
    fn declaration_is_validated_as_a_package_without_capabilities_or_assets() {
        let store = Arc::new(SemanticPalettes::default());
        let point = SemanticPalettesPoint::new(store.clone(), Arc::new(|_, _| {}));
        let src = format!("{MANIFEST}{PALETTE}");
        let valid = prepare(&point, &package(&src)).unwrap();
        assert_eq!(point.placement(), Placement::Workspace);
        assert!(valid.capabilities.is_empty() && valid.files.is_empty());
        assert!(store.is_empty());
        let too_many = (0..9).map(|i| PALETTE.replace("same", &format!("id-{i}"))).collect::<String>();
        let too_long = std::iter::repeat_n("\"#123456\"", 65).collect::<Vec<_>>().join(",");
        for (bad, expected) in [
            (src.replace("^1.24", "^1.23"), "new in plugin API 1.24"),
            (src.replace("wasm = \"dist/plugin.wasm\"", ""), "need code"),
            (src.replace("semantic-tokens", "hover"), "need a `semantic-tokens` provider"),
            (format!("{MANIFEST}{PALETTE}{PALETTE}"), "duplicate palette id"),
            (format!("{MANIFEST}{too_many}"), "expected 1–8"),
            (src.replace("id = \"same\"", "id = \"abcdefghijklmnopq\""), "invalid palette id"),
            (src.replace("id = \"same\"", "id = \"é\""), "invalid palette id"),
            (src.replace("[\"#123456\"]", "[]"), "same length"),
            (src.replace("\"#123456\"", &too_long), "same length"),
            (src.replace("#ABCDEF", "#abcdef00"), "six-digit"),
            (src.replace("#ABCDEF", "var(--color)"), "six-digit"),
            (src.replace("dark =", "drak ="), "unknown field"),
        ] {
            let err = prepare(&point, &package(&bad)).unwrap_err();
            assert!(err.contains(expected), "{err}: {bad}");
            assert!(store.is_empty());
        }
    }

    #[test]
    fn same_names_are_local_and_stale_disposers_do_not_remove_new_generations() {
        let store = Arc::new(SemanticPalettes::default());
        let changes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observe = changes.clone();
        let point = SemanticPalettesPoint::new(
            store.clone(),
            Arc::new(move |id, _| {
                assert_eq!(id, POINT_ID);
                observe.fetch_add(1, Ordering::Relaxed);
            }),
        );
        let src = format!("{MANIFEST}{PALETTE}");
        let old = package(&src);
        let newer = package(&src.replace("#123456", "#234567"));
        let other = package(&src.replace("test.palette", "test.other").replace("#123456", "#345678"));
        let commit = |pkg| (prepare(&point, pkg).unwrap().commit)().unwrap();
        let old_dispose = commit(&old);
        let old_reg = store.get(&old).unwrap();
        let new_dispose = commit(&newer);
        let _other = commit(&other);
        assert!(store.get(&old).is_none());
        assert!(!store.is_current(&old, &old_reg));
        assert_eq!(store.get(&newer).unwrap().slots["same"][0].light, 0x234567);
        assert_eq!(store.get(&other).unwrap().slots["same"][0].light, 0x345678);
        drop(old_dispose);
        assert_eq!(changes.load(Ordering::Relaxed), 3);
        assert!(store.get(&newer).is_some());
        drop(new_dispose);
        assert_eq!(changes.load(Ordering::Relaxed), 4);
        assert!(store.get(&newer).is_none() && store.get(&other).is_some());
    }

    fn registration() -> Registration {
        Registration {
            generation: 0,
            manifest: package(MANIFEST).manifest,
            slots: HashMap::from([("same".into(), vec![Style { light: 1, dark: 2 }; MAX_SLOTS])]),
            warned: AtomicBool::new(false),
        }
    }

    #[test]
    fn raw_marker_fields_must_be_exact_and_in_bounds() {
        let reg = registration();
        let resolve = |modifiers: &[&str]| {
            reg.resolve(SemanticToken {
                kind: MARKER.into(),
                range: Range::new(Pos::new(0, 0), Pos::new(0, 1)),
                modifiers: modifiers.iter().map(|s| (*s).into()).collect(),
            })
        };
        for fields in [
            &[][..],
            &["same"],
            &["same", "0", "x"],
            &["Same", "0"],
            &["other", "0"],
            &["same", "00"],
            &["same", "+1"],
            &["same", " 1"],
            &["same", "64"],
            &["same", "00000000000000000000000000000000"],
            &["same0000000000000000000000000000", "0"],
        ] {
            assert!(resolve(fields).is_none(), "{fields:?}");
        }
        assert!(resolve(&["same", "0"]).is_some());
        assert!(resolve(&["same", "63"]).is_some());
    }

    fn mark(line: u32, from: u32, to: u32, color: u32) -> Mark {
        Mark { range: Range::new(Pos::new(line, from), Pos::new(line, to)), style: Style { light: color, dark: color } }
    }

    #[test]
    fn valid_utf16_intervals_win_in_provider_then_guest_order() {
        let a = registration();
        let b = registration();
        let first = [mark(1, 1, 2, 5), mark(1, 2, 3, 2), mark(0, 1, 3, 3), mark(0, 2, 4, 4)];
        let second = [mark(0, 0, 2, 4), mark(0, 0, 1, 2), mark(0, 3, 4, 2), mark(0, 4, 5, 4), mark(2, 0, 1, 4)];
        let result =
            encode("abcd\r\n😀漢", 0, [(&a, first.as_slice()), (&b, second.as_slice())].into_iter(), false).unwrap();
        assert_eq!(result.styles.iter().map(|s| s.light).collect::<Vec<_>>(), [2, 3]);
        assert_eq!(result.data, [0, 0, 1, 0, 0, 1, 2, 1, 0, 3, 1, 0, 1, 2, 1, 0]);
        assert!(a.warned.load(Ordering::Relaxed) && b.warned.load(Ordering::Relaxed));
    }

    #[test]
    fn unused_styles_and_exhausted_budget_do_not_occupy_a_range() {
        let reg = registration();
        let mut marks: Vec<_> =
            (0..MAX_MARKS as u32).map(|i| mark(0, i, i + 1, i.min(MAX_STYLES as u32 - 1))).collect();
        // The 513th style must not displace the mark using an existing style at that position.
        marks.insert(MAX_STYLES, mark(0, MAX_STYLES as u32, MAX_STYLES as u32 + 1, MAX_STYLES as u32));
        let text = "x".repeat(MAX_MARKS);
        let batches = std::iter::once((&reg, marks.as_slice()));
        let result = encode(&text, 1, batches.clone(), false).unwrap();
        assert_eq!(result.styles.len(), MAX_STYLES);
        assert_eq!(result.data.len() / 4, MAX_MARKS - 1);
        assert_eq!(result.data[4 * MAX_STYLES + 3], MAX_STYLES as u32 - 1);
        assert!(encode(&text, MAX_MARKS, batches.clone(), false).is_none());
        let retry = encode(&text, MAX_MARKS, batches, true).unwrap();
        assert!(retry.retry && retry.data.is_empty() && retry.styles.is_empty());
    }
}
