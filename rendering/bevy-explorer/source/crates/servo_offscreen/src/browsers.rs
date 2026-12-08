use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use async_channel::Sender;
use bevy::platform::collections::HashMap;
use bevy::prelude::*;
use bevy::window::SystemCursorIcon;
use dpi::PhysicalSize;
use euclid::Scale;
use servo::{
    ClipboardAction, ConsoleLogLevel, Cursor, DeviceIntPoint, DeviceIntRect, DeviceIntSize,
    DevicePoint, EventLoopWaker, InputEvent, KeyboardEvent, MouseButton as ServoMouseButton,
    MouseButtonAction, MouseButtonEvent, MouseMoveEvent, Preferences, RenderingContext, Servo,
    ServoBuilder, SoftwareRenderingContext, UserContentManager, UserScript, WebView,
    WebViewBuilder, WebViewDelegate, WheelDelta, WheelEvent, WheelMode,
};
use url::Url;

use crate::components::{ServoWebviewUri, WebviewSize};
use crate::cursor::{SystemCursorIconSender, map_cursor};
use crate::ipc::IpcEventRawSender;
use crate::server::{LocalHudServer, find_assets_root};

/// Rendered offscreen frame emitted to Bevy (`Rgba8UnormSrgb`, upper-left origin).
#[derive(Debug, Clone, PartialEq, Event)]
pub struct RenderTexture {
    pub webview: Entity,
    pub ty: RenderPaintElementType,
    pub width: u32,
    pub height: u32,
    pub buffer: Vec<u8>,
    pub bitmap_copy_time: Duration,
    pub bitmap_copied_at: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RenderPaintElementType {
    View,
    Popup,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditCommand {
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
}

#[derive(Clone)]
struct BevyWaker(Arc<AtomicBool>);

impl EventLoopWaker for BevyWaker {
    fn clone_box(&self) -> Box<dyn EventLoopWaker> {
        Box::new(self.clone())
    }
    fn wake(&self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct ServoViewDelegate {
    frame_ready: Cell<bool>,
    cursor_tx: Sender<SystemCursorIcon>,
}

impl WebViewDelegate for ServoViewDelegate {
    fn notify_new_frame_ready(&self, webview: WebView) {
        self.frame_ready.set(true);
        webview.paint();
    }

    fn notify_cursor_changed(&self, _webview: WebView, cursor: Cursor) {
        let _ = self.cursor_tx.try_send(map_cursor(cursor));
    }

    fn show_console_message(&self, _webview: WebView, level: ConsoleLogLevel, message: String) {
        match level {
            ConsoleLogLevel::Error => warn!("[servo-hud console] {message}"),
            ConsoleLogLevel::Warn => debug!("[servo-hud console warn] {message}"),
            _ => trace!("[servo-hud console] {message}"),
        }
    }

    fn notify_crashed(&self, _webview: WebView, reason: String, _backtrace: Option<String>) {
        error!("[servo-hud] webview crashed: {reason}");
    }
}

struct ServoWebview {
    webview: WebView,
    rendering_context: Rc<SoftwareRenderingContext>,
    delegate: Rc<ServoViewDelegate>,
    size: WebviewSize,
    physical_size: PhysicalSize<u32>,
}

/// Bevy-side NonSend handle to the in-process Servo engine and its offscreen webviews.
#[derive(Default)]
pub struct Browsers {
    servo: Option<Servo>,
    server: Option<LocalHudServer>,
    webviews: HashMap<Entity, ServoWebview>,
}

impl Browsers {
    fn ensure_initialized(&mut self, ipc_tx: Sender<crate::ipc::IpcEventRaw>) {
        if self.servo.is_some() {
            return;
        }
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        // Enable our patched CSS mask-image / mask-composite / gradient-mask support in Stylo.
        stylo_static_prefs::set_pref!("layout.css.masking.enabled", true);

        let preferences = Preferences {
            shell_background_color_rgba: [0.0, 0.0, 0.0, 0.0],
            layout_css_backdrop_filter_enabled: true,
            layout_css_container_queries_enabled: true,
            layout_css_font_variations_enabled: true,
            dom_fontface_enabled: true,
            dom_intersection_observer_enabled: true,
            dom_indexeddb_enabled: true,
            dom_async_clipboard_enabled: true,
            dom_web_animations_enabled: true,
            ..Default::default()
        };

        let waker = BevyWaker(Arc::new(AtomicBool::new(false)));
        let servo = ServoBuilder::default()
            .preferences(preferences)
            .event_loop_waker(Box::new(waker))
            .build();
        self.servo = Some(servo);
        self.server = Some(LocalHudServer::start(find_assets_root(), ipc_tx));
    }

    fn create_webview(
        &mut self,
        entity: Entity,
        uri: &str,
        size: WebviewSize,
        ipc_tx: Sender<crate::ipc::IpcEventRaw>,
        cursor_tx: Sender<SystemCursorIcon>,
    ) {
        self.ensure_initialized(ipc_tx);
        let Some(servo) = self.servo.as_ref() else {
            return;
        };
        let Some(server) = self.server.as_ref() else {
            return;
        };
        server.register_webview(entity);

        let phys = physical_from(size);
        let Ok(rendering_context) = SoftwareRenderingContext::new(phys) else {
            error!("[servo-hud] failed to create SoftwareRenderingContext ({phys:?})");
            return;
        };
        if let Err(err) = rendering_context.make_current() {
            error!("[servo-hud] SoftwareRenderingContext::make_current failed: {err:?}");
            return;
        }
        let rendering_context = Rc::new(rendering_context);

        let resolved = server.resolve_url(uri);
        let Ok(url) = Url::parse(&resolved) else {
            error!("[servo-hud] invalid webview URL: {resolved}");
            return;
        };

        let ucm = Rc::new(UserContentManager::new(servo));
        let bridge_script = format!(
            r#"(() => {{
                const listeners = new Map();
                const endpoint = "http://127.0.0.1:{port}/__dcl_emit";
                const token = {token_json};
                const webviewId = "{webview_bits}";
                window.__dclHostDispatch = (id, payload) => {{
                    const cb = listeners.get(id);
                    if (cb) cb(payload);
                }};
                window.cef = {{
                    emit(payload) {{
                        try {{
                            fetch(endpoint, {{
                                method: "POST",
                                headers: {{
                                    "Content-Type": "application/json",
                                    "X-Dcl-Token": token,
                                    "X-Dcl-Webview": webviewId,
                                }},
                                body: JSON.stringify(payload),
                                keepalive: true,
                            }}).catch(() => {{}});
                        }} catch (_) {{}}
                    }},
                    listen(id, cb) {{
                        listeners.set(id, cb);
                    }},
                }};
            }})();"#,
            port = server.port,
            token_json = serde_json::to_string(&server.token).unwrap_or_else(|_| "\"\"".into()),
            webview_bits = entity.to_bits(),
        );
        ucm.add_script(Rc::new(UserScript::from(bridge_script)));

        let delegate = Rc::new(ServoViewDelegate {
            frame_ready: Cell::new(false),
            cursor_tx,
        });

        let webview = WebViewBuilder::new(servo, rendering_context.clone())
            .delegate(delegate.clone())
            .user_content_manager(ucm)
            .hidpi_scale_factor(Scale::new(size.scale_factor.max(0.5)))
            .url(url)
            .build();

        info!("[servo-hud] created Servo webview {entity:?} -> {resolved}");
        self.webviews.insert(
            entity,
            ServoWebview {
                webview,
                rendering_context,
                delegate,
                size,
                physical_size: phys,
            },
        );
    }

    pub fn send_mouse_move<'a>(
        &self,
        webview: &Entity,
        _buttons: impl IntoIterator<Item = &'a MouseButton>,
        position: Vec2,
        _mouse_leave: bool,
    ) {
        let Some(view) = self.webviews.get(webview) else {
            return;
        };
        let pt = logical_to_device(position, view.size.scale_factor);
        view.webview
            .notify_input_event(InputEvent::MouseMove(MouseMoveEvent::new(pt.into())));
    }

