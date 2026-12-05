use bevy::{
    ecs::system::SystemParam,
    prelude::*,
    text::{cosmic_text::Cursor, ComputedTextBlock},
    window::PrimaryWindow,
};
use common::util::TryPushChildrenEx;
use dcl_component::proto_components::{
    sdk::components::{self, PbUiText},
    Color4DclToBevy,
};

use crate::{
    renderer_context::RendererSceneContext,
    update_scene::pointer_results::UiPointerTarget,
    update_world::{
        fonts::{SceneFontServer, TextFontFamily},
        text_shape::make_text_section,
    },
    SceneEntity,
};

use super::{ui_background::UiBackgroundMarker, UiLink, UiTransform};

#[derive(Clone, Debug, PartialEq)]
pub enum VAlign {
    Top,
    Middle,
    Bottom,
}

#[derive(Component, Clone, Debug)]
pub struct UiText {
    pub text: String,
    pub color: Color,
    pub h_align: JustifyText,
    pub v_align: VAlign,
    pub font: components::common::Font,
    pub font_src: Option<String>,
    pub font_size: f32,
    pub wrapping: bool,
}

impl From<PbUiText> for UiText {
    fn from(value: PbUiText) -> Self {
        let text_align = value
            .text_align
            .map(|_| value.text_align())
            .unwrap_or(components::common::TextAlignMode::TamMiddleCenter);

        Self {
            text: value.value.clone(),
            color: value
                .color
                .map(Color4DclToBevy::convert_srgba)
                .unwrap_or(Color::WHITE),
            h_align: match text_align {
                components::common::TextAlignMode::TamTopLeft
                | components::common::TextAlignMode::TamMiddleLeft
                | components::common::TextAlignMode::TamBottomLeft => JustifyText::Left,
                components::common::TextAlignMode::TamTopCenter
                | components::common::TextAlignMode::TamMiddleCenter
                | components::common::TextAlignMode::TamBottomCenter => JustifyText::Center,
                components::common::TextAlignMode::TamTopRight
                | components::common::TextAlignMode::TamMiddleRight
                | components::common::TextAlignMode::TamBottomRight => JustifyText::Right,
            },
            v_align: match text_align {
                components::common::TextAlignMode::TamTopLeft
                | components::common::TextAlignMode::TamTopCenter
                | components::common::TextAlignMode::TamTopRight => VAlign::Top,
                components::common::TextAlignMode::TamMiddleLeft
                | components::common::TextAlignMode::TamMiddleCenter
                | components::common::TextAlignMode::TamMiddleRight => VAlign::Middle,
                components::common::TextAlignMode::TamBottomLeft
                | components::common::TextAlignMode::TamBottomCenter
                | components::common::TextAlignMode::TamBottomRight => VAlign::Bottom,
            },
            font: value.font(),
            font_src: value.font_src.clone(),
            font_size: value.font_size.unwrap_or(10) as f32,
            wrapping: value
                .text_wrap
                .is_none_or(|w| w == components::TextWrap::TwWrap as i32),
        }
    }
}

/// Space outside a scene label's text box, in UI px. Every label carries the same margin and
/// [`LABEL_PADDING`] whichever way it is laid out, so giving a label a size changes where its
/// box sits, never the spacing around its text.
const LABEL_MARGIN: UiRect = UiRect {
    top: Val::Px(4.0),
    right: Val::Px(4.0),
    bottom: Val::Px(2.0),
    left: Val::Px(2.0),
};

/// Space between a scene label's text box and its glyphs, in UI px. See [`LABEL_MARGIN`].
const LABEL_PADDING: UiRect = UiRect {
    top: Val::Px(4.0),
    right: Val::Px(2.0),
    bottom: Val::Px(4.0),
    left: Val::Px(1.0),
};

#[derive(Component)]
pub struct UiTextMarker;

/// A text built before its font family was ready; rebuilt once it is, so the text picks up
/// the family's metrics.
#[derive(Component)]
pub struct UiTextFontPending(TextFontFamily);

pub fn retry_ui_text_fonts(
    mut commands: Commands,
    mut texts: Query<(Entity, &mut UiText, &UiTextFontPending)>,
    scene_fonts: SceneFontServer,
) {
    for (ent, mut ui_text, pending) in texts.iter_mut() {
        if scene_fonts.family_ready(&pending.0) {
            ui_text.set_changed();
            commands.entity(ent).remove::<UiTextFontPending>();
        }
    }
}

