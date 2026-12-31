use super::*;

struct LayoutHarness {
    fonts: Assets<Font>,
    font: Handle<Font>,
    pipeline: TextPipeline,
    font_system: CosmicFontSystem,
}

impl LayoutHarness {
    fn new() -> Self {
        Self::with_face(include_bytes!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/crates/ui_core/src/fonts/NotoSansMono-Regular.ttf"
        )))
    }

    fn with_face(face: &[u8]) -> Self {
        let mut fonts = Assets::default();
        let font = fonts.add(Font::try_from_bytes(face.to_vec()).unwrap());
        Self {
            fonts,
            font,
            pipeline: TextPipeline::default(),
            font_system: CosmicFontSystem::default(),
        }
    }

    fn shape(
        &mut self,
        text: &str,
        line_count: Option<i32>,
        width: Option<f32>,
        justify: JustifyText,
    ) -> LaidOutText {
        self.shape_spaced(text, line_count, width, justify, 0.0)
    }

    fn shape_spaced(
        &mut self,
        text: &str,
        line_count: Option<i32>,
        width: Option<f32>,
        justify: JustifyText,
        line_gap: f32,
    ) -> LaidOutText {
        let spans = [(
            TextSpan::new(text),
            TextFont {
                font: self.font.clone(),
                font_size: 20.0,
                ..default()
            },
            TextColor(Color::WHITE),
            Some(TextExtras {
                underline: true,
                strike: true,
                mark: Some(Color::BLACK),
                ..default()
            }),
        )];
        layout_text(
            Entity::PLACEHOLDER,
            &spans,
            justify,
            if width.is_some() {
                LineBreak::WordOrCharacter
            } else {
                LineBreak::NoWrap
            },
            width,
            line_count,
            line_gap,
            20.0,
            10.0,
            true,
            &mut self.pipeline,
            &self.fonts,
            &mut self.font_system,
        )
        .unwrap()
    }

    /// `text` at size 20 with `spacing` pixels between its characters.
    fn shape_letters(
        &mut self,
        text: &str,
        spacing: f32,
        width: Option<f32>,
        justify: JustifyText,
    ) -> LaidOutText {
        let extras = TextExtras {
            underline: true,
            letter_spacing: spacing,
            ..default()
        };
        self.lay_out(&[(text, 20.0, Some(extras))], width, justify)
    }

    /// One line of spans at their own sizes, rastered at 20.
    fn shape_sized(&mut self, spans: &[(&str, f32)]) -> LaidOutText {
        let spans = spans
            .iter()
            .map(|(text, size)| (*text, *size, None))
            .collect::<Vec<_>>();
        self.lay_out(&spans, None, JustifyText::Left)
    }

    fn lay_out(
        &mut self,
        spans: &[(&str, f32, Option<TextExtras>)],
        width: Option<f32>,
        justify: JustifyText,
    ) -> LaidOutText {
        let spans = spans
            .iter()
            .map(|(text, size, extras)| {
                (
                    TextSpan::new(*text),
                    TextFont {
                        font: self.font.clone(),
                        font_size: *size,
                        ..default()
                    },
                    TextColor(Color::WHITE),
                    *extras,
                )
            })
            .collect::<Vec<_>>();
        layout_text(
            Entity::PLACEHOLDER,
            &spans,
            justify,
            if width.is_some() {
                LineBreak::WordOrCharacter
            } else {
                LineBreak::NoWrap
            },
            width,
            None,
            0.0,
            20.0,
            10.0,
            true,
            &mut self.pipeline,
            &self.fonts,
            &mut self.font_system,
        )
        .unwrap()
    }
}

fn assert_visible_prefix(limited: &LaidOutText, complete: &LaidOutText) {
    assert_eq!(
        limited.size, complete.size,
        "line visibility must not reflow alignment"
    );
    assert_eq!(limited.effective_pt, complete.effective_pt);
    assert_eq!(limited.opaque, complete.opaque);
    for (actual, expected) in limited.glyphs.iter().zip(&complete.glyphs) {
        assert_eq!(actual.key, expected.key);
        assert_eq!(actual.pen, expected.pen);
        assert_eq!(actual.color, expected.color);
    }
    for (actual, expected) in limited.bars.iter().zip(&complete.bars) {
        assert_eq!(actual.min, expected.min);
        assert_eq!(actual.max, expected.max);
        assert_eq!(actual.z, expected.z);
        assert_eq!(actual.color, expected.color);
    }
}

