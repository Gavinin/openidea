use openidea_plugin::semantic_tokens::{
    Document, PaletteId, PaletteSemanticToken, PaletteSemanticTokens, PaletteSlot, PaletteToken, SemanticToken,
    TokenKind,
};
use openidea_plugin::{Error, Invocation, Plugin, Position, Range, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

fn range(line: u32, from: u32, to: u32) -> Range {
    Range { start: Position { line, character: from }, end: Position { line, character: to } }
}

impl PaletteSemanticTokens for Fixture {
    fn palette_semantic_tokens(&mut self, doc: &Document) -> Vec<PaletteSemanticToken> {
        use PaletteSemanticToken::{Palette, Standard};
        let mut out = Vec::new();
        for (line, text) in (0..).zip(doc.text.lines()) {
            let mark = |from, to, id, slot| {
                Palette(PaletteToken::new(
                    range(line, from, to),
                    PaletteId::new(id).unwrap(),
                    PaletteSlot::new(slot).unwrap(),
                ))
            };
            match text {
                "abcdefghijklmnopqrstuvwxyz012345 legacy unmarked" => {
                    out.extend((0..32).map(|i| mark(i, i + 1, "identifiers", i as usize)));
                    out.push(Standard(SemanticToken::new(range(line, 33, 39), TokenKind::Property)));
                }
                "overlap" => out.extend([
                    mark(0, 4, "identifiers", 0),
                    mark(2, 6, "identifiers", 1),
                    mark(4, 7, "identifiers", 2),
                ]),
                "invalid" => {
                    let mut cross_line = range(line, 0, 1);
                    cross_line.end.line += 1;
                    out.extend([
                        mark(0, 1, "missing", 0),
                        mark(0, 1, "identifiers", 63),
                        mark(1, 1, "identifiers", 0),
                        mark(6, 8, "identifiers", 0),
                        Palette(PaletteToken::new(
                            cross_line,
                            PaletteId::new("identifiers").unwrap(),
                            PaletteSlot::new(0).unwrap(),
                        )),
                    ]);
                }
                "😀漢" => out.extend([mark(1, 2, "identifiers", 0), mark(2, 3, "identifiers", 3)]),
                _ => {}
            }
        }
        out
    }
}

register_plugin!(Fixture, palette_semantic_tokens);
