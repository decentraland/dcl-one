//! The off-chain base avatar wearables every profile owns: the pointer list
//! the old lambdas served, resolved to the active entities peer sync ingested.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use sqlx::PgPool;

use crate::content::queries::{active_entity_docs_by_pointers, retain_non_denylisted};

use super::lambdas_explorer::OwnedItem;

pub const BASE_AVATARS_COLLECTION_ID: &str = "urn:decentraland:off-chain:base-avatars";

pub const BASE_WEARABLES: &[&str] = &[
    "urn:decentraland:off-chain:base-avatars:BaseFemale",
    "urn:decentraland:off-chain:base-avatars:BaseMale",
    "urn:decentraland:off-chain:base-avatars:blue_star_earring",
    "urn:decentraland:off-chain:base-avatars:green_feather_earring",
    "urn:decentraland:off-chain:base-avatars:square_earring",
    "urn:decentraland:off-chain:base-avatars:pink_gem_earring",
    "urn:decentraland:off-chain:base-avatars:f_skull_earring",
    "urn:decentraland:off-chain:base-avatars:thunder_02_earring",
    "urn:decentraland:off-chain:base-avatars:punk_piercing",
    "urn:decentraland:off-chain:base-avatars:golden_earring",
    "urn:decentraland:off-chain:base-avatars:Thunder_earring",
    "urn:decentraland:off-chain:base-avatars:toruspiercing",
    "urn:decentraland:off-chain:base-avatars:triple_ring",
    "urn:decentraland:off-chain:base-avatars:pearls_earring",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_00",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_01",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_02",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_03",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_04",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_05",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_06",
    "urn:decentraland:off-chain:base-avatars:f_eyebrows_07",
    "urn:decentraland:off-chain:base-avatars:eyebrows_00",
    "urn:decentraland:off-chain:base-avatars:eyebrows_01",
    "urn:decentraland:off-chain:base-avatars:eyebrows_02",
    "urn:decentraland:off-chain:base-avatars:eyebrows_03",
    "urn:decentraland:off-chain:base-avatars:eyebrows_04",
    "urn:decentraland:off-chain:base-avatars:eyebrows_05",
    "urn:decentraland:off-chain:base-avatars:eyebrows_06",
    "urn:decentraland:off-chain:base-avatars:eyebrows_07",
    "urn:decentraland:off-chain:base-avatars:f_eyes_00",
    "urn:decentraland:off-chain:base-avatars:f_eyes_01",
    "urn:decentraland:off-chain:base-avatars:f_eyes_02",
    "urn:decentraland:off-chain:base-avatars:f_eyes_03",
    "urn:decentraland:off-chain:base-avatars:f_eyes_04",
    "urn:decentraland:off-chain:base-avatars:f_eyes_05",
    "urn:decentraland:off-chain:base-avatars:f_eyes_06",
    "urn:decentraland:off-chain:base-avatars:f_eyes_07",
    "urn:decentraland:off-chain:base-avatars:f_eyes_08",
    "urn:decentraland:off-chain:base-avatars:f_eyes_09",
    "urn:decentraland:off-chain:base-avatars:f_eyes_10",
    "urn:decentraland:off-chain:base-avatars:f_eyes_11",
    "urn:decentraland:off-chain:base-avatars:eyes_00",
    "urn:decentraland:off-chain:base-avatars:eyes_01",
    "urn:decentraland:off-chain:base-avatars:eyes_02",
    "urn:decentraland:off-chain:base-avatars:eyes_03",
    "urn:decentraland:off-chain:base-avatars:eyes_04",
    "urn:decentraland:off-chain:base-avatars:eyes_05",
    "urn:decentraland:off-chain:base-avatars:eyes_06",
    "urn:decentraland:off-chain:base-avatars:eyes_07",
    "urn:decentraland:off-chain:base-avatars:eyes_08",
    "urn:decentraland:off-chain:base-avatars:eyes_09",
    "urn:decentraland:off-chain:base-avatars:eyes_10",
    "urn:decentraland:off-chain:base-avatars:eyes_11",
    "urn:decentraland:off-chain:base-avatars:black_sun_glasses",
    "urn:decentraland:off-chain:base-avatars:cyclope",
    "urn:decentraland:off-chain:base-avatars:f_glasses_cat_style",
    "urn:decentraland:off-chain:base-avatars:f_glasses_city",
    "urn:decentraland:off-chain:base-avatars:f_glasses_fashion",
    "urn:decentraland:off-chain:base-avatars:f_glasses",
    "urn:decentraland:off-chain:base-avatars:heart_glasses",
    "urn:decentraland:off-chain:base-avatars:italian_director",
    "urn:decentraland:off-chain:base-avatars:aviatorstyle",
    "urn:decentraland:off-chain:base-avatars:matrix_sunglasses",
    "urn:decentraland:off-chain:base-avatars:piratepatch",
    "urn:decentraland:off-chain:base-avatars:retro_sunglasses",
    "urn:decentraland:off-chain:base-avatars:rounded_sun_glasses",
    "urn:decentraland:off-chain:base-avatars:thug_life",
    "urn:decentraland:off-chain:base-avatars:balbo_beard",
    "urn:decentraland:off-chain:base-avatars:lincoln_beard",
    "urn:decentraland:off-chain:base-avatars:beard",
    "urn:decentraland:off-chain:base-avatars:chin_beard",
    "urn:decentraland:off-chain:base-avatars:french_beard",
    "urn:decentraland:off-chain:base-avatars:full_beard",
    "urn:decentraland:off-chain:base-avatars:goatee_beard",
    "urn:decentraland:off-chain:base-avatars:granpa_beard",
    "urn:decentraland:off-chain:base-avatars:horseshoe_beard",
    "urn:decentraland:off-chain:base-avatars:handlebar",
    "urn:decentraland:off-chain:base-avatars:Mustache_Short_Beard",
    "urn:decentraland:off-chain:base-avatars:short_boxed_beard",
    "urn:decentraland:off-chain:base-avatars:old_mustache_beard",
    "urn:decentraland:off-chain:base-avatars:bear_slippers",
    "urn:decentraland:off-chain:base-avatars:citycomfortableshoes",
    "urn:decentraland:off-chain:base-avatars:classic_shoes",
    "urn:decentraland:off-chain:base-avatars:crocs",
    "urn:decentraland:off-chain:base-avatars:crocsocks",
    "urn:decentraland:off-chain:base-avatars:Espadrilles",
    "urn:decentraland:off-chain:base-avatars:bun_shoes",
    "urn:decentraland:off-chain:base-avatars:comfy_green_sandals",
    "urn:decentraland:off-chain:base-avatars:pink_sleepers",
    "urn:decentraland:off-chain:base-avatars:ruby_blue_loafer",
    "urn:decentraland:off-chain:base-avatars:ruby_red_loafer",
    "urn:decentraland:off-chain:base-avatars:SchoolShoes",
    "urn:decentraland:off-chain:base-avatars:sport_black_shoes",
    "urn:decentraland:off-chain:base-avatars:sport_colored_shoes",
    "urn:decentraland:off-chain:base-avatars:pink_blue_socks",
    "urn:decentraland:off-chain:base-avatars:red_sandals",
    "urn:decentraland:off-chain:base-avatars:comfy_sport_sandals",
    "urn:decentraland:off-chain:base-avatars:m_greenflipflops",
    "urn:decentraland:off-chain:base-avatars:m_mountainshoes.glb",
    "urn:decentraland:off-chain:base-avatars:m_feet_soccershoes",
    "urn:decentraland:off-chain:base-avatars:moccasin",
    "urn:decentraland:off-chain:base-avatars:f_m_sandals",
    "urn:decentraland:off-chain:base-avatars:sneakers",
    "urn:decentraland:off-chain:base-avatars:sport_blue_shoes",
    "urn:decentraland:off-chain:base-avatars:hair_anime_01",
    "urn:decentraland:off-chain:base-avatars:hair_undere",
    "urn:decentraland:off-chain:base-avatars:hair_bun",
    "urn:decentraland:off-chain:base-avatars:hair_coolshortstyle",
    "urn:decentraland:off-chain:base-avatars:cornrows",
    "urn:decentraland:off-chain:base-avatars:double_bun",
    "urn:decentraland:off-chain:base-avatars:modern_hair",
    "urn:decentraland:off-chain:base-avatars:hair_f_oldie",
    "urn:decentraland:off-chain:base-avatars:hair_f_oldie_02",
    "urn:decentraland:off-chain:base-avatars:pompous",
    "urn:decentraland:off-chain:base-avatars:pony_tail",
    "urn:decentraland:off-chain:base-avatars:hair_punk",
    "urn:decentraland:off-chain:base-avatars:shoulder_bob_hair",
    "urn:decentraland:off-chain:base-avatars:curly_hair",
    "urn:decentraland:off-chain:base-avatars:shoulder_hair",
    "urn:decentraland:off-chain:base-avatars:standard_hair",
    "urn:decentraland:off-chain:base-avatars:hair_stylish_hair",
    "urn:decentraland:off-chain:base-avatars:two_tails",
    "urn:decentraland:off-chain:base-avatars:moptop",
    "urn:decentraland:off-chain:base-avatars:curtained_hair",
    "urn:decentraland:off-chain:base-avatars:cool_hair",
    "urn:decentraland:off-chain:base-avatars:keanu_hair",
    "urn:decentraland:off-chain:base-avatars:slicked_hair",
    "urn:decentraland:off-chain:base-avatars:hair_oldie",
    "urn:decentraland:off-chain:base-avatars:punk",
    "urn:decentraland:off-chain:base-avatars:rasta",
    "urn:decentraland:off-chain:base-avatars:semi_afro",
    "urn:decentraland:off-chain:base-avatars:semi_bold",
    "urn:decentraland:off-chain:base-avatars:short_hair",
    "urn:decentraland:off-chain:base-avatars:casual_hair_01",
    "urn:decentraland:off-chain:base-avatars:casual_hair_02",
    "urn:decentraland:off-chain:base-avatars:casual_hair_03",
    "urn:decentraland:off-chain:base-avatars:tall_front_01",
    "urn:decentraland:off-chain:base-avatars:f_african_leggins",
    "urn:decentraland:off-chain:base-avatars:f_capris",
    "urn:decentraland:off-chain:base-avatars:f_brown_skirt",
    "urn:decentraland:off-chain:base-avatars:f_brown_trousers",
    "urn:decentraland:off-chain:base-avatars:f_country_pants",
    "urn:decentraland:off-chain:base-avatars:f_diamond_leggings",
    "urn:decentraland:off-chain:base-avatars:distressed_black_Jeans",
    "urn:decentraland:off-chain:base-avatars:elegant_blue_trousers",
    "urn:decentraland:off-chain:base-avatars:f_jeans",
    "urn:decentraland:off-chain:base-avatars:f_red_comfy_pants",
    "urn:decentraland:off-chain:base-avatars:f_red_modern_pants",
    "urn:decentraland:off-chain:base-avatars:f_roller_leggings",
    "urn:decentraland:off-chain:base-avatars:f_school_skirt",
    "urn:decentraland:off-chain:base-avatars:f_short_blue_jeans",
    "urn:decentraland:off-chain:base-avatars:f_short_colored_leggins",
    "urn:decentraland:off-chain:base-avatars:f_sport_shorts",
    "urn:decentraland:off-chain:base-avatars:f_stripe_long_skirt",
    "urn:decentraland:off-chain:base-avatars:f_stripe_white_pants",
    "urn:decentraland:off-chain:base-avatars:f_yoga_trousers",
    "urn:decentraland:off-chain:base-avatars:basketball_shorts",
    "urn:decentraland:off-chain:base-avatars:brown_pants_02",
    "urn:decentraland:off-chain:base-avatars:cargo_shorts",
    "urn:decentraland:off-chain:base-avatars:comfortablepants",
    "urn:decentraland:off-chain:base-avatars:grey_joggers",
    "urn:decentraland:off-chain:base-avatars:hip_hop_joggers",
    "urn:decentraland:off-chain:base-avatars:kilt",
    "urn:decentraland:off-chain:base-avatars:brown_pants",
    "urn:decentraland:off-chain:base-avatars:oxford_pants",
    "urn:decentraland:off-chain:base-avatars:safari_pants",
    "urn:decentraland:off-chain:base-avatars:jean_shorts",
    "urn:decentraland:off-chain:base-avatars:soccer_pants",
    "urn:decentraland:off-chain:base-avatars:pijama_pants",
    "urn:decentraland:off-chain:base-avatars:striped_swim_suit",
    "urn:decentraland:off-chain:base-avatars:swim_short",
    "urn:decentraland:off-chain:base-avatars:trash_jean",
    "urn:decentraland:off-chain:base-avatars:f_mouth_00",
    "urn:decentraland:off-chain:base-avatars:f_mouth_01",
    "urn:decentraland:off-chain:base-avatars:f_mouth_02",
    "urn:decentraland:off-chain:base-avatars:f_mouth_03",
    "urn:decentraland:off-chain:base-avatars:f_mouth_04",
    "urn:decentraland:off-chain:base-avatars:f_mouth_05",
    "urn:decentraland:off-chain:base-avatars:f_mouth_06",
    "urn:decentraland:off-chain:base-avatars:f_mouth_07",
    "urn:decentraland:off-chain:base-avatars:f_mouth_08",
    "urn:decentraland:off-chain:base-avatars:mouth_00",
    "urn:decentraland:off-chain:base-avatars:mouth_01",
    "urn:decentraland:off-chain:base-avatars:mouth_02",
    "urn:decentraland:off-chain:base-avatars:mouth_03",
    "urn:decentraland:off-chain:base-avatars:mouth_04",
    "urn:decentraland:off-chain:base-avatars:mouth_05",
    "urn:decentraland:off-chain:base-avatars:mouth_06",
    "urn:decentraland:off-chain:base-avatars:mouth_07",
    "urn:decentraland:off-chain:base-avatars:blue_bandana",
    "urn:decentraland:off-chain:base-avatars:diamond_colored_tiara",
    "urn:decentraland:off-chain:base-avatars:green_stone_tiara",
    "urn:decentraland:off-chain:base-avatars:laurel_wreath",
    "urn:decentraland:off-chain:base-avatars:red_bandana",
    "urn:decentraland:off-chain:base-avatars:bee_t_shirt",
    "urn:decentraland:off-chain:base-avatars:black_top",
    "urn:decentraland:off-chain:base-avatars:simple_blue_tshirt",
    "urn:decentraland:off-chain:base-avatars:f_blue_elegant_shirt",
    "urn:decentraland:off-chain:base-avatars:f_blue_jacket",
    "urn:decentraland:off-chain:base-avatars:brown_sleveless_dress",
    "urn:decentraland:off-chain:base-avatars:croupier_shirt",
    "urn:decentraland:off-chain:base-avatars:colored_sweater",
    "urn:decentraland:off-chain:base-avatars:elegant_striped_shirt",
    "urn:decentraland:off-chain:base-avatars:simple_green_tshirt",
    "urn:decentraland:off-chain:base-avatars:light_green_shirt",
    "urn:decentraland:off-chain:base-avatars:f_pink_simple_tshirt",
    "urn:decentraland:off-chain:base-avatars:f_pride_t_shirt",
    "urn:decentraland:off-chain:base-avatars:f_red_simple_tshirt",
    "urn:decentraland:off-chain:base-avatars:f_red_elegant_jacket",
    "urn:decentraland:off-chain:base-avatars:Red_topcoat",
    "urn:decentraland:off-chain:base-avatars:roller_outfit",
    "urn:decentraland:off-chain:base-avatars:school_shirt",
    "urn:decentraland:off-chain:base-avatars:baggy_pullover",
    "urn:decentraland:off-chain:base-avatars:f_sport_purple_tshirt",
    "urn:decentraland:off-chain:base-avatars:striped_top",
    "urn:decentraland:off-chain:base-avatars:f_sweater",
    "urn:decentraland:off-chain:base-avatars:f_body_swimsuit",
    "urn:decentraland:off-chain:base-avatars:f_white_shirt",
    "urn:decentraland:off-chain:base-avatars:white_top",
    "urn:decentraland:off-chain:base-avatars:f_simple_yellow_tshirt",
    "urn:decentraland:off-chain:base-avatars:lovely_yellow_shirt",
    "urn:decentraland:off-chain:base-avatars:black_jacket",
    "urn:decentraland:off-chain:base-avatars:blue_tshirt",
    "urn:decentraland:off-chain:base-avatars:elegant_sweater",
    "urn:decentraland:off-chain:base-avatars:green_square_shirt",
    "urn:decentraland:off-chain:base-avatars:green_tshirt",
    "urn:decentraland:off-chain:base-avatars:green_hoodie",
    "urn:decentraland:off-chain:base-avatars:pride_tshirt",
    "urn:decentraland:off-chain:base-avatars:puffer_jacket_hoodie",
    "urn:decentraland:off-chain:base-avatars:puffer_jacket",
    "urn:decentraland:off-chain:base-avatars:red_square_shirt",
    "urn:decentraland:off-chain:base-avatars:red_tshirt",
    "urn:decentraland:off-chain:base-avatars:safari_shirt",
    "urn:decentraland:off-chain:base-avatars:sleeveless_punk_shirt",
    "urn:decentraland:off-chain:base-avatars:soccer_shirt",
    "urn:decentraland:off-chain:base-avatars:sport_jacket",
    "urn:decentraland:off-chain:base-avatars:striped_pijama",
    "urn:decentraland:off-chain:base-avatars:striped_shirt_01",
    "urn:decentraland:off-chain:base-avatars:m_sweater",
    "urn:decentraland:off-chain:base-avatars:m_sweater_02",
    "urn:decentraland:off-chain:base-avatars:turtle_neck_sweater",
    "urn:decentraland:off-chain:base-avatars:yellow_tshirt",
    "urn:decentraland:off-chain:base-avatars:eyebrows_8",
    "urn:decentraland:off-chain:base-avatars:eyebrows_09",
    "urn:decentraland:off-chain:base-avatars:eyebrows_10",
    "urn:decentraland:off-chain:base-avatars:eyebrows_11",
    "urn:decentraland:off-chain:base-avatars:eyebrows_12",
    "urn:decentraland:off-chain:base-avatars:eyebrows_13",
    "urn:decentraland:off-chain:base-avatars:eyebrows_14",
    "urn:decentraland:off-chain:base-avatars:eyebrows_15",
    "urn:decentraland:off-chain:base-avatars:eyebrows_16",
    "urn:decentraland:off-chain:base-avatars:eyebrows_17",
    "urn:decentraland:off-chain:base-avatars:eyes_12",
    "urn:decentraland:off-chain:base-avatars:eyes_13",
    "urn:decentraland:off-chain:base-avatars:eyes_14",
    "urn:decentraland:off-chain:base-avatars:eyes_15",
    "urn:decentraland:off-chain:base-avatars:eyes_16",
    "urn:decentraland:off-chain:base-avatars:eyes_17",
    "urn:decentraland:off-chain:base-avatars:eyes_18",
    "urn:decentraland:off-chain:base-avatars:eyes_19",
    "urn:decentraland:off-chain:base-avatars:eyes_20",
    "urn:decentraland:off-chain:base-avatars:eyes_21",
    "urn:decentraland:off-chain:base-avatars:eyes_22",
    "urn:decentraland:off-chain:base-avatars:corduroygreenpants",
    "urn:decentraland:off-chain:base-avatars:corduroypurplepants",
    "urn:decentraland:off-chain:base-avatars:corduroysandypants",
    "urn:decentraland:off-chain:base-avatars:mouth_09",
    "urn:decentraland:off-chain:base-avatars:mouth_10",
    "urn:decentraland:off-chain:base-avatars:mouth_11",
    "urn:decentraland:off-chain:base-avatars:skatercoloredlongsleeve",
    "urn:decentraland:off-chain:base-avatars:skaterquadlongsleeve",
    "urn:decentraland:off-chain:base-avatars:skatertriangleslongsleeve",
    "urn:decentraland:off-chain:base-avatars:denimdungareesblue",
    "urn:decentraland:off-chain:base-avatars:denimdungareesred",
    "urn:decentraland:off-chain:base-avatars:poloblacktshirt",
    "urn:decentraland:off-chain:base-avatars:polobluetshirt",
    "urn:decentraland:off-chain:base-avatars:polocoloredtshirt",
    "urn:decentraland:off-chain:base-avatars:black_glove",
    "urn:decentraland:off-chain:base-avatars:cord_bracelet",
    "urn:decentraland:off-chain:base-avatars:dcl_watch",
    "urn:decentraland:off-chain:base-avatars:emerald_ring",
];