pub fn set_ui_text(
    mut commands: Commands,
    texts: Query<
        (Entity, &SceneEntity, &UiText, &UiTransform, &UiLink),
        Or<(Changed<UiText>, Changed<UiLink>)>,
    >,
    mut removed: RemovedComponents<UiText>,
    links: Query<&UiLink>,
    children: Query<&Children>,
    prev_texts: Query<&UiTextMarker>,
    mut node_style: Query<&mut Node>,
    mut scene_fonts: SceneFontServer,
    scenes: Query<&RendererSceneContext>,
) {
    for ent in removed.read() {
        let Ok(link) = links.get(ent) else {
            continue;
        };

        if let Ok(children) = children.get(link.ui_entity) {
            for child in children.iter().filter(|c| prev_texts.get(*c).is_ok()) {
                if let Ok(mut commands) = commands.get_entity(child) {
                    commands.despawn();
                }
            }
        }
    }

    for (ent, scene_ent, ui_text, ui_transform, link) in texts.iter() {
        debug!("{} added text {:?}", scene_ent.id, ui_text);

        // remove old text
        if let Ok(children) = children.get(link.ui_entity) {
            for child in children.iter().filter(|c| prev_texts.get(*c).is_ok()) {
                if let Ok(mut commands) = commands.get_entity(child) {
                    commands.despawn();
                }
            }
        }
        commands.entity(ent).try_remove::<UiTextFontPending>();

        if ui_text.text.is_empty() || ui_text.font_size <= 0.0 {
            continue;
        }

        let Ok(mut ent_cmds) = commands.get_entity(link.ui_entity) else {
            continue;
        };
        let Ok(scene) = scenes.get(scene_ent.root) else {
            continue;
        };
        let family = scene_fonts.family(
            scene_ent.root,
            &scene.hash,
            ui_text.font,
            ui_text.font_src.as_deref(),
        );

        let (text, links) = make_text_section(
            ui_text.text.as_str(),
            ui_text.font_size,
            ui_text
                .color
                .with_alpha(ui_text.color.alpha() * link.opacity.0),
            &family,
            &mut scene_fonts,
            ui_text.h_align,
            ui_text.wrapping,
        );
        if !scene_fonts.family_ready(&family) {
            ent_cmds
                .commands()
                .entity(ent)
                .try_insert(UiTextFontPending(family));
        }

        // text lays out in one of three ways:
        // a) an axis is auto (react-ecs sends every node's width as auto): the text sizes the entity
        //    and flows as an ordinary child, placed by the entity's own justify-content and
        //    align-items, so a label in a start-aligned column starts at the left edge; the text
        //    alignment acts only inside the text's box.
        // b) neither axis is given: the text takes no space; an absolute node holds it, aligned
        //    about the entity's centre by the text alignment.
        // c) otherwise (px or % on an axis, the other px, % or unset): the entity is a box the
        //    text aligns inside, by justify-content and align-items; an unset axis follows the
        //    content.
        // all three give the text's own box the same margin and padding.
        let axes = [ui_transform.size.width, ui_transform.size.height];
        let content_sized = axes.contains(&Some(Val::Auto));
        let no_size = axes.iter().all(Option::is_none);

        let inner_style = if content_sized {
            Node {
                position_type: PositionType::Relative,
                margin: LABEL_MARGIN,
                padding: LABEL_PADDING,
                ..Default::default()
            }
        } else if no_size {
            let half_if = |edge: bool| if edge { Val::Percent(50.0) } else { Val::Auto };
            Node {
                position_type: PositionType::Absolute,
                left: half_if(ui_text.h_align == JustifyText::Left),
                right: half_if(ui_text.h_align == JustifyText::Right),
                top: half_if(ui_text.v_align == VAlign::Top),
                bottom: half_if(ui_text.v_align == VAlign::Bottom),
                margin: LABEL_MARGIN,
                padding: LABEL_PADDING,
                ..Default::default()
            }
        } else {
            Node {
                position_type: PositionType::Relative,
                margin: LABEL_MARGIN,
                padding: LABEL_PADDING,
                ..Default::default()
            }
        };

        // content-sized text (a) takes its own size; otherwise the text's node takes the
        // entity's size on each given axis
        let axis_size = |v: Option<Val>| match v {
            Some(Val::Px(px)) if !content_sized => Val::Px(px),
            Some(Val::Percent(_)) if !content_sized => Val::Percent(100.0),
            _ => Val::Auto,
        };
        let width = axis_size(ui_transform.size.width);
        let height = axis_size(ui_transform.size.height);

        let text_element = ent_cmds
            .commands()
            .spawn((
                Node {
                    flex_direction: FlexDirection::Row,
                    justify_content: match ui_text.h_align {
                        JustifyText::Left => JustifyContent::FlexStart,
                        JustifyText::Center => JustifyContent::Center,
                        JustifyText::Right => JustifyContent::FlexEnd,
                        JustifyText::Justified => unreachable!(),
                    },
                    align_items: match ui_text.v_align {
                        VAlign::Top => AlignItems::FlexStart,
                        VAlign::Middle => AlignItems::Center,
                        VAlign::Bottom => AlignItems::FlexEnd,
                    },
                    width,
                    height,
                    // content-sized text follows the entity's own flex layout (a above);
                    // otherwise the text's node is horizontally centred in its entity
                    align_self: if content_sized {
                        AlignSelf::Auto
                    } else {
                        AlignSelf::FlexStart
                    },
                    margin: if content_sized {
                        UiRect::ZERO
                    } else {
                        UiRect::horizontal(Val::Auto)
                    },
                    ..Default::default()
                },
                UiTextMarker,
            ))
            .try_with_children(|c| {
                c.spawn(inner_style).try_with_children(|c| {
                    let mut inner_child = c.spawn((text, ZIndex(1)));
                    if !links.is_empty() {
                        inner_child.try_insert((
                            Interaction::default(),
                            TextLinks {
                                links,
                                source_entity: ent,
                            },
                        ));
                    }
                });
            })
            .id();

        ent_cmds.queue(place_text(text_element));

        // try and enforce wrapping ? not sure if this is a good idea but
        // without this we are not wrapping in some cases where foundation client does
        if ui_text.wrapping && ui_transform.max_size.width == Val::Auto {
            if let Ok(mut style) = node_style.get_mut(link.ui_entity) {
                style.max_width = Val::Percent(100.0);
            }
        }
    }
}