    pub fn send_mouse_click(
        &self,
        webview: &Entity,
        position: Vec2,
        button: MouseButton,
        mouse_up: bool,
        _click_count: i32,
    ) {
        let Some(view) = self.webviews.get(webview) else {
            return;
        };
        let pt = logical_to_device(position, view.size.scale_factor);
        let btn = match button {
            MouseButton::Right => ServoMouseButton::Secondary,
            MouseButton::Middle => ServoMouseButton::Auxiliary,
            _ => ServoMouseButton::Primary,
        };
        let action = if mouse_up {
            MouseButtonAction::Up
        } else {
            MouseButtonAction::Down
        };
        view.webview
            .notify_input_event(InputEvent::MouseButton(MouseButtonEvent::new(
                action,
                btn,
                pt.into(),
            )));
    }

    pub fn send_mouse_wheel(&self, webview: &Entity, position: Vec2, delta: Vec2) {
        let Some(view) = self.webviews.get(webview) else {
            return;
        };
        let pt = logical_to_device(position, view.size.scale_factor);
        view.webview
            .notify_input_event(InputEvent::Wheel(WheelEvent::new(
                WheelDelta {
                    x: f64::from(delta.x),
                    y: f64::from(delta.y),
                    z: 0.0,
                    mode: WheelMode::DeltaPixel,
                },
                pt.into(),
            )));
    }

    pub fn send_key(&self, webview: &Entity, event: KeyboardEvent) {
        if let Some(view) = self.webviews.get(webview) {
            view.webview.notify_input_event(InputEvent::Keyboard(event));
        }
    }

    pub fn execute_edit_command(&self, webview: &Entity, command: EditCommand) {
        let Some(view) = self.webviews.get(webview) else {
            return;
        };
        match command {
            EditCommand::Cut => {
                view.webview
                    .notify_input_event(InputEvent::EditingAction(ClipboardAction::Cut));
            }
            EditCommand::Copy => {
                view.webview
                    .notify_input_event(InputEvent::EditingAction(ClipboardAction::Copy));
            }
            EditCommand::Paste => {
                view.webview
                    .notify_input_event(InputEvent::EditingAction(ClipboardAction::Paste));
            }
            EditCommand::SelectAll => {
                view.webview.evaluate_javascript(
                    "(() => { const el = document.activeElement; if (el && typeof el.select === 'function') el.select(); else document.execCommand?.('selectAll'); })()",
                    |_| {},
                );
            }
            EditCommand::Undo => {
                view.webview
                    .evaluate_javascript("document.execCommand?.('undo')", |_| {});
            }
            EditCommand::Redo => {
                view.webview
                    .evaluate_javascript("document.execCommand?.('redo')", |_| {});
            }
        }
    }

