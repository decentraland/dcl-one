// Decompresses KHR_draco_mesh_compression geometry in place: decoded attribute
// and index data is appended to the binary chunk as new buffer views, the
// primitives' accessors are pointed at them, and the extension is stripped, so
// the result is a plain gltf the engine can load.

use std::collections::{HashMap, HashSet};

use draco_oxide_core::{attribute::Attribute, mesh::Mesh};
use gltf_json::{
    accessor::{ComponentType, GenericComponentType, Type},
    validation::Checked,
    Index,
};

use super::start_view;

const DRACO_EXTENSION: &str = "KHR_draco_mesh_compression";

#[derive(Debug, thiserror::Error)]
pub enum DracoError {
    #[error("decode: {0:?}")]
    Decode(draco_oxide_decoder::Err),
    #[error("malformed {0}")]
    Malformed(&'static str),
    #[error("unsupported {0}")]
    Unsupported(&'static str),
    #[error("decoded geometry too large")]
    TooLarge,
}

struct PrimitiveWork {
    view: usize,
    // (draco attribute unique id, accessor index)
    attributes: Vec<(usize, usize)>,
    indices: Option<usize>,
}

/// Decodes every draco-compressed primitive, rewriting `root` and appending the
/// decoded data to `bin`. Returns the indices of the now-dead compressed buffer
/// views (for the caller to drop when it rebuilds the binary chunk).
pub fn decompress(root: &mut gltf_json::Root, bin: &mut Vec<u8>) -> Result<Vec<usize>, DracoError> {
    // gather work first: decoding mutates accessors/views/bin, which can't be
    // borrowed while iterating primitives
    let mut work = Vec::new();
    for mesh in root.meshes.iter_mut() {
        for primitive in mesh.primitives.iter_mut() {
            let Some(ext) = primitive
                .extensions
                .as_mut()
                .and_then(|e| e.others.remove(DRACO_EXTENSION))
            else {
                continue;
            };

            let view =
                ext.get("bufferView")
                    .and_then(serde_json::Value::as_u64)
                    .ok_or(DracoError::Malformed("extension bufferView"))? as usize;
            let ext_attributes = ext
                .get("attributes")
                .and_then(serde_json::Value::as_object)
                .ok_or(DracoError::Malformed("extension attributes"))?;

            let mut attributes = Vec::new();
            for (semantic, unique_id) in ext_attributes {
                let unique_id = unique_id
                    .as_u64()
                    .ok_or(DracoError::Malformed("attribute id"))?
                    as usize;
                let accessor = primitive
                    .attributes
                    .iter()
                    .find(|(k, _)| k.to_string() == *semantic)
                    .map(|(_, v)| v.value())
                    .ok_or(DracoError::Malformed(
                        "extension attribute not in primitive",
                    ))?;
                attributes.push((unique_id, accessor));
            }

            work.push(PrimitiveWork {
                view,
                attributes,
                indices: primitive.indices.map(|i| i.value()),
            });
        }
    }

    // take the primitives that share a compressed view together, in the order the views are first
    // used: the view is decoded once, and an accessor they share is written once
    let mut first_use = HashMap::new();
    for prim in &work {
        let next = first_use.len();
        first_use.entry(prim.view).or_insert(next);
    }
    work.sort_by_key(|prim| first_use[&prim.view]);

    let mut dead_views = Vec::new();
    for sharing in work.chunk_by(|a, b| a.view == b.view) {
        let view_idx = sharing[0].view;
        let view = root
            .buffer_views
            .get(view_idx)
            .ok_or(DracoError::Malformed("bufferView out of range"))?;
        let compressed = super::view_range(view)
            .and_then(|range| bin.get(range))
            .ok_or(DracoError::Malformed("bufferView out of binary range"))?;

        let mesh = draco_oxide_decoder::decode_mesh(compressed).map_err(DracoError::Decode)?;

        let mut written = HashSet::new();
        for prim in sharing {
            if let Some(acc_idx) = prim.indices {
                if written.insert((None, acc_idx)) {
                    write_indices(root, bin, &mesh, acc_idx)?;
                }
            }

            for &(unique_id, acc_idx) in &prim.attributes {
                if !written.insert((Some(unique_id), acc_idx)) {
                    continue;
                }
                let attribute = mesh
                    .get_attributes()
                    .iter()
                    .find(|a| a.get_id().as_usize() == unique_id)
                    .ok_or(DracoError::Malformed("attribute id not in draco stream"))?;
                write_attribute(root, bin, attribute, acc_idx)?;
            }
        }

        dead_views.push(view_idx);
    }

    if !dead_views.is_empty() {
        root.extensions_used.retain(|e| e != DRACO_EXTENSION);
        root.extensions_required.retain(|e| e != DRACO_EXTENSION);
    }

    Ok(dead_views)
}

fn write_indices(
    root: &mut gltf_json::Root,
    bin: &mut Vec<u8>,
    mesh: &Mesh,
    acc_idx: usize,
) -> Result<(), DracoError> {
    let faces = mesh.get_faces();
    let accessor = root
        .accessors
        .get(acc_idx)
        .ok_or(DracoError::Malformed("indices accessor out of range"))?;

    // keep the declared index width where the point count still fits, else widen
    let max = faces
        .iter()
        .flatten()
        .map(|p| usize::from(*p))
        .max()
        .unwrap_or(0);
    let declared = match accessor.component_type {
        Checked::Valid(GenericComponentType(ct)) => ct,
        Checked::Invalid => ComponentType::U32,
    };
    let component_type = match declared {
        ComponentType::U8 if max <= u8::MAX as usize => ComponentType::U8,
        ComponentType::U16 if max <= u16::MAX as usize => ComponentType::U16,
        _ => ComponentType::U32,
    };

    let offset = faces
        .len()
        .checked_mul(3 * component_type.size())
        .and_then(|len| start_view(bin, len))
        .ok_or(DracoError::TooLarge)?;
    for index in faces.iter().flatten() {
        let index = usize::from(*index);
        match component_type {
            ComponentType::U8 => bin.push(index as u8),
            ComponentType::U16 => bin.extend_from_slice(&(index as u16).to_le_bytes()),
            _ => bin.extend_from_slice(&(index as u32).to_le_bytes()),
        }
    }

    let view = push_view(root, offset, bin.len() - offset);
    let accessor = &mut root.accessors[acc_idx];
    accessor.buffer_view = Some(view);
    accessor.byte_offset = None;
    accessor.count = (faces.len() * 3).into();
    accessor.component_type = Checked::Valid(GenericComponentType(component_type));
    Ok(())
}

fn write_attribute(
    root: &mut gltf_json::Root,
    bin: &mut Vec<u8>,
    attribute: &Attribute,
    acc_idx: usize,
) -> Result<(), DracoError> {
    use draco_oxide_core::attribute::ComponentDataType;

    let component_type = match attribute.get_component_type() {
        ComponentDataType::F32 => ComponentType::F32,
        ComponentDataType::U8 => ComponentType::U8,
        ComponentDataType::U16 => ComponentType::U16,
        ComponentDataType::U32 => ComponentType::U32,
        ComponentDataType::I8 => ComponentType::I8,
        ComponentDataType::I16 => ComponentType::I16,
        _ => return Err(DracoError::Unsupported("component type")),
    };

    let accessor = root
        .accessors
        .get(acc_idx)
        .ok_or(DracoError::Malformed("attribute accessor out of range"))?;
    let multiplicity = match accessor.type_ {
        Checked::Valid(Type::Scalar) => 1,
        Checked::Valid(Type::Vec2) => 2,
        Checked::Valid(Type::Vec3) => 3,
        Checked::Valid(Type::Vec4) => 4,
        Checked::Valid(Type::Mat2) => 4,
        Checked::Valid(Type::Mat3) => 9,
        Checked::Valid(Type::Mat4) => 16,
        Checked::Invalid => return Err(DracoError::Malformed("accessor type")),
    };
    if attribute.get_num_components() != multiplicity {
        return Err(DracoError::Unsupported(
            "attribute component count mismatch",
        ));
    }

    // flatten the unique-value buffer out to per-point values
    let element_size = component_type.size() * multiplicity;
    let offset = attribute
        .len()
        // the unique values are copied out too
        .max(attribute.num_unique_values())
        .checked_mul(element_size)
        .and_then(|len| start_view(bin, len))
        .ok_or(DracoError::TooLarge)?;
    let values = attribute.get_data_as_bytes();
    match attribute.point_map_as_slice() {
        None => bin.extend_from_slice(&values),
        Some(map) => {
            for value_idx in map {
                let start = usize::from(*value_idx) * element_size;
                let value = values
                    .get(start..start + element_size)
                    .ok_or(DracoError::Malformed("point value out of range"))?;
                bin.extend_from_slice(value);
            }
        }
    }

    let view = push_view(root, offset, bin.len() - offset);
    let accessor = &mut root.accessors[acc_idx];
    accessor.buffer_view = Some(view);
    accessor.byte_offset = None;
    accessor.count = attribute.len().into();
    accessor.component_type = Checked::Valid(GenericComponentType(component_type));
    Ok(())
}

fn push_view(
    root: &mut gltf_json::Root,
    offset: usize,
    len: usize,
) -> Index<gltf_json::buffer::View> {
    let index = Index::new(root.buffer_views.len() as u32);
    root.buffer_views.push(gltf_json::buffer::View {
        buffer: gltf_json::Index::new(0),
        byte_length: len.into(),
        byte_offset: Some(offset.into()),
        byte_stride: None,
        name: Some("Draco_Decoded".into()),
        target: None,
        extensions: None,
        extras: Default::default(),
    });
    index
}

#[cfg(test)]
pub(super) mod tests {
    use super::super::{process_gltf, view_range, GltfProcessError, MAX_REBUILT_BIN};
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use draco_oxide_core::{
        attribute::{AttributeDomain, AttributeId, AttributeType},
        types::{AttributeValueIdx, NdVector, VecPointIdx},
    };
    use serde_json::json;

    /// A cube, from the decoder's own test data.
    const CUBE: &[u8] = include_bytes!("../../testdata/draco_cube.drc");

    /// A .gltf of the cube, whose compressed data is at `offset` of its buffer.
    fn cube_at(offset: u64) -> Vec<u8> {
        json!({
            "asset": {"version": "2.0"},
            "extensionsUsed": [DRACO_EXTENSION],
            "extensionsRequired": [DRACO_EXTENSION],
            "buffers": [{
                "byteLength": CUBE.len(),
                "uri": format!("data:application/octet-stream;base64,{}", STANDARD.encode(CUBE)),
            }],
            "bufferViews": [{"buffer": 0, "byteOffset": offset, "byteLength": CUBE.len()}],
            "accessors": [
                {"componentType": 5123, "type": "SCALAR", "count": 36},
                {
                    "componentType": 5126, "type": "VEC3", "count": 24,
                    "min": [0, 0, 0], "max": [1, 1, 1],
                },
            ],
            "meshes": [{"primitives": [{
                "indices": 0,
                "attributes": {"POSITION": 1},
                "extensions": {(DRACO_EXTENSION): {
                    "bufferView": 0,
                    // the cube's attribute 0 is its normals
                    "attributes": {"POSITION": 1},
                }},
            }]}],
        })
        .to_string()
        .into_bytes()
    }

    pub fn draco_cube() -> Vec<u8> {
        cube_at(0)
    }

    #[test]
    fn a_compressed_cube_is_repaired_to_plain_geometry() {
        let output = process_gltf(&draco_cube(), true).unwrap();
        let gltf = gltf::Gltf::from_slice(&output).unwrap();
        assert!(gltf.extensions_used().next().is_none());
        assert!(gltf.extensions_required().next().is_none());

        let primitive = gltf.meshes().next().unwrap().primitives().next().unwrap();
        let reader = primitive.reader(|_| gltf.blob.as_deref());
        let positions: Vec<[f32; 3]> = reader.read_positions().unwrap().collect();
        assert_eq!(positions.len(), 24);
        // each of the 8 corners belongs to 3 faces, which have their own normals
        for corner in 0..8 {
            let corner = [0, 1, 2].map(|axis| ((corner >> axis) & 1) as f32);
            assert_eq!(positions.iter().filter(|p| **p == corner).count(), 3);
        }
        let indices: Vec<u32> = reader.read_indices().unwrap().into_u32().collect();
        assert_eq!(indices.len(), 36);
        assert!(indices.iter().all(|index| *index < 24));
    }

    /// Primitives that differ only in material usually share the compressed data and accessors.
    #[test]
    fn primitives_that_share_a_compressed_view_are_all_repaired() {
        let mut cube: serde_json::Value = serde_json::from_slice(&draco_cube()).unwrap();
        let accessors = cube["accessors"].as_array_mut().unwrap();
        accessors.extend_from_within(..);
        let primitives = cube["meshes"][0]["primitives"].as_array_mut().unwrap();
        let mut own_accessors = primitives[0].clone();
        own_accessors["indices"] = json!(2);
        own_accessors["attributes"]["POSITION"] = json!(3);
        primitives.extend([primitives[0].clone(), own_accessors]);

        let output = process_gltf(cube.to_string().as_bytes(), true).unwrap();
        let gltf = gltf::Gltf::from_slice(&output).unwrap();
        let geometry: Vec<(Vec<[f32; 3]>, Vec<u32>)> = gltf
            .meshes()
            .flat_map(|mesh| mesh.primitives())
            .map(|primitive| {
                let reader = primitive.reader(|_| gltf.blob.as_deref());
                (
                    reader.read_positions().unwrap().collect(),
                    reader.read_indices().unwrap().into_u32().collect(),
                )
            })
            .collect();
        assert_eq!(geometry.len(), 3);
        assert_eq!((geometry[0].0.len(), geometry[0].1.len()), (24, 36));
        assert!(geometry.iter().all(|decoded| *decoded == geometry[0]));
        // two accessors for the primitives that share them, two for the one with its own
        let decoded = gltf.views().filter(|view| view.length() > 0).count();
        assert_eq!(decoded, 4);
    }

    #[test]
    fn decoded_geometry_past_the_binary_limit_is_refused() {
        for indexed in [true, false] {
            let mut root: gltf_json::Root = serde_json::from_slice(&draco_cube()).unwrap();
            if !indexed {
                root.meshes[0].primitives[0].indices = None;
            }
            // the longest binary taken, with the compressed cube at its start
            let mut bin = vec![0; MAX_REBUILT_BIN];
            bin[..CUBE.len()].copy_from_slice(CUBE);

            let result = decompress(&mut root, &mut bin);
            assert!(matches!(result, Err(DracoError::TooLarge)));
            assert_eq!(bin.len(), MAX_REBUILT_BIN);
        }
    }

    #[test]
    fn a_compressed_view_whose_end_overflows_is_refused() {
        let root: gltf_json::Root = serde_json::from_slice(&cube_at(u64::MAX)).unwrap();
        assert_eq!(view_range(&root.buffer_views[0]), None);
        assert!(matches!(
            process_gltf(&cube_at(u64::MAX), true),
            Err(GltfProcessError::Draco(DracoError::Malformed(_)))
        ));
    }

    #[test]
    fn a_point_that_names_a_missing_value_is_refused() {
        let mut attribute = Attribute::from_without_removing_duplicates::<NdVector<3, f32>, 3>(
            AttributeId::new(0),
            vec![NdVector::from([0.0; 3]); 2],
            AttributeType::Position,
            AttributeDomain::Position,
            Vec::new(),
        );
        attribute.set_point_to_att_val_map(Some(VecPointIdx::from(vec![
            AttributeValueIdx::from(0),
            AttributeValueIdx::from(2),
        ])));
        let mut root: gltf_json::Root = serde_json::from_value(json!({
            "asset": {"version": "2.0"},
            "accessors": [{"componentType": 5126, "type": "VEC3", "count": 2}],
        }))
        .unwrap();

        let result = write_attribute(&mut root, &mut Vec::new(), &attribute, 0);
        assert!(matches!(result, Err(DracoError::Malformed(_))));
    }
}