/// Puts a node's text among its children: in front of the node's background, which sits first,
/// and behind the scene's child nodes. The place is read when the command is applied, so it
/// holds for a text rebuilt on its own (a counter ticking) and for a background built, rebuilt
/// or removed in the same frame, whichever of the two is applied first.
fn place_text(text: Entity) -> impl EntityCommand {
    move |mut node: EntityWorldMut| {
        let world = node.world();
        let index = node.get::<Children>().map_or(0, |children| {
            children
                .iter()
                .filter(|child| world.get::<UiBackgroundMarker>(*child).is_some())
                .count()
        });
        node.insert_children(index, &[text]);
    }
}

#[derive(Component)]
pub struct TextLinks {
    links: Vec<(usize, String)>,
    source_entity: Entity,
}

/// TextPositionFinder
#[derive(SystemParam)]
pub struct TextPositionFinder<'w, 's> {
    q: Query<'w, 's, (&'static ComputedNode, &'static ComputedTextBlock)>,
    reader: TextUiReader<'w, 's>,
    helper: TransformHelper<'w, 's>,
}

impl TextPositionFinder<'_, '_> {
    /// TextPositionFinder
    pub fn cursor_hit(&self, entity: Entity, position: Vec2) -> Option<Cursor> {
        let (node, block) = self.q.get(entity).ok()?;
        let buffer = block.buffer();

        let top_left = self
            .helper
            .compute_global_transform(entity)
            .ok()?
            .translation()
            .xy()
            - node.size() * 0.5;
        let relative_position = position - top_left;

        buffer.hit(relative_position.x, relative_position.y)
    }

    /// TextPositionFinder
    pub fn cursor_entity(
        &mut self,
        entity: Entity,
        position: Vec2,
    ) -> Option<(Entity, usize, usize)> {
        let Cursor {
            mut line,
            mut index,
            ..
        } = self.cursor_hit(entity, position)?;

        for (span_index, (entity, _, text, _, _)) in self.reader.iter(entity).enumerate() {
            let mut parts = text.split('\n');
            let line_breaks = parts.clone().count() - 1;
            if line_breaks < line {
                line -= line_breaks;
                continue;
            }

            let entity_line_offset: usize = parts.by_ref().take(line).map(|text| text.len()).sum();
            line = 0;

            let len = parts.next().unwrap().len();
            if len > index || parts.next().is_some() {
                return Some((entity, span_index, entity_line_offset + index.min(len)));
            } else {
                index -= len;
            }
        }

        None
    }
}

