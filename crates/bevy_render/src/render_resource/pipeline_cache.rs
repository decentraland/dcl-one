use crate::renderer::WgpuWrapper;
use crate::{
    render_resource::*,
    renderer::{RenderAdapter, RenderDevice},
    Extract,
};
use alloc::{borrow::Cow, sync::Arc};
use bevy_asset::{AssetEvent, AssetId, Assets};
use bevy_ecs::{
    event::EventReader,
    resource::Resource,
    system::{Res, ResMut},
};
use bevy_platform::collections::{hash_map::EntryRef, HashMap, HashSet};
use bevy_platform::time::Instant;
use bevy_tasks::{BoxedFuture, Task};
use bevy_utils::default;
use core::time::Duration;
use core::{hash::Hash, mem, ops::Deref};
use naga::valid::Capabilities;
use std::sync::{Mutex, PoisonError};
use thiserror::Error;
use tracing::{debug, error};
#[cfg(feature = "shader_format_spirv")]
use wgpu::util::make_spirv;
use wgpu::{
    DownlevelFlags, Features, PipelineCompilationOptions,
    VertexBufferLayout as RawVertexBufferLayout,
};

/// A descriptor for a [`Pipeline`].
///
/// Used to store a heterogenous collection of render and compute pipeline descriptors together.
#[derive(Debug)]
pub enum PipelineDescriptor {
    RenderPipelineDescriptor(Box<RenderPipelineDescriptor>),
    ComputePipelineDescriptor(Box<ComputePipelineDescriptor>),
}

/// A pipeline defining the data layout and shader logic for a specific GPU task.
///
/// Used to store a heterogenous collection of render and compute pipelines together.
#[derive(Debug)]
pub enum Pipeline {
    RenderPipeline(RenderPipeline),
    ComputePipeline(ComputePipeline),
}

type CachedPipelineId = usize;

/// Index of a cached render pipeline in a [`PipelineCache`].
#[derive(Copy, Clone, Debug, Hash, Eq, PartialEq, PartialOrd, Ord)]
pub struct CachedRenderPipelineId(CachedPipelineId);

impl CachedRenderPipelineId {
    /// An invalid cached render pipeline index, often used to initialize a variable.
    pub const INVALID: Self = CachedRenderPipelineId(usize::MAX);

    #[inline]
    pub fn id(&self) -> usize {
        self.0
    }
}

/// Index of a cached compute pipeline in a [`PipelineCache`].
#[derive(Copy, Clone, Debug, Hash, Eq, PartialEq)]
pub struct CachedComputePipelineId(CachedPipelineId);

impl CachedComputePipelineId {
    /// An invalid cached compute pipeline index, often used to initialize a variable.
    pub const INVALID: Self = CachedComputePipelineId(usize::MAX);

    #[inline]
    pub fn id(&self) -> usize {
        self.0
    }
}

pub struct CachedPipeline {
    pub descriptor: PipelineDescriptor,
    pub state: CachedPipelineState,
}

/// State of a cached pipeline inserted into a [`PipelineCache`].
pub enum CachedPipelineState {
    /// The pipeline GPU object is queued for creation.
    Queued,
    /// The pipeline GPU object is being created.
    #[cfg(all(not(target_arch = "wasm32"), feature = "multi_threaded"))]
    Creating(Task<Result<Pipeline, PipelineCacheError>>),
    #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
    Creating(
        Task<Result<Pipeline, PipelineCacheError>>,
        Box<dyn FnOnce(&PipelineCache) -> CachedPipelineState + Send + Sync>,
    ),

    /// The pipeline GPU object was created successfully and is available (allocated on the GPU).
    Ok(Pipeline),
    /// An error occurred while trying to create the pipeline GPU object.
    Err(PipelineCacheError),
}

impl std::fmt::Debug for CachedPipelineState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Queued => write!(f, "Queued"),
            Self::Creating(arg0, ..) => f.debug_tuple("Creating").field(arg0).finish(),
            Self::Ok(arg0) => f.debug_tuple("Ok").field(arg0).finish(),
            Self::Err(arg0) => f.debug_tuple("Err").field(arg0).finish(),
        }
    }
}

impl CachedPipelineState {
    /// Convenience method to "unwrap" a pipeline state into its underlying GPU object.
    ///
    /// # Returns
    ///
    /// The method returns the allocated pipeline GPU object.
    ///
    /// # Panics
    ///
    /// This method panics if the pipeline GPU object is not available, either because it is
    /// pending creation or because an error occurred while attempting to create GPU object.
    pub fn unwrap(&self) -> &Pipeline {
        match self {
            CachedPipelineState::Ok(pipeline) => pipeline,
            CachedPipelineState::Queued => {
                panic!("Pipeline has not been compiled yet. It is still in the 'Queued' state.")
            }
            CachedPipelineState::Creating(..) => {
                panic!("Pipeline has not been compiled yet. It is still in the 'Creating' state.")
            }
            CachedPipelineState::Err(err) => panic!("{}", err),
        }
    }
}

#[derive(Default)]
struct ShaderData {
    pipelines: HashSet<CachedPipelineId>,
    // Only web samples composition time. Native keeps the default estimate.
    compile_ms: Option<f32>,
    processed_shaders: HashMap<Box<[ShaderDefVal]>, Arc<WgpuWrapper<ShaderModule>>>,
    resolved_imports: HashMap<ShaderImport, AssetId<Shader>>,
    dependents: HashSet<AssetId<Shader>>,
}

struct ShaderCache {
    data: HashMap<AssetId<Shader>, ShaderData>,
    #[cfg(feature = "shader_format_wesl")]
    asset_paths: HashMap<wesl::syntax::ModulePath, AssetId<Shader>>,
    shaders: HashMap<AssetId<Shader>, Shader>,
    import_path_shaders: HashMap<ShaderImport, AssetId<Shader>>,
    waiting_on_import: HashMap<ShaderImport, Vec<AssetId<Shader>>>,
    composer: naga_oil::compose::Composer,
}

#[derive(Clone, PartialEq, Eq, Debug, Hash)]
pub enum ShaderDefVal {
    Bool(String, bool),
    Int(String, i32),
    UInt(String, u32),
}

impl From<&str> for ShaderDefVal {
    fn from(key: &str) -> Self {
        ShaderDefVal::Bool(key.to_string(), true)
    }
}

impl From<String> for ShaderDefVal {
    fn from(key: String) -> Self {
        ShaderDefVal::Bool(key, true)
    }
}

impl ShaderDefVal {
    pub fn value_as_string(&self) -> String {
        match self {
            ShaderDefVal::Bool(_, def) => def.to_string(),
            ShaderDefVal::Int(_, def) => def.to_string(),
            ShaderDefVal::UInt(_, def) => def.to_string(),
        }
    }
}

impl ShaderCache {
    fn new(render_device: &RenderDevice, render_adapter: &RenderAdapter) -> Self {
        let capabilities = get_capabilities(
            render_device.features(),
            render_adapter.get_downlevel_capabilities().flags,
        );

        #[cfg(debug_assertions)]
        let composer = naga_oil::compose::Composer::default();
        #[cfg(not(debug_assertions))]
        let composer = naga_oil::compose::Composer::non_validating();

        let composer = composer.with_capabilities(capabilities);

        Self {
            composer,
            data: Default::default(),
            #[cfg(feature = "shader_format_wesl")]
            asset_paths: Default::default(),
            shaders: Default::default(),
            import_path_shaders: Default::default(),
            waiting_on_import: Default::default(),
        }
    }

    fn add_import_to_composer(
        composer: &mut naga_oil::compose::Composer,
        import_path_shaders: &HashMap<ShaderImport, AssetId<Shader>>,
        shaders: &HashMap<AssetId<Shader>, Shader>,
        import: &ShaderImport,
    ) -> Result<(), PipelineCacheError> {
        if !composer.contains_module(&import.module_name()) {
            if let Some(shader_handle) = import_path_shaders.get(import) {
                if let Some(shader) = shaders.get(shader_handle) {
                    for import in &shader.imports {
                        Self::add_import_to_composer(
                            composer,
                            import_path_shaders,
                            shaders,
                            import,
                        )?;
                    }

                    composer.add_composable_module(shader.into())?;
                } else {
                    Err(PipelineCacheError::ShaderImportNotYetAvailable)?;
                }
            } else {
                Err(PipelineCacheError::ShaderImportNotYetAvailable)?;
            }
            // if we fail to add a module the composer will tell us what is missing
        }

        Ok(())
    }