#[test]
fn line_count_caps_explicit_lines_and_their_decorations_without_realigning() {
    let mut harness = LayoutHarness::new();
    for justify in [JustifyText::Left, JustifyText::Center, JustifyText::Right] {
        let complete = harness.shape("first\nsecond\nthird\nfourth", None, None, justify);
        let limited = harness.shape("first\nsecond\nthird\nfourth", Some(2), None, justify);
        let visible = harness.shape("first\nsecond", None, None, justify);
        assert!(complete.glyphs.len() > visible.glyphs.len());
        assert_eq!(complete.bars.len(), 12);
        assert_eq!(
            limited.glyphs.len(),
            visible.glyphs.len(),
            "only first and second are emitted"
        );
        assert_eq!(
            limited.bars.len(),
            6,
            "only their three decorations are emitted"
        );
        assert_visible_prefix(&limited, &complete);
    }
}

#[test]
fn line_count_caps_wrapped_visual_lines_instead_of_source_newlines() {
    let mut harness = LayoutHarness::new();
    let single = harness.shape("A", None, None, JustifyText::Left);
    let width = Some(single.size.x + 0.01);
    let complete = harness.shape("ABCDEF", None, width, JustifyText::Left);
    let limited = harness.shape("ABCDEF", Some(2), width, JustifyText::Left);
    assert_eq!(complete.glyphs.len(), 6);
    assert_eq!(complete.bars.len(), 18, "one character per wrapped line");
    assert_eq!(limited.glyphs.len(), 2);
    assert_eq!(limited.bars.len(), 6);
    assert_visible_prefix(&limited, &complete);
}

#[test]
fn line_count_defaults_zero_and_negative_values_keep_the_visibility_contract() {
    let mut harness = LayoutHarness::new();
    let complete = harness.shape("A\nB\nC", None, None, JustifyText::Left);
    for count in [0, i32::MAX] {
        let actual = harness.shape("A\nB\nC", Some(count), None, JustifyText::Left);
        assert_eq!(actual.glyphs.len(), 3);
        assert_eq!(actual.bars.len(), 9);
        assert_visible_prefix(&actual, &complete);
    }
    for count in [1, -1, i32::MIN] {
        let actual = harness.shape("A\nB\nC", Some(count), None, JustifyText::Left);
        assert_eq!(actual.glyphs.len(), 1);
        assert_eq!(actual.bars.len(), 3);
        assert_visible_prefix(&actual, &complete);
    }
}

#[test]
fn line_count_counts_empty_visual_lines() {
    let mut harness = LayoutHarness::new();
    let complete = harness.shape("A\n\nB\nC", None, None, JustifyText::Left);
    let limited = harness.shape("A\n\nB\nC", Some(2), None, JustifyText::Left);
    assert_eq!(complete.glyphs.len(), 3);
    assert_eq!(
        limited.glyphs.len(),
        1,
        "the empty second line consumes the cap"
    );
    assert_eq!(limited.bars.len(), 3);
    assert_visible_prefix(&limited, &complete);
}