#[derive(Clone, Debug)]
pub struct BaseWearable {
    pub english_name: Option<String>,
    /// The wearable as every backpack lists it, one copy for all of them.
    pub item: Arc<OwnedItem>,
}

fn name_from_metadata(metadata: &Value, urn: &str) -> String {
    match metadata.get("name").and_then(|n| n.as_str()) {
        Some(n) if !n.is_empty() => n.to_string(),
        _ => urn.split(':').nth(4).unwrap_or("").to_string(),
    }
}

fn english_name_from_metadata(metadata: &Value) -> Option<String> {
    metadata
        .get("i18n")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter().find_map(|entry| {
                let code = entry.get("code").and_then(|c| c.as_str())?;
                if code == "en" {
                    entry
                        .get("text")
                        .and_then(|t| t.as_str())
                        .map(|s| s.to_string())
                } else {
                    None
                }
            })
        })
}

/// The base wearables in the list's order, each with its active entity; a
/// pointer this node has not synced, or whose entity is denylisted, is left out.
pub async fn fetch_base_wearables(
    pool: &PgPool,
    denylist: &crate::content::Denylist,
) -> Result<Vec<BaseWearable>, sqlx::Error> {
    let pointers: Vec<String> = BASE_WEARABLES.iter().map(|u| u.to_string()).collect();
    let mut docs = active_entity_docs_by_pointers(pool, &pointers).await?;
    retain_non_denylisted(&mut docs, denylist);
    let mut by_pointer: HashMap<String, Value> = HashMap::new();
    for entity in docs.iter().filter_map(|d| d.to_value()) {
        if let Some(ptrs) = entity.get("pointers").and_then(|p| p.as_array()) {
            for ptr in ptrs.iter().filter_map(Value::as_str) {
                by_pointer
                    .entry(ptr.to_lowercase())
                    .or_insert_with(|| entity.clone());
            }
        }
    }
    Ok(base_wearables_from(&by_pointer))
}