    fn get(
        &mut self,
        render_device: &RenderDevice,
        pipeline: CachedPipelineId,
        id: AssetId<Shader>,
        shader_defs: &[ShaderDefVal],
    ) -> Result<Arc<WgpuWrapper<ShaderModule>>, PipelineCacheError> {
        let shader = self
            .shaders
            .get(&id)
            .ok_or(PipelineCacheError::ShaderNotLoaded(id))?;

        let data = self.data.entry(id).or_default();
        if !Self::imports_ready(shader, Some(data)) {
            return Err(PipelineCacheError::ShaderImportNotYetAvailable);
        }

        data.pipelines.insert(pipeline);

        // PERF: this shader_defs clone isn't great. use raw_entry_mut when it stabilizes
        let module = match data.processed_shaders.entry_ref(shader_defs) {
            EntryRef::Occupied(entry) => entry.into_mut(),
            EntryRef::Vacant(entry) => {
                #[cfg(target_arch = "wasm32")]
                let started = Instant::now();
                let mut shader_defs = shader_defs.to_vec();
                #[cfg(all(feature = "webgl", target_arch = "wasm32", not(feature = "webgpu")))]
                {
                    shader_defs.push("NO_ARRAY_TEXTURES_SUPPORT".into());
                    shader_defs.push("NO_CUBE_ARRAY_TEXTURES_SUPPORT".into());
                    shader_defs.push("SIXTEEN_BYTE_ALIGNMENT".into());
                }

                if cfg!(target_abi = "sim") {
                    shader_defs.push("NO_CUBE_ARRAY_TEXTURES_SUPPORT".into());
                }

                shader_defs.push(ShaderDefVal::UInt(
                    String::from("AVAILABLE_STORAGE_BUFFER_BINDINGS"),
                    render_device.limits().max_storage_buffers_per_shader_stage,
                ));

                debug!(
                    "processing shader {}, with shader defs {:?}",
                    id, shader_defs
                );
                let shader_source = match &shader.source {
                    #[cfg(feature = "shader_format_spirv")]
                    Source::SpirV(data) => make_spirv(data),
                    #[cfg(feature = "shader_format_wesl")]
                    Source::Wesl(_) => {
                        if let ShaderImport::AssetPath(path) = shader.import_path() {
                            let shader_resolver =
                                ShaderResolver::new(&self.asset_paths, &self.shaders);
                            let module_path = wesl::syntax::ModulePath::from_path(path);
                            let mut compiler_options = wesl::CompileOptions {
                                imports: true,
                                condcomp: true,
                                lower: true,
                                ..default()
                            };

                            for shader_def in shader_defs {
                                match shader_def {
                                    ShaderDefVal::Bool(key, value) => {
                                        compiler_options.features.insert(key.clone(), value);
                                    }
                                    _ => debug!(
                                        "ShaderDefVal::Int and ShaderDefVal::UInt are not supported in wesl",
                                    ),
                                }
                            }

                            let compiled = wesl::compile(
                                &module_path,
                                &shader_resolver,
                                &wesl::EscapeMangler,
                                &compiler_options,
                            )
                            .unwrap();

                            let naga = naga::front::wgsl::parse_str(&compiled.to_string()).unwrap();
                            ShaderSource::Naga(Cow::Owned(naga))
                        } else {
                            panic!("Wesl shaders must be imported from a file");
                        }
                    }
                    #[cfg(not(feature = "shader_format_spirv"))]
                    Source::SpirV(_) => {
                        unimplemented!(
                            "Enable feature \"shader_format_spirv\" to use SPIR-V shaders"
                        )
                    }
                    _ => {
                        for import in shader.imports() {
                            Self::add_import_to_composer(
                                &mut self.composer,
                                &self.import_path_shaders,
                                &self.shaders,
                                import,
                            )?;
                        }

                        let shader_defs = shader_defs
                            .into_iter()
                            .chain(shader.shader_defs.iter().cloned())
                            .map(|def| match def {
                                ShaderDefVal::Bool(k, v) => {
                                    (k, naga_oil::compose::ShaderDefValue::Bool(v))
                                }
                                ShaderDefVal::Int(k, v) => {
                                    (k, naga_oil::compose::ShaderDefValue::Int(v))
                                }
                                ShaderDefVal::UInt(k, v) => {
                                    (k, naga_oil::compose::ShaderDefValue::UInt(v))
                                }
                            })
                            .collect::<std::collections::HashMap<_, _>>();

                        let naga = self.composer.make_naga_module(
                            naga_oil::compose::NagaModuleDescriptor {
                                shader_defs,
                                ..shader.into()
                            },
                        )?;

                        #[cfg(not(feature = "decoupled_naga"))]
                        {
                            ShaderSource::Naga(Cow::Owned(naga))
                        }

                        #[cfg(feature = "decoupled_naga")]
                        {
                            let mut validator = naga::valid::Validator::new(
                                naga::valid::ValidationFlags::all(),
                                self.composer.capabilities,
                            );
                            let module_info = validator.validate(&naga).unwrap();
                            let wgsl = Cow::Owned(
                                naga::back::wgsl::write_string(
                                    &naga,
                                    &module_info,
                                    naga::back::wgsl::WriterFlags::empty(),
                                )
                                .unwrap(),
                            );
                            ShaderSource::Wgsl(wgsl)
                        }
                    }
                };

                let module_descriptor = ShaderModuleDescriptor {
                    label: None,
                    source: shader_source,
                };

                render_device
                    .wgpu_device()
                    .push_error_scope(wgpu::ErrorFilter::Validation);

                let shader_module = match shader.validate_shader {
                    ValidateShader::Enabled => {
                        render_device.create_and_validate_shader_module(module_descriptor)
                    }
                    // SAFETY: we are interfacing with shader code, which may contain undefined behavior,
                    // such as indexing out of bounds.
                    // The checks required are prohibitively expensive and a poor default for game engines.
                    ValidateShader::Disabled => unsafe {
                        render_device.create_shader_module(module_descriptor)
                    },
                };

                let error = render_device.wgpu_device().pop_error_scope();

                // `now_or_never` will return Some if the future is ready and None otherwise.
                // On native platforms, wgpu will yield the error immediately while on wasm it may take longer since the browser APIs are asynchronous.
                // So to keep the complexity of the ShaderCache low, we will only catch this error early on native platforms,
                // and on wasm the error will be handled by wgpu and crash the application.
                if let Some(Some(wgpu::Error::Validation { description, .. })) =
                    bevy_tasks::futures::now_or_never(error)
                {
                    return Err(PipelineCacheError::CreateShaderModule(description));
                }

                #[cfg(target_arch = "wasm32")]
                {
                    // Time composition where it actually runs, after async dispatch.
                    let ms = started.elapsed().as_secs_f32() * 1000.0;
                    data.compile_ms = Some(data.compile_ms.map_or(ms, |old| (old + ms) * 0.5));
                }
                entry.insert(Arc::new(WgpuWrapper::new(shader_module)))
            }
        };

        Ok(module.clone())
    }

    fn clear(&mut self, id: AssetId<Shader>) -> Vec<CachedPipelineId> {
        let mut shaders_to_clear = vec![id];
        let mut pipelines_to_queue = Vec::new();
        while let Some(handle) = shaders_to_clear.pop() {
            if let Some(data) = self.data.get_mut(&handle) {
                data.processed_shaders.clear();
                pipelines_to_queue.extend(data.pipelines.iter().copied());
                shaders_to_clear.extend(data.dependents.iter().copied());

                if let Some(Shader { import_path, .. }) = self.shaders.get(&handle) {
                    self.composer
                        .remove_composable_module(&import_path.module_name());
                }
            }
        }

        pipelines_to_queue
    }