#[test]
fn line_spacing_goes_between_lines_only() {
    let mut harness = LayoutHarness::new();
    let gap = 7.0;

    // one line: nothing moves and the block keeps its size
    let plain = harness.shape("first", None, None, JustifyText::Left);
    let spaced = harness.shape_spaced("first", None, None, JustifyText::Left, gap);
    assert_visible_prefix(&spaced, &plain);

    // two lines: the second line, its glyphs and bars move down by the gap, and the block grows
    // by it
    let plain = harness.shape("A\nB", None, None, JustifyText::Left);
    let spaced = harness.shape_spaced("A\nB", None, None, JustifyText::Left, gap);
    assert_eq!(spaced.size, plain.size + Vec2::new(0.0, gap));
    assert_eq!(spaced.glyphs[0].pen, plain.glyphs[0].pen);
    assert_eq!(
        spaced.glyphs[1].pen,
        plain.glyphs[1].pen + Vec2::new(0.0, gap)
    );
    for (spaced, plain) in spaced.bars[..3].iter().zip(&plain.bars[..3]) {
        assert_eq!(spaced.min, plain.min);
        assert_eq!(spaced.max, plain.max);
    }
    for (spaced, plain) in spaced.bars[3..].iter().zip(&plain.bars[3..]) {
        assert_eq!(spaced.min, plain.min + Vec2::new(0.0, gap));
        assert_eq!(spaced.max, plain.max + Vec2::new(0.0, gap));
    }
}

#[test]
fn every_size_shares_one_raster() {
    let mut harness = LayoutHarness::new();
    let text = harness.shape_sized(&[("a", 20.0), ("a", 50.0), ("a", 7.5)]);
    assert_eq!(text.glyphs.len(), 3);
    // one raster, scaled to each span's size
    assert!(text
        .glyphs
        .iter()
        .all(|glyph| glyph.key == text.glyphs[0].key));
    let scales = text
        .glyphs
        .iter()
        .map(|glyph| glyph.scale)
        .collect::<Vec<_>>();
    assert_eq!(scales, [1.0, 2.5, 0.375]);
}

#[test]
fn glyphs_kept_apart_leave_the_familys_atlas() {
    let mut harness = LayoutHarness::new();
    let mut text = harness.shape_sized(&[("ab", 20.0), ("cd", 20.0), ("e", 20.0)]);
    let keys = text
        .glyphs
        .iter()
        .map(|glyph| glyph.key)
        .collect::<Vec<_>>();

    text.keep_apart(|span| span == 1);

    let keys_of =
        |glyphs: &[LaidOutGlyph]| glyphs.iter().map(|glyph| glyph.key).collect::<Vec<_>>();
    assert_eq!(keys_of(&text.apart), keys[2..4]);
    assert_eq!(keys_of(&text.glyphs), [keys[0], keys[1], keys[4]]);
    let family = AtlasGlyphUse::new(AtlasKey::Builtin(FontName::Mono), [&text]);
    assert_eq!(family.glyphs, keys_of(&text.glyphs));
}

#[test]
fn a_huge_size_lays_out() {
    let mut harness = LayoutHarness::new();
    let text = harness.shape_sized(&[("a", 1e30)]);
    assert_eq!(
        text.glyphs[0].key,
        harness.shape_sized(&[("a", 20.0)]).glyphs[0].key
    );
}

/// The pens of a block's glyphs along x.
fn pens(text: &LaidOutText) -> Vec<f32> {
    text.glyphs.iter().map(|glyph| glyph.pen.x).collect()
}

#[test]
fn letter_spacing_goes_between_characters_only() {
    let mut harness = LayoutHarness::new();
    let plain = harness.shape_letters("ABCD", 0.0, None, JustifyText::Left);
    for spacing in [-3.0, 5.0] {
        let spaced = harness.shape_letters("ABCD", spacing, None, JustifyText::Left);
        for (ix, (spaced, plain)) in spaced.glyphs.iter().zip(&plain.glyphs).enumerate() {
            assert_eq!(spaced.key, plain.key);
            assert_eq!(spaced.pen.y, plain.pen.y);
            let moved = spaced.pen.x - plain.pen.x;
            // a pen is a whole pixel
            assert!((moved - ix as f32 * spacing).abs() <= 1.0, "{ix}: {moved}");
        }
        // three spaces between four letters, under the line too
        let grown = 3.0 * spacing;
        assert!((spaced.size.x - plain.size.x - grown).abs() < 0.01);
        assert_eq!(spaced.size.y, plain.size.y);
        assert!((spaced.bars[0].max.x - plain.bars[0].max.x - grown).abs() < 0.01);
    }
}