    #[cfg(target_os = "macos")]
    pub fn execute_editor_commands(&self, _webview: &Entity, _commands: &[&str]) {}

    pub fn emit_event(&self, webview: &Entity, id: &str, payload: &str) {
        let Some(view) = self.webviews.get(webview) else {
            return;
        };
        let id_js = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into());
        let payload_js = serde_json::to_string(payload).unwrap_or_else(|_| "\"\"".into());
        let script = format!("window.__dclHostDispatch?.({id_js}, {payload_js});");
        view.webview.evaluate_javascript(script, |_| {});
    }

    pub fn resize(&mut self, webview: &Entity, size: WebviewSize) {
        let Some(view) = self.webviews.get_mut(webview) else {
            return;
        };
        if view.size == size {
            return;
        }
        let phys = physical_from(size);
        if (view.size.scale_factor - size.scale_factor).abs() > f32::EPSILON {
            view.webview
                .set_hidpi_scale_factor(Scale::new(size.scale_factor.max(0.5)));
        }
        view.webview.resize(phys);
        view.size = size;
        view.physical_size = phys;
    }

    pub fn close(&mut self, webview: &Entity) {
        self.webviews.remove(webview);
        if let Some(server) = self.server.as_ref() {
            server.unregister_webview(*webview);
        }
    }

    fn spin_and_collect_frames(&mut self) -> Vec<RenderTexture> {
        let Some(servo) = self.servo.as_ref() else {
            return Vec::new();
        };
        servo.spin_event_loop();

        let mut textures = Vec::new();
        for (&entity, view) in &self.webviews {
            if !view.delegate.frame_ready.replace(false) {
                continue;
            }
            let copy_started_at = Instant::now();
            let rect = DeviceIntRect::from_origin_and_size(
                DeviceIntPoint::new(0, 0),
                DeviceIntSize::new(
                    view.physical_size.width as i32,
                    view.physical_size.height as i32,
                ),
            );
            if let Some(img) = view.rendering_context.read_to_image(rect) {
                let width = img.width();
                let height = img.height();
                let buffer = img.into_raw();
                let bitmap_copied_at = Instant::now();
                textures.push(RenderTexture {
                    webview: entity,
                    ty: RenderPaintElementType::View,
                    width,
                    height,
                    buffer,
                    bitmap_copy_time: bitmap_copied_at.saturating_duration_since(copy_started_at),
                    bitmap_copied_at,
                });
            }
        }
        textures
    }
}

fn physical_from(size: WebviewSize) -> PhysicalSize<u32> {
    let scale = size.scale_factor.max(0.5);
    PhysicalSize {
        width: (size.logical.x * scale).round().max(1.0) as u32,
        height: (size.logical.y * scale).round().max(1.0) as u32,
    }
}

fn logical_to_device(pos: Vec2, scale: f32) -> DevicePoint {
    let s = scale.max(0.5);
    DevicePoint::new(pos.x * s, pos.y * s)
}

pub(crate) struct BrowsersPlugin;

impl Plugin for BrowsersPlugin {
    fn build(&self, app: &mut App) {
        app.init_non_send_resource::<Browsers>()
            .add_event::<RenderTexture>()
            .add_systems(
                Update,
                (
                    spawn_webviews,
                    despawn_removed_webviews,
                    resize_webviews,
                    pump_servo_frames,
                )
                    .chain(),
            );
    }
}

fn despawn_removed_webviews(
    mut browsers: NonSendMut<Browsers>,
    mut removed: RemovedComponents<ServoWebviewUri>,
) {
    for entity in removed.read() {
        browsers.close(&entity);
    }
}

fn spawn_webviews(
    mut browsers: NonSendMut<Browsers>,
    added: Query<(Entity, &ServoWebviewUri, &WebviewSize), Added<ServoWebviewUri>>,
    ipc_tx: Res<IpcEventRawSender>,
    cursor_tx: Res<SystemCursorIconSender>,
) {
    for (entity, uri, size) in &added {
        browsers.create_webview(entity, &uri.0, *size, ipc_tx.0.clone(), cursor_tx.0.clone());
    }
}

fn resize_webviews(
    mut browsers: NonSendMut<Browsers>,
    changed: Query<(Entity, &WebviewSize), Changed<WebviewSize>>,
) {
    for (entity, size) in &changed {
        browsers.resize(&entity, *size);
    }
}

fn pump_servo_frames(mut browsers: NonSendMut<Browsers>, mut writer: EventWriter<RenderTexture>) {
    for tex in browsers.spin_and_collect_frames() {
        writer.write(tex);
    }
}