    fn set_shader(&mut self, id: AssetId<Shader>, shader: Shader) -> Vec<CachedPipelineId> {
        let pipelines_to_queue = self.clear(id);
        let path = shader.import_path();
        self.import_path_shaders.insert(path.clone(), id);
        if let Some(waiting_shaders) = self.waiting_on_import.get_mut(path) {
            for waiting_shader in waiting_shaders.drain(..) {
                // resolve waiting shader import
                let data = self.data.entry(waiting_shader).or_default();
                data.resolved_imports.insert(path.clone(), id);
                // add waiting shader as dependent of this shader
                let data = self.data.entry(id).or_default();
                data.dependents.insert(waiting_shader);
            }
        }

        for import in shader.imports() {
            if let Some(import_id) = self.import_path_shaders.get(import).copied() {
                // resolve import because it is currently available
                let data = self.data.entry(id).or_default();
                data.resolved_imports.insert(import.clone(), import_id);
                // add this shader as a dependent of the import
                let data = self.data.entry(import_id).or_default();
                data.dependents.insert(id);
            } else {
                let waiting = self.waiting_on_import.entry(import.clone()).or_default();
                waiting.push(id);
            }
        }

        #[cfg(feature = "shader_format_wesl")]
        if let Source::Wesl(_) = shader.source {
            if let ShaderImport::AssetPath(path) = shader.import_path() {
                self.asset_paths
                    .insert(wesl::syntax::ModulePath::from_path(path), id);
            }
        }
        self.shaders.insert(id, shader);
        pipelines_to_queue
    }

    fn remove(&mut self, id: AssetId<Shader>) -> Vec<CachedPipelineId> {
        let pipelines_to_queue = self.clear(id);
        if let Some(shader) = self.shaders.remove(&id) {
            self.import_path_shaders.remove(shader.import_path());
        }

        pipelines_to_queue
    }
}

#[cfg(feature = "shader_format_wesl")]
pub struct ShaderResolver<'a> {
    asset_paths: &'a HashMap<wesl::syntax::ModulePath, AssetId<Shader>>,
    shaders: &'a HashMap<AssetId<Shader>, Shader>,
}

#[cfg(feature = "shader_format_wesl")]
impl<'a> ShaderResolver<'a> {
    pub fn new(
        asset_paths: &'a HashMap<wesl::syntax::ModulePath, AssetId<Shader>>,
        shaders: &'a HashMap<AssetId<Shader>, Shader>,
    ) -> Self {
        Self {
            asset_paths,
            shaders,
        }
    }
}

#[cfg(feature = "shader_format_wesl")]
impl<'a> wesl::Resolver for ShaderResolver<'a> {
    fn resolve_source(
        &self,
        module_path: &wesl::syntax::ModulePath,
    ) -> Result<Cow<str>, wesl::ResolveError> {
        let asset_id = self.asset_paths.get(module_path).ok_or_else(|| {
            wesl::ResolveError::ModuleNotFound(module_path.clone(), "Invalid asset id".to_string())
        })?;

        let shader = self.shaders.get(asset_id).unwrap();
        Ok(Cow::Borrowed(shader.source.as_str()))
    }
}

type LayoutCacheKey = (Vec<BindGroupLayoutId>, Vec<PushConstantRange>);
#[derive(Default)]
struct LayoutCache {
    layouts: HashMap<LayoutCacheKey, Arc<WgpuWrapper<PipelineLayout>>>,
}

impl LayoutCache {
    fn get(
        &mut self,
        render_device: &RenderDevice,
        bind_group_layouts: &[BindGroupLayout],
        push_constant_ranges: Vec<PushConstantRange>,
    ) -> Arc<WgpuWrapper<PipelineLayout>> {
        let bind_group_ids = bind_group_layouts.iter().map(BindGroupLayout::id).collect();
        self.layouts
            .entry((bind_group_ids, push_constant_ranges))
            .or_insert_with_key(|(_, push_constant_ranges)| {
                let bind_group_layouts = bind_group_layouts
                    .iter()
                    .map(BindGroupLayout::value)
                    .collect::<Vec<_>>();
                Arc::new(WgpuWrapper::new(render_device.create_pipeline_layout(
                    &PipelineLayoutDescriptor {
                        bind_group_layouts: &bind_group_layouts,
                        push_constant_ranges,
                        ..default()
                    },
                )))
            })
            .clone()
    }
}

pub trait PipelineCompilationHandler: Send + Sync + 'static {
    /// Outstanding device requests, excluding completed and rejected work.
    fn pending_count(&self) -> usize {
        0
    }

    fn precreate_render_pipeline<'a>(
        &self,
        device: &'a RenderDevice,
        desc: &'a RawRenderPipelineDescriptor,
    ) -> BoxedFuture<'a, Result<(), PipelineCacheError>>;
}

#[derive(Default, Clone)]
pub enum PipelineCompilationMode {
    #[default]
    Async,
    Sync,
    AsyncWithHandler(Arc<Box<dyn PipelineCompilationHandler + Send + Sync>>),
}

impl PipelineCompilationMode {
    pub fn async_with_handler<T: PipelineCompilationHandler>(handler: T) -> Self {
        Self::AsyncWithHandler(Arc::new(Box::new(handler)))
    }
}

/// Cache for render and compute pipelines.
///
/// The cache stores existing render and compute pipelines allocated on the GPU, as well as
/// pending creation. Pipelines inserted into the cache are identified by a unique ID, which
/// can be used to retrieve the actual GPU object once it's ready. The creation of the GPU
/// pipeline object is deferred to the [`RenderSet::Render`] step, just before the render
/// graph starts being processed, as this requires access to the GPU.
///
/// Note that the cache does not perform automatic deduplication of identical pipelines. It is
/// up to the user not to insert the same pipeline twice to avoid wasting GPU resources.
///
/// [`RenderSet::Render`]: crate::RenderSet::Render
#[derive(Resource)]
pub struct PipelineCache {
    layout_cache: Arc<Mutex<LayoutCache>>,
    shader_cache: Arc<Mutex<ShaderCache>>,
    device: RenderDevice,
    pipelines: Vec<CachedPipeline>,
    pacing: Option<Box<PipelinePacing>>,
    waiting_pipelines: HashSet<CachedPipelineId>,
    new_pipelines: Mutex<Vec<CachedPipeline>>,
    /// If `true`, disables asynchronous pipeline compilation.
    /// This has no effect on macOS, wasm, or without the `multi_threaded` feature.
    pipeline_compilation_mode: PipelineCompilationMode,
}

impl PipelineCache {
    /// Returns an iterator over the pipelines in the pipeline cache.
    pub fn pipelines(&self) -> impl Iterator<Item = &CachedPipeline> {
        self.pipelines.iter()
    }