#[test]
fn letter_spacing_justifies_and_wraps_the_spaced_line() {
    let mut harness = LayoutHarness::new();
    let plain = harness.shape_letters("ABCD", 0.0, None, JustifyText::Left);
    let spaced = harness.shape_letters("ABCD", -3.0, None, JustifyText::Left);

    // the spaced line ends where the box does
    let width = Some(200.0);
    let right = harness.shape_letters("ABCD", -3.0, width, JustifyText::Right);
    assert!((right.bars[0].max.x - 200.0).abs() < 0.01);
    let center = harness.shape_letters("ABCD", -3.0, width, JustifyText::Center);
    let middle = (center.bars[0].min.x + center.bars[0].max.x) / 2.0;
    assert!((middle - 100.0).abs() < 0.01);

    // a box the text only fits when tightened keeps it on one line
    let width = Some((plain.size.x + spaced.size.x) / 2.0);
    let wrapped = harness.shape_letters("ABCD", 0.0, width, JustifyText::Left);
    assert!(wrapped.size.y > plain.size.y);
    let fits = harness.shape_letters("ABCD", -3.0, width, JustifyText::Left);
    assert_eq!(fits.size.y, plain.size.y);
    assert_eq!(pens(&fits), pens(&spaced));
}

#[test]
fn spaced_lines_sit_where_the_unspaced_do() {
    let mut harness = LayoutHarness::new();
    for justify in [JustifyText::Left, JustifyText::Center, JustifyText::Right] {
        let plain = harness.shape_letters("AB\n\nCDE", 0.0, None, justify);
        // too little to move a pen
        let spaced = harness.shape_letters("AB\n\nCDE", 0.0001, None, justify);
        assert_eq!(spaced.size.y, plain.size.y);
        for (spaced, plain) in spaced.glyphs.iter().zip(&plain.glyphs) {
            assert_eq!(spaced.pen, plain.pen, "{justify:?}");
        }
        assert_eq!(spaced.bars.len(), plain.bars.len());
    }
}

#[test]
fn a_spaced_line_with_no_box_fills_its_own_width() {
    let mut harness = LayoutHarness::new();
    for justify in [JustifyText::Left, JustifyText::Center, JustifyText::Right] {
        for spacing in [-3.0, 5.0] {
            let text = harness.shape_letters("ABCD", spacing, None, justify);
            let bar = &text.bars[0];
            assert!(bar.min.x.abs() < 0.01, "{justify:?} {spacing}");
            assert!(
                (bar.max.x - text.size.x).abs() < 0.01,
                "{justify:?} {spacing}"
            );
        }
    }
}

#[test]
fn a_word_wraps_without_the_space_after_its_last_letter() {
    let mut harness = LayoutHarness::new();
    let word = harness.shape_letters("HELLO", 5.0, None, JustifyText::Left);
    let width = word.size.x + 1.0;

    let text = harness.shape_letters("HELLO WORLD", 5.0, Some(width), JustifyText::Left);
    assert_eq!(text.size.y, word.size.y * 2.0, "one word on each line");

    // the line ends at its last letter, and the word starts where it does alone
    let text = harness.shape_letters("HELLO WORLD", 5.0, Some(width), JustifyText::Right);
    for (wrapped, alone) in text.glyphs.iter().zip(&word.glyphs) {
        assert!((wrapped.pen.x - alone.pen.x - 1.0).abs() <= 1.0);
    }
}

#[test]
fn right_to_left_letters_are_spaced_between_them() {
    let mut harness = LayoutHarness::new();
    let hebrew = "\u{5d0}\u{5d1}\u{5d2}\u{5d3}";
    let plain = harness.shape_letters(hebrew, 0.0, None, JustifyText::Left);
    let spaced = harness.shape_letters(hebrew, 5.0, None, JustifyText::Left);
    assert!((spaced.size.x - plain.size.x - 15.0).abs() < 0.01);
    let (plain, spaced) = (pens(&plain), pens(&spaced));
    assert!(plain[0] > plain[3], "the first letter is the rightmost");
    // the last letter stays at the left edge, and each one before it is a space further right
    for (ix, (spaced, plain)) in spaced.iter().zip(&plain).enumerate() {
        let moved = spaced - plain;
        assert!(
            (moved - (3 - ix) as f32 * 5.0).abs() <= 1.0,
            "{ix}: {moved}"
        );
    }
}

