use crate::types::Range;

pub use crate::providers::Document;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum TokenKind {
    Namespace,
    Type,
    Class,
    Enum,
    Interface,
    Struct,
    TypeParameter,
    Parameter,
    Variable,
    Property,
    EnumMember,
    Event,
    Function,
    Method,
    Macro,
    Keyword,
    Modifier,
    Comment,
    String,
    Number,
    Regexp,
    Operator,
    Decorator,
}

impl TokenKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Namespace => "namespace",
            Self::Type => "type",
            Self::Class => "class",
            Self::Enum => "enum",
            Self::Interface => "interface",
            Self::Struct => "struct",
            Self::TypeParameter => "type-parameter",
            Self::Parameter => "parameter",
            Self::Variable => "variable",
            Self::Property => "property",
            Self::EnumMember => "enum-member",
            Self::Event => "event",
            Self::Function => "function",
            Self::Method => "method",
            Self::Macro => "macro",
            Self::Keyword => "keyword",
            Self::Modifier => "modifier",
            Self::Comment => "comment",
            Self::String => "string",
            Self::Number => "number",
            Self::Regexp => "regexp",
            Self::Operator => "operator",
            Self::Decorator => "decorator",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum TokenModifier {
    Declaration,
    Definition,
    Readonly,
    Static,
    Deprecated,
    Abstract,
    Async,
    Modification,
    Documentation,
    DefaultLibrary,
}

impl TokenModifier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Declaration => "declaration",
            Self::Definition => "definition",
            Self::Readonly => "readonly",
            Self::Static => "static",
            Self::Deprecated => "deprecated",
            Self::Abstract => "abstract",
            Self::Async => "async",
            Self::Modification => "modification",
            Self::Documentation => "documentation",
            Self::DefaultLibrary => "default-library",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SemanticToken {
    pub range: Range,
    pub kind: TokenKind,
    pub modifiers: Vec<TokenModifier>,
}

impl SemanticToken {
    pub fn new(range: Range, kind: TokenKind) -> Self {
        Self { range, kind, modifiers: Vec::new() }
    }

    pub fn modifier(mut self, modifier: TokenModifier) -> Self {
        self.modifiers.push(modifier);
        self
    }
}

pub trait SemanticTokens {
    fn semantic_tokens(&mut self, doc: &Document) -> Vec<SemanticToken>;
}

/// The ID of a palette declared in this plugin's `contributes.semanticPalettes`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct PaletteId(String);

impl PaletteId {
    /// Accepts 1–16 ASCII bytes, starting with a lowercase letter and followed
    /// by lowercase letters, digits, or hyphens.
    pub fn new(id: impl Into<String>) -> Option<Self> {
        let id = id.into();
        match id.as_bytes() {
            [b'a'..=b'z', rest @ ..]
                if rest.len() < 16 && rest.iter().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-')) =>
            {
                Some(Self(id))
            }
            _ => None,
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A zero-based entry in a palette. The host also checks the declared palette's length.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PaletteSlot(u8);

impl PaletteSlot {
    /// Accepts only indices `0..=63`.
    pub const fn new(index: usize) -> Option<Self> {
        if index <= 63 { Some(Self(index as u8)) } else { None }
    }

    pub const fn index(self) -> usize {
        self.0 as usize
    }
}

/// An independent foreground mark with a non-empty, single-line UTF-16 range.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaletteToken {
    pub range: Range,
    pub id: PaletteId,
    pub slot: PaletteSlot,
}

impl PaletteToken {
    pub fn new(range: Range, id: PaletteId, slot: PaletteSlot) -> Self {
        Self { range, id, slot }
    }
}

/// A standard semantic token or a reference to one of the plugin's palette entries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PaletteSemanticToken {
    Standard(SemanticToken),
    Palette(PaletteToken),
}

/// Supplies standard semantic tokens and independent palette marks in return order.
/// Register with `register_plugin!(T, palette_semantic_tokens)` instead of `semantic_tokens`.
pub trait PaletteSemanticTokens {
    fn palette_semantic_tokens(&mut self, doc: &Document) -> Vec<PaletteSemanticToken>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Position;

    #[test]
    fn names_follow_the_wit_vocabulary() {
        assert_eq!(TokenKind::TypeParameter.as_str(), "type-parameter");
        assert_eq!(TokenKind::EnumMember.as_str(), "enum-member");
        assert_eq!(TokenModifier::DefaultLibrary.as_str(), "default-library");
    }

    #[test]
    fn palette_constructors_match_the_wire_limits() {
        assert_eq!(PaletteId::new("outline-2").unwrap().as_str(), "outline-2");
        assert!(PaletteId::new("abcdefghijklmnop").is_some());
        for id in ["", "-outline", "2-outline", "Outline", "outline_2", "文", "abcdefghijklmnopq"] {
            assert!(PaletteId::new(id).is_none(), "{id}");
        }
        assert_eq!(PaletteSlot::new(0).unwrap().index(), 0);
        assert_eq!(PaletteSlot::new(63).unwrap().index(), 63);
        assert!(PaletteSlot::new(64).is_none());
    }

    #[test]
    fn a_token_collects_its_modifiers() {
        let range = Range { start: Position { line: 1, character: 2 }, end: Position { line: 1, character: 6 } };
        let token = SemanticToken::new(range, TokenKind::Method)
            .modifier(TokenModifier::Static)
            .modifier(TokenModifier::Deprecated);
        assert_eq!(token.modifiers, [TokenModifier::Static, TokenModifier::Deprecated]);
    }
}