    /// Returns a iterator of the IDs of all currently waiting pipelines.
    pub fn waiting_pipelines(&self) -> impl Iterator<Item = CachedPipelineId> + '_ {
        self.waiting_pipelines.iter().copied()
    }

    /// Create a new pipeline cache associated with the given render device.
    pub fn new(
        device: RenderDevice,
        render_adapter: RenderAdapter,
        pipeline_compilation_mode: PipelineCompilationMode,
    ) -> Self {
        Self {
            shader_cache: Arc::new(Mutex::new(ShaderCache::new(&device, &render_adapter))),
            device,
            layout_cache: default(),
            pacing: None,
            waiting_pipelines: default(),
            new_pipelines: default(),
            pipelines: default(),
            pipeline_compilation_mode,
        }
    }

    /// Get the state of a cached render pipeline.
    ///
    /// See [`PipelineCache::queue_render_pipeline()`].
    #[inline]
    pub fn get_render_pipeline_state(&self, id: CachedRenderPipelineId) -> &CachedPipelineState {
        // If the pipeline id isn't in `pipelines`, it's queued in `new_pipelines`
        self.pipelines
            .get(id.0)
            .map_or(&CachedPipelineState::Queued, |pipeline| &pipeline.state)
    }

    /// Get the state of a cached compute pipeline.
    ///
    /// See [`PipelineCache::queue_compute_pipeline()`].
    #[inline]
    pub fn get_compute_pipeline_state(&self, id: CachedComputePipelineId) -> &CachedPipelineState {
        // If the pipeline id isn't in `pipelines`, it's queued in `new_pipelines`
        self.pipelines
            .get(id.0)
            .map_or(&CachedPipelineState::Queued, |pipeline| &pipeline.state)
    }

    /// Get the render pipeline descriptor a cached render pipeline was inserted from.
    ///
    /// See [`PipelineCache::queue_render_pipeline()`].
    ///
    /// **Note**: Be careful calling this method. It will panic if called with a pipeline that
    /// has been queued but has not yet been processed by [`PipelineCache::process_queue()`].
    #[inline]
    pub fn get_render_pipeline_descriptor(
        &self,
        id: CachedRenderPipelineId,
    ) -> &RenderPipelineDescriptor {
        match &self.pipelines[id.0].descriptor {
            PipelineDescriptor::RenderPipelineDescriptor(descriptor) => descriptor,
            PipelineDescriptor::ComputePipelineDescriptor(_) => unreachable!(),
        }
    }

    /// Get the compute pipeline descriptor a cached render pipeline was inserted from.
    ///
    /// See [`PipelineCache::queue_compute_pipeline()`].
    ///
    /// **Note**: Be careful calling this method. It will panic if called with a pipeline that
    /// has been queued but has not yet been processed by [`PipelineCache::process_queue()`].
    #[inline]
    pub fn get_compute_pipeline_descriptor(
        &self,
        id: CachedComputePipelineId,
    ) -> &ComputePipelineDescriptor {
        match &self.pipelines[id.0].descriptor {
            PipelineDescriptor::RenderPipelineDescriptor(_) => unreachable!(),
            PipelineDescriptor::ComputePipelineDescriptor(descriptor) => descriptor,
        }
    }

    /// Try to retrieve a render pipeline GPU object from a cached ID.
    ///
    /// # Returns
    ///
    /// This method returns a successfully created render pipeline if any, or `None` if the pipeline
    /// was not created yet or if there was an error during creation. You can check the actual creation
    /// state with [`PipelineCache::get_render_pipeline_state()`].
    #[inline]
    pub fn get_render_pipeline(&self, id: CachedRenderPipelineId) -> Option<&RenderPipeline> {
        if let CachedPipelineState::Ok(Pipeline::RenderPipeline(pipeline)) =
            &self.pipelines.get(id.0)?.state
        {
            Some(pipeline)
        } else {
            None
        }
    }

    /// Wait for a render pipeline to finish compiling.
    #[inline]
    pub fn block_on_render_pipeline(&mut self, id: CachedRenderPipelineId) {
        if self.pacing.is_some() {
            // A mandatory blit must not flush the entire paced queue.
            self.register_new_pipelines();
            let mut pipelines = mem::take(&mut self.pipelines);
            if matches!(pipelines[id.0].state, CachedPipelineState::Queued) {
                self.process_pipeline(&mut pipelines[id.0], id.0);
            }
            self.pipelines = pipelines;
        } else if self.pipelines.len() <= id.0 {
            self.process_queue();
        }

        let state = &mut self.pipelines[id.0].state;

        #[cfg(all(not(target_arch = "wasm32"), feature = "multi_threaded"))]
        if let CachedPipelineState::Creating(task) = state {
            *state = match bevy_tasks::block_on(task) {
                Ok(p) => CachedPipelineState::Ok(p),
                Err(e) => CachedPipelineState::Err(e),
            };
        }

        #[cfg(any(target_arch = "wasm32", not(feature = "multi_threaded")))]
        if let CachedPipelineState::Creating(..) = state {
            let taken = mem::replace(state, CachedPipelineState::Queued);
            let CachedPipelineState::Creating(_, sync_task) = taken else {
                panic!("should be Creating");
            };
            self.pipelines[id.0].state = sync_task(self);
        }
    }

    /// Try to retrieve a compute pipeline GPU object from a cached ID.
    ///
    /// # Returns
    ///
    /// This method returns a successfully created compute pipeline if any, or `None` if the pipeline
    /// was not created yet or if there was an error during creation. You can check the actual creation
    /// state with [`PipelineCache::get_compute_pipeline_state()`].
    #[inline]
    pub fn get_compute_pipeline(&self, id: CachedComputePipelineId) -> Option<&ComputePipeline> {
        if let CachedPipelineState::Ok(Pipeline::ComputePipeline(pipeline)) =
            &self.pipelines.get(id.0)?.state
        {
            Some(pipeline)
        } else {
            None
        }
    }

    /// Insert a render pipeline into the cache, and queue its creation.
    ///
    /// The pipeline is always inserted and queued for creation. There is no attempt to deduplicate it with
    /// an already cached pipeline.
    ///
    /// # Returns
    ///
    /// This method returns the unique render shader ID of the cached pipeline, which can be used to query
    /// the caching state with [`get_render_pipeline_state()`] and to retrieve the created GPU pipeline once
    /// it's ready with [`get_render_pipeline()`].
    ///
    /// [`get_render_pipeline_state()`]: PipelineCache::get_render_pipeline_state
    /// [`get_render_pipeline()`]: PipelineCache::get_render_pipeline
    pub fn queue_render_pipeline(
        &self,
        descriptor: RenderPipelineDescriptor,
    ) -> CachedRenderPipelineId {
        let mut new_pipelines = self
            .new_pipelines
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let id = CachedRenderPipelineId(self.pipelines.len() + new_pipelines.len());
        new_pipelines.push(CachedPipeline {
            descriptor: PipelineDescriptor::RenderPipelineDescriptor(Box::new(descriptor)),
            state: CachedPipelineState::Queued,
        });
        id
    }

    /// Insert a compute pipeline into the cache, and queue its creation.
    ///
    /// The pipeline is always inserted and queued for creation. There is no attempt to deduplicate it with
    /// an already cached pipeline.
    ///
    /// # Returns
    ///
    /// This method returns the unique compute shader ID of the cached pipeline, which can be used to query
    /// the caching state with [`get_compute_pipeline_state()`] and to retrieve the created GPU pipeline once
    /// it's ready with [`get_compute_pipeline()`].
    ///
    /// [`get_compute_pipeline_state()`]: PipelineCache::get_compute_pipeline_state
    /// [`get_compute_pipeline()`]: PipelineCache::get_compute_pipeline
    pub fn queue_compute_pipeline(
        &self,
        descriptor: ComputePipelineDescriptor,
    ) -> CachedComputePipelineId {
        let mut new_pipelines = self
            .new_pipelines
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let id = CachedComputePipelineId(self.pipelines.len() + new_pipelines.len());
        new_pipelines.push(CachedPipeline {
            descriptor: PipelineDescriptor::ComputePipelineDescriptor(Box::new(descriptor)),
            state: CachedPipelineState::Queued,
        });
        id
    }

    fn set_shader(&mut self, id: AssetId<Shader>, shader: &Shader) {
        let mut shader_cache = self.shader_cache.lock().unwrap();
        let pipelines_to_queue = shader_cache.set_shader(id, shader.clone());
        for cached_pipeline in pipelines_to_queue {
            self.pipelines[cached_pipeline].state = CachedPipelineState::Queued;
            self.waiting_pipelines.insert(cached_pipeline);
        }
    }

    fn remove_shader(&mut self, shader: AssetId<Shader>) {
        let mut shader_cache = self.shader_cache.lock().unwrap();
        let pipelines_to_queue = shader_cache.remove(shader);
        for cached_pipeline in pipelines_to_queue {
            self.pipelines[cached_pipeline].state = CachedPipelineState::Queued;
            self.waiting_pipelines.insert(cached_pipeline);
        }
    }

    fn start_create_render_pipeline(
        &self,
        id: CachedPipelineId,
        descriptor: RenderPipelineDescriptor,
    ) -> CachedPipelineState {
        self.start_create_render_pipeline_internal(
            id,
            descriptor,
            self.pipeline_compilation_mode.clone(),
        )
    }

    fn start_create_render_pipeline_internal(
        &self,
        id: CachedPipelineId,
        descriptor: RenderPipelineDescriptor,
        mode: PipelineCompilationMode,
    ) -> CachedPipelineState {
        let device = self.device.clone();
        let shader_cache = self.shader_cache.clone();
        let layout_cache = self.layout_cache.clone();
        let mode_clone = mode.clone();
        #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
        let sync_descriptor = descriptor.clone();

        create_pipeline_task(
            Box::pin(async move {
                let (vertex_module, fragment_module) = {
                    let mut shader_cache = shader_cache.lock().unwrap();
                    let vertex_module = match shader_cache.get(
                        &device,
                        id,
                        descriptor.vertex.shader.id(),
                        &descriptor.vertex.shader_defs,
                    ) {
                        Ok(module) => module,
                        Err(err) => return Err(err),
                    };

                    let fragment_module = match &descriptor.fragment {
                        Some(fragment) => {
                            match shader_cache.get(
                                &device,
                                id,
                                fragment.shader.id(),
                                &fragment.shader_defs,
                            ) {
                                Ok(module) => Some(module),
                                Err(err) => return Err(err),
                            }
                        }
                        None => None,
                    };

                    (vertex_module, fragment_module)
                };

                let layout =
                    if descriptor.layout.is_empty() && descriptor.push_constant_ranges.is_empty() {
                        None
                    } else {
                        Some(layout_cache.lock().unwrap().get(
                            &device,
                            &descriptor.layout,
                            descriptor.push_constant_ranges.to_vec(),
                        ))
                    };

                let vertex_buffer_layouts = descriptor
                    .vertex
                    .buffers
                    .iter()
                    .map(|layout| RawVertexBufferLayout {
                        array_stride: layout.array_stride,
                        attributes: &layout.attributes,
                        step_mode: layout.step_mode,
                    })
                    .collect::<Vec<_>>();

                let fragment_data = descriptor.fragment.as_ref().map(|fragment| {
                    (
                        fragment_module.unwrap(),
                        fragment.entry_point.deref(),
                        fragment.targets.as_slice(),
                    )
                });

                // TODO: Expose the rest of this somehow
                let compilation_options = PipelineCompilationOptions {
                    constants: &default(),
                    zero_initialize_workgroup_memory: descriptor.zero_initialize_workgroup_memory,
                };

                let descriptor = RawRenderPipelineDescriptor {
                    multiview: None,
                    depth_stencil: descriptor.depth_stencil.clone(),
                    label: descriptor.label.as_deref(),
                    layout: layout.as_ref().map(|layout| -> &PipelineLayout { layout }),
                    multisample: descriptor.multisample,
                    primitive: descriptor.primitive,
                    vertex: RawVertexState {
                        buffers: &vertex_buffer_layouts,
                        entry_point: Some(descriptor.vertex.entry_point.deref()),
                        module: &vertex_module,
                        // TODO: Should this be the same as the fragment compilation options?
                        compilation_options: compilation_options.clone(),
                    },
                    fragment: fragment_data
                        .as_ref()
                        .map(|(module, entry_point, targets)| RawFragmentState {
                            entry_point: Some(entry_point),
                            module,
                            targets,
                            // TODO: Should this be the same as the vertex compilation options?
                            compilation_options,
                        }),
                    cache: None,
                };

                if let PipelineCompilationMode::AsyncWithHandler(pipeline_compilation_handler) =
                    mode_clone
                {
                    pipeline_compilation_handler
                        .precreate_render_pipeline(&device, &descriptor)
                        .await?;
                }

                Ok(Pipeline::RenderPipeline(
                    device.create_render_pipeline(&descriptor),
                ))
            }),
            mode,
            #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
            move |slf: &PipelineCache| {
                slf.start_create_render_pipeline_internal(
                    id,
                    sync_descriptor,
                    PipelineCompilationMode::Sync,
                )
            },
        )
    }

    fn start_create_compute_pipeline(
        &mut self,
        id: CachedPipelineId,
        descriptor: ComputePipelineDescriptor,
    ) -> CachedPipelineState {
        self.start_create_compute_pipeline_internal(
            id,
            descriptor,
            self.pipeline_compilation_mode.clone(),
        )
    }

    fn start_create_compute_pipeline_internal(
        &self,
        id: CachedPipelineId,
        descriptor: ComputePipelineDescriptor,
        mode: PipelineCompilationMode,
    ) -> CachedPipelineState {
        let device = self.device.clone();
        let shader_cache = self.shader_cache.clone();
        let layout_cache = self.layout_cache.clone();
        #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
        let sync_descriptor = descriptor.clone();

        create_pipeline_task(
            Box::pin(async move {
                let mut shader_cache = shader_cache.lock().unwrap();
                let mut layout_cache = layout_cache.lock().unwrap();

                let compute_module = match shader_cache.get(
                    &device,
                    id,
                    descriptor.shader.id(),
                    &descriptor.shader_defs,
                ) {
                    Ok(module) => module,
                    Err(err) => return Err(err),
                };

                let layout =
                    if descriptor.layout.is_empty() && descriptor.push_constant_ranges.is_empty() {
                        None
                    } else {
                        Some(layout_cache.get(
                            &device,
                            &descriptor.layout,
                            descriptor.push_constant_ranges.to_vec(),
                        ))
                    };

                drop((shader_cache, layout_cache));

                let descriptor = RawComputePipelineDescriptor {
                    label: descriptor.label.as_deref(),
                    layout: layout.as_ref().map(|layout| -> &PipelineLayout { layout }),
                    module: &compute_module,
                    entry_point: Some(&descriptor.entry_point),
                    // TODO: Expose the rest of this somehow
                    compilation_options: PipelineCompilationOptions {
                        constants: &default(),
                        zero_initialize_workgroup_memory: descriptor
                            .zero_initialize_workgroup_memory,
                    },
                    cache: None,
                };

                Ok(Pipeline::ComputePipeline(
                    device.create_compute_pipeline(&descriptor),
                ))
            }),
            mode,
            #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
            move |slf: &PipelineCache| {
                slf.start_create_compute_pipeline_internal(
                    id,
                    sync_descriptor,
                    PipelineCompilationMode::Sync,
                )
            },
        )
    }

    /// Process the pipeline queue and create all pending pipelines if possible.
    ///
    /// This is generally called automatically during the [`RenderSet::Render`] step, but can
    /// be called manually to force creation at a different time.
    ///
    /// [`RenderSet::Render`]: crate::RenderSet::Render
    pub fn process_queue(&mut self) {
        self.process_queue_inner(None);
    }

    /// Spread world-entry work across frames using the scene loop's target.
    /// Explicit calls to [`Self::process_queue`] still force the entire queue.
    pub fn pace_pipeline_starts(&mut self, frame_target: Duration) {
        self.pacing
            .get_or_insert_with(|| Box::new(PipelinePacing::new(frame_target)))
            .frame_target = frame_target;
    }

    /// Deferred starts and the oldest wait, or None outside the pacing window.
    pub fn pipeline_wait(&self) -> Option<PipelineWait> {
        self.pacing.as_ref().map(|p| PipelineWait {
            deferred: p.deferred.len(),
            oldest: p.oldest.map_or(Duration::ZERO, |at| at.elapsed()),
        })
    }

    fn register_new_pipelines(&mut self) {
        let mut new = self
            .new_pipelines
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        for pipeline in new.drain(..) {
            self.waiting_pipelines.insert(self.pipelines.len());
            self.pipelines.push(pipeline);
        }
    }

    fn process_queue_inner(&mut self, pacing: Option<&mut PipelinePacing>) {
        self.register_new_pipelines();
        let waiting = mem::take(&mut self.waiting_pipelines);
        let mut pipelines = mem::take(&mut self.pipelines);
        if let Some(pacing) = pacing {
            let mut starts = Vec::new();
            for id in waiting {
                if matches!(pipelines[id].state, CachedPipelineState::Queued) {
                    starts.push(id);
                } else {
                    // Poll completions and process errors even when out of starts.
                    self.process_pipeline(&mut pipelines[id], id);
                }
            }
            let pending = match &self.pipeline_compilation_mode {
                PipelineCompilationMode::AsyncWithHandler(handler) => handler.pending_count(),
                _ => 0,
            };
            let count = {
                let shaders = self
                    .shader_cache
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                // Missing assets are not device work. Retry them without holding the HUD.
                starts.retain(|&id| {
                    if shaders.ready(&pipelines[id].descriptor) {
                        true
                    } else {
                        self.waiting_pipelines.insert(id);
                        false
                    }
                });
                pacing.select(&mut starts, Instant::now(), pending, |id| {
                    shaders.estimate(&pipelines[id].descriptor)
                })
            };
            self.waiting_pipelines.extend(starts.drain(count..));
            for id in starts {
                self.process_pipeline(&mut pipelines[id], id);
            }
        } else {
            for id in waiting {
                self.process_pipeline(&mut pipelines[id], id);
            }
        }
        self.pipelines = pipelines;
    }

    fn process_pipeline(&mut self, cached_pipeline: &mut CachedPipeline, id: usize) {
        match &mut cached_pipeline.state {
            CachedPipelineState::Queued => {
                cached_pipeline.state = match &cached_pipeline.descriptor {
                    PipelineDescriptor::RenderPipelineDescriptor(descriptor) => {
                        self.start_create_render_pipeline(id, *descriptor.clone())
                    }
                    PipelineDescriptor::ComputePipelineDescriptor(descriptor) => {
                        self.start_create_compute_pipeline(id, *descriptor.clone())
                    }
                };
            }

            CachedPipelineState::Creating(task, ..) => match bevy_tasks::futures::check_ready(task)
            {
                Some(Ok(pipeline)) => {
                    cached_pipeline.state = CachedPipelineState::Ok(pipeline);
                    return;
                }
                Some(Err(err)) => cached_pipeline.state = CachedPipelineState::Err(err),
                _ => (),
            },

            CachedPipelineState::Err(err) => match err {
                // Retry
                PipelineCacheError::ShaderNotLoaded(_)
                | PipelineCacheError::ShaderImportNotYetAvailable => {
                    cached_pipeline.state = CachedPipelineState::Queued;
                }

                // Shader could not be processed ... retrying won't help
                PipelineCacheError::ProcessShaderError(err) => {
                    let error_detail =
                        err.emit_to_string(&self.shader_cache.lock().unwrap().composer);
                    error!("failed to process shader:\n{}", error_detail);
                    return;
                }
                PipelineCacheError::RenderPipelineRejected(reason) => {
                    error!("device rejected render pipeline {id}: {reason}");
                    return;
                }
                PipelineCacheError::CreateShaderModule(description) => {
                    error!("failed to create shader module: {}", description);
                    return;
                }
            },

            CachedPipelineState::Ok(_) => return,
        }

        // Retry
        self.waiting_pipelines.insert(id);
    }

    pub(crate) fn process_pipeline_queue_system(mut cache: ResMut<Self>) {
        cache.process_frame();
    }

    fn process_frame(&mut self) {
        let mut pacing = self.pacing.take().filter(|p| !p.finished());
        self.process_queue_inner(pacing.as_deref_mut());
        self.pacing = pacing;
    }

    pub(crate) fn extract_shaders(
        mut cache: ResMut<Self>,
        shaders: Extract<Res<Assets<Shader>>>,
        mut events: Extract<EventReader<AssetEvent<Shader>>>,
    ) {
        for event in events.read() {
            #[expect(
                clippy::match_same_arms,
                reason = "LoadedWithDependencies is marked as a TODO, so it's likely this will no longer lint soon."
            )]
            match event {
                // PERF: Instead of blocking waiting for the shader cache lock, try again next frame if the lock is currently held
                AssetEvent::Added { id } | AssetEvent::Modified { id } => {
                    if let Some(shader) = shaders.get(*id) {
                        cache.set_shader(*id, shader);
                    }
                }
                AssetEvent::Removed { id } => cache.remove_shader(*id),
                AssetEvent::Unused { .. } => {}
                AssetEvent::LoadedWithDependencies { .. } => {
                    // TODO: handle this
                }
            }
        }
    }
}