pub fn check_text_links(
    q: Query<(Entity, &TextLinks, &Interaction)>,
    mut ui_target: ResMut<UiPointerTarget>,
    mut finder: TextPositionFinder,
    window: Query<&Window, With<PrimaryWindow>>,
) {
    let Some(pointer_entity) = ui_target.0.entity() else {
        return;
    };

    let Ok(window) = window.single() else {
        return;
    };
    let maybe_pos = if window.cursor_options.grab_mode == bevy::window::CursorGrabMode::Locked {
        None
    } else {
        window.cursor_position()
    };

    for (entity, links, interaction) in q.iter() {
        if links.source_entity == pointer_entity {
            let label = match interaction {
                Interaction::None => None,
                _ => maybe_pos
                    .and_then(|pos| finder.cursor_entity(entity, pos))
                    .and_then(|(_, index, _)| {
                        // skip the blank parent text item
                        let index = index - 1;
                        links
                            .links
                            .iter()
                            .find(|(ix, _)| *ix == index)
                            .map(|(_, label)| label)
                            .cloned()
                    }),
            };

            ui_target.0.set_label(label);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a frame does to a node's background.
    #[derive(Clone, Copy, Debug)]
    enum Background {
        Untouched,
        Built,
        Removed,
    }

    fn children(world: &World, node: Entity) -> Vec<Entity> {
        world.get::<Children>(node).unwrap().to_vec()
    }

    fn children_with<M: Component>(world: &World, node: Entity) -> Vec<Entity> {
        let mut matching = children(world, node);
        matching.retain(|child| world.get::<M>(*child).is_some());
        matching
    }

    /// Queues a text rebuild as `set_ui_text` does: the old text out, the new one placed.
    fn queue_text(world: &mut World, node: Entity) {
        let old = children_with::<UiTextMarker>(world, node);
        let mut commands = world.commands();
        for text in old {
            commands.entity(text).despawn();
        }
        let text = commands.spawn(UiTextMarker).id();
        commands.entity(node).queue(place_text(text));
    }

    /// Queues a background change as `set_ui_background` does: the old background out, and
    /// a built one inserted first.
    fn queue_background(world: &mut World, node: Entity, change: Background) {
        if matches!(change, Background::Untouched) {
            return;
        }
        let old = children_with::<UiBackgroundMarker>(world, node);
        let mut commands = world.commands();
        for background in old {
            commands.entity(background).despawn();
        }
        if matches!(change, Background::Built) {
            let background = commands.spawn(UiBackgroundMarker).id();
            commands.entity(node).insert_children(0, &[background]);
        }
    }

    #[test]
    fn rebuilt_text_lands_between_the_background_and_the_child_nodes() {
        let cases = [
            (false, Background::Untouched),
            (false, Background::Built),
            (true, Background::Untouched),
            (true, Background::Built),
            (true, Background::Removed),
        ];

        for (had_background, change) in cases {
            for text_first in [true, false] {
                let mut world = World::new();
                let node = world.spawn_empty().id();
                if had_background {
                    world.spawn((UiBackgroundMarker, ChildOf(node)));
                }
                world.spawn((UiTextMarker, ChildOf(node)));
                let scene_children = [
                    world.spawn(ChildOf(node)).id(),
                    world.spawn(ChildOf(node)).id(),
                ];
                let old_text = children_with::<UiTextMarker>(&world, node);

                // both systems read the node before either one's changes are applied
                if text_first {
                    queue_text(&mut world, node);
                    queue_background(&mut world, node, change);
                } else {
                    queue_background(&mut world, node, change);
                    queue_text(&mut world, node);
                }
                world.flush();

                let has_background = match change {
                    Background::Untouched => had_background,
                    Background::Built => true,
                    Background::Removed => false,
                };
                let backgrounds = children_with::<UiBackgroundMarker>(&world, node);
                let texts = children_with::<UiTextMarker>(&world, node);
                let case = format!(
                    "background before: {had_background}, change: {change:?}, text first: {text_first}"
                );
                assert_eq!(backgrounds.len(), usize::from(has_background), "{case}");
                assert_eq!(texts.len(), 1, "{case}");
                assert_ne!(texts, old_text, "{case}");

                let expected: Vec<Entity> = backgrounds
                    .into_iter()
                    .chain(texts)
                    .chain(scene_children)
                    .collect();
                assert_eq!(children(&world, node), expected, "{case}");
            }
        }
    }
}