/// How far each glyph of a line of `parts`, each with its letter spacing, sits to the right of
/// where it does unspaced, in the order they are read.
fn moved(harness: &mut LayoutHarness, parts: &[(&str, f32)]) -> Vec<f32> {
    let mut lay_out = |spaced: bool| {
        let spans = parts
            .iter()
            .map(|(text, spacing)| {
                let extras = TextExtras {
                    letter_spacing: if spaced { *spacing } else { 0.0 },
                    ..default()
                };
                (*text, 20.0, Some(extras))
            })
            .collect::<Vec<_>>();
        let mut glyphs = harness.lay_out(&spans, None, JustifyText::Left).glyphs;
        // spans are laid out in the order they are read, and so are the letters of one that runs
        // to the right; the callers' other ones have a letter each
        glyphs.sort_by_key(|glyph| glyph.span);
        glyphs
    };
    let (plain, spaced) = (lay_out(false), lay_out(true));
    assert_eq!(plain.len(), spaced.len());
    let moved = spaced.iter().zip(&plain).map(|(spaced, plain)| {
        assert_eq!(spaced.key, plain.key);
        spaced.pen.x - plain.pen.x
    });
    moved.collect()
}

fn assert_moved(moved: &[f32], expected: &[f32]) {
    assert_eq!(moved.len(), expected.len(), "{moved:?}");
    for (moved_by, expected_by) in moved.iter().zip(expected) {
        // a pen is a whole pixel
        assert!(
            (moved_by - expected_by).abs() <= 1.0,
            "{moved:?} is not {expected:?}"
        );
    }
}

#[test]
fn letters_against_the_line_are_spaced_between_them() {
    let mut harness = LayoutHarness::new();
    // the last letter read is the leftmost, and has no space of its own
    let parts = [
        ("A", 0.0),
        ("\u{5d0}", 10.0),
        ("\u{5d1}", 10.0),
        ("\u{5d2}", 0.0),
        ("B", 0.0),
    ];
    assert_moved(
        &moved(&mut harness, &parts),
        &[0.0, 20.0, 10.0, 0.0, 20.0],
    );
    // a line that runs to the left, whose Latin word is at its left edge
    let parts = [
        ("\u{5d0}", 0.0),
        ("\u{5d1}", 0.0),
        ("A", 10.0),
        ("B", 10.0),
        ("C", 0.0),
    ];
    assert_moved(
        &moved(&mut harness, &parts),
        &[20.0, 20.0, 0.0, 10.0, 20.0],
    );
}

#[test]
fn a_mark_stays_on_its_spaced_letter() {
    let mut harness = LayoutHarness::with_face(include_bytes!(concat!(
        env!("DCL_ONE_ROOT"),
        "/rendering/bevy-explorer/source/crates/ui_core/src/fonts/NotoSans-Regular.ttf"
    )));
    // no single character is this letter with this mark
    let parts = [("x\u{302}y", 10.0)];
    assert_moved(&moved(&mut harness, &parts), &[0.0, 0.0, 10.0]);
}

#[test]
fn letters_held_apart_are_spaced_where_they_would_join() {
    let mut harness = LayoutHarness::with_face(include_bytes!(concat!(
        env!("DCL_ONE_ROOT"),
        "/rendering/bevy-explorer/source/crates/ui_core/src/fonts/NotoSerif-Bold.ttf"
    )));
    let mut width = |text: &str, spacing: f32| {
        harness
            .shape_letters(text, spacing, None, JustifyText::Left)
            .size
            .x
    };
    // the face draws `ffi` as one glyph
    assert!((width("office", 5.0) - width("office", 0.0) - 15.0).abs() < 0.01);
    let apart = "of\u{200c}f\u{200c}ice";
    assert!((width(apart, 5.0) - width(apart, 0.0) - 25.0).abs() < 0.01);
}