fn create_pipeline_task(
    task: BoxedFuture<'static, Result<Pipeline, PipelineCacheError>>,
    mode: PipelineCompilationMode,
    #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
    sync_task: impl FnOnce(&PipelineCache) -> CachedPipelineState + Send + Sync + 'static,
) -> CachedPipelineState {
    match mode {
        PipelineCompilationMode::Sync => match futures_lite::future::block_on(task) {
            Ok(pipeline) => CachedPipelineState::Ok(pipeline),
            Err(err) => CachedPipelineState::Err(err),
        },
        PipelineCompilationMode::Async | PipelineCompilationMode::AsyncWithHandler(_) => {
            #[cfg(all(not(target_arch = "wasm32"), feature = "multi_threaded"))]
            let task = bevy_tasks::AsyncComputeTaskPool::get().spawn(task);
            // The task is not `Send` here (wgpu's objects are tied to this thread): it runs on
            // this thread, and on the web ahead of the first use through `sync_task`.
            #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
            let task = bevy_tasks::AsyncComputeTaskPool::get().spawn_local(task);
            return CachedPipelineState::Creating(
                task,
                #[cfg(not(all(not(target_arch = "wasm32"), feature = "multi_threaded")))]
                Box::new(sync_task),
            );
        }
    }
}

/// Type of error returned by a [`PipelineCache`] when the creation of a GPU pipeline object failed.
#[derive(Error, Debug)]
pub enum PipelineCacheError {
    #[error(
        "Pipeline could not be compiled because the following shader could not be loaded: {0:?}"
    )]
    ShaderNotLoaded(AssetId<Shader>),
    #[error(transparent)]
    ProcessShaderError(#[from] naga_oil::compose::ComposerError),
    #[error("Shader import not yet available.")]
    ShaderImportNotYetAvailable,
    #[error("Could not create shader module: {0}")]
    CreateShaderModule(String),
    #[error("The device rejected the render pipeline: {0}")]
    RenderPipelineRejected(String),
}