fn base_wearables_from(by_pointer: &HashMap<String, Value>) -> Vec<BaseWearable> {
    let mut out = Vec::with_capacity(BASE_WEARABLES.len());
    for urn in BASE_WEARABLES {
        let Some(entity) = by_pointer.get(&urn.to_lowercase()).cloned() else {
            continue;
        };
        let metadata = entity.get("metadata").cloned().unwrap_or(Value::Null);
        let real_urn = metadata
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| urn.to_string());
        let name = name_from_metadata(&metadata, &real_urn);
        let category = metadata
            .get("data")
            .and_then(|d| d.get("category"))
            .and_then(|c| c.as_str())
            .unwrap_or("")
            .to_string();
        let english_name = english_name_from_metadata(&metadata);
        out.push(BaseWearable {
            english_name,
            item: Arc::new(OwnedItem::base(real_urn, name, category, entity)),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_list_is_the_old_one_and_resolves_in_its_order() {
        assert_eq!(BASE_WEARABLES.len(), 282);
        assert!(
            BASE_WEARABLES
                .iter()
                .all(|u| u.starts_with("urn:decentraland:off-chain:base-avatars:"))
        );
        let mut by_pointer = HashMap::new();
        by_pointer.insert(
            "urn:decentraland:off-chain:base-avatars:eyes_00".to_string(),
            json!({ "metadata": { "id": "urn:decentraland:off-chain:base-avatars:eyes_00", "name": "", "data": { "category": "eyes" },
                                   "i18n": [{ "code": "es", "text": "Ojos" }, { "code": "en", "text": "Eyes" }] } }),
        );
        by_pointer.insert(
            "urn:decentraland:off-chain:base-avatars:basefemale".to_string(),
            json!({ "metadata": { "name": "Female", "data": { "category": "body_shape" } } }),
        );
        let got = base_wearables_from(&by_pointer);
        assert_eq!(got.len(), 2);
        assert_eq!(
            got[0].item.urn, "urn:decentraland:off-chain:base-avatars:BaseFemale",
            "the list's spelling when the metadata has no id"
        );
        assert_eq!(got[0].item.name, "Female");
        assert_eq!(
            got[1].item.name, "eyes_00",
            "an empty name falls back to the urn's last part"
        );
        assert_eq!(got[1].english_name.as_deref(), Some("Eyes"));
        assert_eq!(got[1].item.category, "eyes");
    }
}