// TODO: This needs to be kept up to date with the capabilities in the `create_validator` function in wgpu-core
// https://github.com/gfx-rs/wgpu/blob/trunk/wgpu-core/src/device/mod.rs#L449
// We can't use the `wgpu-core` function to detect the device's capabilities because `wgpu-core` isn't included in WebGPU builds.
/// Get the device's capabilities for use in `naga_oil`.
fn get_capabilities(features: Features, downlevel: DownlevelFlags) -> Capabilities {
    let mut capabilities = Capabilities::empty();
    capabilities.set(
        Capabilities::PUSH_CONSTANT,
        features.contains(Features::PUSH_CONSTANTS),
    );
    capabilities.set(
        Capabilities::FLOAT64,
        features.contains(Features::SHADER_F64),
    );
    capabilities.set(
        Capabilities::PRIMITIVE_INDEX,
        features.contains(Features::SHADER_PRIMITIVE_INDEX),
    );
    capabilities.set(
        Capabilities::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING,
        features.contains(Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING),
    );
    capabilities.set(
        Capabilities::UNIFORM_BUFFER_AND_STORAGE_TEXTURE_ARRAY_NON_UNIFORM_INDEXING,
        features.contains(Features::UNIFORM_BUFFER_AND_STORAGE_TEXTURE_ARRAY_NON_UNIFORM_INDEXING),
    );
    // TODO: This needs a proper wgpu feature
    capabilities.set(
        Capabilities::SAMPLER_NON_UNIFORM_INDEXING,
        features.contains(Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING),
    );
    capabilities.set(
        Capabilities::STORAGE_TEXTURE_16BIT_NORM_FORMATS,
        features.contains(Features::TEXTURE_FORMAT_16BIT_NORM),
    );
    capabilities.set(
        Capabilities::MULTIVIEW,
        features.contains(Features::MULTIVIEW),
    );
    capabilities.set(
        Capabilities::EARLY_DEPTH_TEST,
        features.contains(Features::SHADER_EARLY_DEPTH_TEST),
    );
    capabilities.set(
        Capabilities::SHADER_INT64,
        features.contains(Features::SHADER_INT64),
    );
    capabilities.set(
        Capabilities::SHADER_INT64_ATOMIC_MIN_MAX,
        features.intersects(
            Features::SHADER_INT64_ATOMIC_MIN_MAX | Features::SHADER_INT64_ATOMIC_ALL_OPS,
        ),
    );
    capabilities.set(
        Capabilities::SHADER_INT64_ATOMIC_ALL_OPS,
        features.contains(Features::SHADER_INT64_ATOMIC_ALL_OPS),
    );
    capabilities.set(
        Capabilities::MULTISAMPLED_SHADING,
        downlevel.contains(DownlevelFlags::MULTISAMPLED_SHADING),
    );
    capabilities.set(
        Capabilities::DUAL_SOURCE_BLENDING,
        features.contains(Features::DUAL_SOURCE_BLENDING),
    );
    capabilities.set(
        Capabilities::CUBE_ARRAY_TEXTURES,
        downlevel.contains(DownlevelFlags::CUBE_ARRAY_TEXTURES),
    );
    capabilities.set(
        Capabilities::SUBGROUP,
        features.intersects(Features::SUBGROUP | Features::SUBGROUP_VERTEX),
    );
    capabilities.set(
        Capabilities::SUBGROUP_BARRIER,
        features.intersects(Features::SUBGROUP_BARRIER),
    );
    capabilities.set(
        Capabilities::SUBGROUP_VERTEX_STAGE,
        features.contains(Features::SUBGROUP_VERTEX),
    );
    capabilities.set(
        Capabilities::SHADER_FLOAT32_ATOMIC,
        features.contains(Features::SHADER_FLOAT32_ATOMIC),
    );
    capabilities.set(
        Capabilities::TEXTURE_ATOMIC,
        features.contains(Features::TEXTURE_ATOMIC),
    );
    capabilities.set(
        Capabilities::TEXTURE_INT64_ATOMIC,
        features.contains(Features::TEXTURE_INT64_ATOMIC),
    );

    capabilities
}

#[cfg(test)]
mod pipeline_rejection {
    use super::*;
    use bevy_platform::time::Instant;
    use core::time::Duration;

    pub(super) struct Reject;
    impl PipelineCompilationHandler for Reject {
        fn precreate_render_pipeline<'a>(
            &self,
            _: &'a RenderDevice,
            _: &'a RawRenderPipelineDescriptor,
        ) -> BoxedFuture<'a, Result<(), PipelineCacheError>> {
            Box::pin(async {
                Err(PipelineCacheError::RenderPipelineRejected(
                    "test rejection".into(),
                ))
            })
        }
    }

    #[test]
    fn a_rejected_pipeline_stays_failed() {
        let instance = wgpu::Instance::default();
        let Some(adapter) = bevy_tasks::block_on(instance.request_adapter(&default())) else {
            assert!(
                !(cfg!(target_os = "linux") && std::env::var_os("CI").is_some()),
                "Linux CI requires a Vulkan adapter for the pipeline integration test"
            );
            eprintln!("No graphics adapter available for pipeline cache integration test");
            return;
        };
        let (device, _queue) =
            bevy_tasks::block_on(adapter.request_device(&default(), None)).unwrap();
        let pool = bevy_tasks::AsyncComputeTaskPool::get_or_init(bevy_tasks::TaskPool::new);
        let mut cache = PipelineCache::new(
            device.into(),
            RenderAdapter(Arc::new(WgpuWrapper::new(adapter))),
            PipelineCompilationMode::async_with_handler(Reject),
        );
        let descriptor = RenderPipelineDescriptor {
            label: None,
            layout: vec![],
            push_constant_ranges: vec![],
            vertex: VertexState {
                shader: default(),
                shader_defs: vec![],
                entry_point: "vertex".into(),
                buffers: vec![],
            },
            primitive: default(),
            depth_stencil: None,
            multisample: default(),
            fragment: None,
            zero_initialize_workgroup_memory: false,
        };
        cache.set_shader(
            descriptor.vertex.shader.id(),
            &Shader::from_wgsl(
                "@vertex fn vertex() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }",
                "rejected.wgsl",
            ),
        );
        let id = cache.queue_render_pipeline(descriptor);
        cache.process_queue();
        let start = Instant::now();
        while cache.waiting_pipelines().next().is_some() {
            assert!(start.elapsed() < Duration::from_secs(10));
            pool.with_local_executor(|executor| {
                executor.try_tick();
            });
            std::thread::sleep(Duration::from_millis(1));
            cache.process_queue();
        }
        cache.process_queue();
        assert!(matches!(
            cache.get_render_pipeline_state(id),
            CachedPipelineState::Err(PipelineCacheError::RenderPipelineRejected(_))
        ));
        assert!(cache.get_render_pipeline(id).is_none());
    }
}

/// Snapshot of pipeline starts held back by the frame budget.
pub struct PipelineWait {
    pub deferred: usize,
    pub oldest: Duration,
}

struct PipelinePacing {
    started: Instant,
    frame_target: Duration,
    saw_burst: bool,
    deferred: HashMap<usize, Instant>,
    scratch: HashMap<usize, Instant>,
    oldest: Option<Instant>,
}

impl PipelinePacing {
    const BURST_THRESHOLD: usize = 16;
    const MIN_WINDOW: Duration = Duration::from_secs(6);
    const MAX_WINDOW: Duration = Duration::from_secs(30);

    fn new(frame_target: Duration) -> Self {
        Self {
            started: Instant::now(),
            frame_target,
            saw_burst: false,
            deferred: default(),
            scratch: default(),
            oldest: None,
        }
    }

    fn finished(&self) -> bool {
        // Once the window expires, drain outstanding starts under the same per-frame cap.
        let elapsed = self.started.elapsed();
        self.deferred.is_empty()
            && (elapsed >= Self::MAX_WINDOW || (self.saw_burst && elapsed >= Self::MIN_WINDOW))
    }

    fn select(
        &mut self,
        ids: &mut [usize],
        now: Instant,
        pending: usize,
        cost: impl Fn(usize) -> f32,
    ) -> usize {
        self.saw_burst |= ids.len() > Self::BURST_THRESHOLD;
        ids.sort_unstable_by_key(|id| (self.deferred.get(id).copied().unwrap_or(now), *id));
        let age = ids
            .first()
            .and_then(|id| self.deferred.get(id))
            .map_or(Duration::ZERO, |t| now.saturating_duration_since(*t));
        let count = start_budget(
            ids.iter().map(|&id| cost(id)),
            self.frame_target,
            age,
            pending,
        );
        // Sorted by first deferral, so diagnostics need no additional scan.
        let waiting = &ids[count..];
        self.scratch.clear();
        for &id in waiting {
            let since = self.deferred.get(&id).copied().unwrap_or(now);
            self.scratch.insert(id, since);
        }
        mem::swap(&mut self.deferred, &mut self.scratch);
        self.oldest = waiting.first().map(|id| self.deferred[id]);
        count
    }
}

impl ShaderCache {
    fn imports_ready(shader: &Shader, data: Option<&ShaderData>) -> bool {
        let required = shader
            .imports()
            .filter(|import| matches!(import, ShaderImport::AssetPath(_)))
            .count();
        let resolved = data.map_or(0, |data| {
            data.resolved_imports
                .keys()
                .filter(|import| matches!(import, ShaderImport::AssetPath(_)))
                .count()
        });
        required == resolved
    }

    fn ready(&self, descriptor: &PipelineDescriptor) -> bool {
        let ready = |id| {
            self.shaders
                .get(&id)
                .is_some_and(|shader| Self::imports_ready(shader, self.data.get(&id)))
        };
        match descriptor {
            PipelineDescriptor::RenderPipelineDescriptor(d) => {
                ready(d.vertex.shader.id())
                    && d.fragment.as_ref().is_none_or(|f| ready(f.shader.id()))
            }
            PipelineDescriptor::ComputePipelineDescriptor(d) => ready(d.shader.id()),
        }
    }

    fn estimate(&self, descriptor: &PipelineDescriptor) -> f32 {
        const NEW_SHADER_MS: f32 = 3.0;
        const DESCRIPTOR_MS: f32 = 0.5;
        let stage = |id: AssetId<Shader>, defs: &[ShaderDefVal]| {
            let Some(shader) = self.shaders.get(&id) else {
                return 0.0;
            };
            let data = self.data.get(&id);
            if data.is_some_and(|d| d.processed_shaders.contains_key(defs))
                || !Self::imports_ready(shader, data)
            {
                return 0.0;
            }
            data.and_then(|d| d.compile_ms).unwrap_or(NEW_SHADER_MS)
        };
        // Include descriptor creation even if both shader modules are cached.
        DESCRIPTOR_MS
            + match descriptor {
                PipelineDescriptor::RenderPipelineDescriptor(d) => {
                    stage(d.vertex.shader.id(), &d.vertex.shader_defs)
                        + d.fragment
                            .as_ref()
                            .map_or(0.0, |f| stage(f.shader.id(), &f.shader_defs))
                }
                PipelineDescriptor::ComputePipelineDescriptor(d) => {
                    stage(d.shader.id(), &d.shader_defs)
                }
            }
    }
}

fn start_budget(
    costs: impl Iterator<Item = f32>,
    frame_target: Duration,
    age: Duration,
    pending: usize,
) -> usize {
    // Leave half the target frame for rendering. Every three target frames
    // grant the oldest work a larger minimum share, even under device pressure.
    const MAX_STARTS: usize = 8;
    const MAX_PENDING: usize = 4;
    const FRAME_SHARE: f32 = 0.5;
    let mut remaining = frame_target.as_secs_f32() * 1000.0 * FRAME_SHARE;
    let intervals = age.as_nanos() / frame_target.as_nanos().max(1);
    let floor = (1 + (intervals / 3).min(4) as usize * 2).min(MAX_STARTS);
    let cap = if pending >= MAX_PENDING {
        floor
    } else {
        MAX_STARTS
    };
    let mut count = 0;
    for cost in costs.take(cap) {
        if count >= floor && cost > remaining {
            break;
        }
        remaining -= cost;
        count += 1;
    }
    count
}

#[cfg(test)]
mod pipeline_pacing {
    use super::*;

    #[test]
    fn shorter_target_frames_start_less_work_and_old_requests_progress_under_pressure() {
        let target = Duration::from_secs_f32(1.0 / 60.0);
        let starts = |frame, age, pending| start_budget([3.0; 24].into_iter(), frame, age, pending);
        assert!(starts(target / 2, Duration::ZERO, 0) < starts(target * 2, Duration::ZERO, 0));
        let fresh = starts(target, Duration::ZERO, 20);
        assert!(fresh > 0);
        assert!(starts(target, target * 10, 20) > fresh);
    }

    #[test]
    fn older_requests_precede_new_arrivals_and_the_window_has_a_deadline() {
        let mut pacing = PipelinePacing::new(Duration::from_secs_f32(1.0 / 60.0));
        let now = pacing.started;
        let mut ids = [2, 3, 4];
        pacing.select(&mut ids, now, 20, |_| 100.0);
        let mut next = [1, 4, 3];
        pacing.select(&mut next, now + Duration::from_millis(10), 20, |_| 100.0);
        assert_eq!(next.last(), Some(&1));
        assert_eq!(pacing.oldest, Some(now));
        assert!(!pacing.deferred.contains_key(&2));
        pacing.started -= Duration::from_secs(60);
        assert!(!pacing.finished());
        let mut backlog = [0; 32];
        assert_eq!(pacing.select(&mut backlog, Instant::now(), 0, |_| 0.0), 8);
        pacing.select(&mut [], Instant::now(), 0, |_| 0.0);
        assert!(pacing.finished());
        assert!(pacing.oldest.is_none());
    }

    use super::pipeline_rejection::Reject;

    #[test]
    fn deferred_blits_retries_and_rejections_survive_paced_frames() {
        let instance = wgpu::Instance::default();
        let Some(adapter) = bevy_tasks::block_on(instance.request_adapter(&default())) else {
            assert!(
                !(cfg!(target_os = "linux") && std::env::var_os("CI").is_some()),
                "Linux CI requires a Vulkan adapter for the pipeline integration test"
            );
            eprintln!("No graphics adapter available for pipeline cache integration test");
            return;
        };
        let (device, _queue) =
            bevy_tasks::block_on(adapter.request_device(&default(), None)).unwrap();
        let pool = bevy_tasks::AsyncComputeTaskPool::get_or_init(bevy_tasks::TaskPool::new);
        let mut cache = PipelineCache::new(
            device.into(),
            RenderAdapter(Arc::new(WgpuWrapper::new(adapter))),
            PipelineCompilationMode::Sync,
        );
        let descriptor = RenderPipelineDescriptor {
            label: None,
            layout: vec![],
            push_constant_ranges: vec![],
            vertex: VertexState {
                shader: default(),
                shader_defs: vec![],
                entry_point: "vertex".into(),
                buffers: vec![],
            },
            primitive: default(),
            depth_stencil: None,
            multisample: default(),
            fragment: None,
            zero_initialize_workgroup_memory: false,
        };
        let estimate = |cache: &PipelineCache| {
            cache.shader_cache.lock().unwrap().estimate(
                &PipelineDescriptor::RenderPipelineDescriptor(Box::new(descriptor.clone())),
            )
        };
        let retry_cost = estimate(&cache);
        let ids: Vec<_> = (0..24)
            .map(|_| cache.queue_render_pipeline(descriptor.clone()))
            .collect();
        cache.pace_pipeline_starts(Duration::from_secs_f32(1.0 / 60.0));
        cache.process_frame();
        let deferred = |cache: &PipelineCache, id| {
            matches!(
                cache.get_render_pipeline_state(id),
                CachedPipelineState::Queued
            )
        };
        let blit = *ids.last().unwrap();
        assert!(deferred(&cache, blit));
        assert!(cache.waiting_pipelines().any(|id| id == blit.0));
        cache.block_on_render_pipeline(blit);
        assert!(matches!(
            cache.get_render_pipeline_state(blit),
            CachedPipelineState::Err(PipelineCacheError::ShaderNotLoaded(_))
        ));
        assert!(deferred(&cache, ids[20]));
        cache.pipeline_compilation_mode = PipelineCompilationMode::async_with_handler(Reject);
        let initial = cache.pipeline_wait().unwrap().deferred;
        assert_eq!(initial, 0);
        cache.pace_pipeline_starts(Duration::from_secs_f32(1.0 / 30.0));
        assert_eq!(cache.pipeline_wait().unwrap().deferred, initial);
        cache.process_frame();
        assert_eq!(cache.pipeline_wait().unwrap().deferred, 0);
        assert!(deferred(&cache, blit));
        cache.set_shader(
            descriptor.vertex.shader.id(),
            &Shader::from_wgsl(
                "@vertex fn vertex() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }",
                "paced.wgsl",
            ),
        );
        assert!(estimate(&cache) > retry_cost);
        cache.process_frame();
        assert!(cache.pipeline_wait().unwrap().deferred > 0);
        let start = Instant::now();
        while cache.waiting_pipelines().next().is_some() {
            assert!(start.elapsed() < Duration::from_secs(10));
            cache.process_frame();
            pool.with_local_executor(|executor| {
                executor.try_tick();
            });
            std::thread::yield_now();
        }
        assert_eq!(cache.pipeline_wait().unwrap().deferred, 0);
        for id in ids {
            assert!(matches!(
                cache.get_render_pipeline_state(id),
                CachedPipelineState::Err(PipelineCacheError::RenderPipelineRejected(_))
            ));
            assert!(cache.get_render_pipeline(id).is_none());
        }
        cache.pacing.as_mut().unwrap().started -= Duration::from_secs(10);
        cache.process_frame();
        assert!(cache.pipeline_wait().is_none());
    }
}
