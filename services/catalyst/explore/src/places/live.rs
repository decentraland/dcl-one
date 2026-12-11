//! The live half of the destinations feed: the headcounts that order
//! `most_active` and fill `user_count`, and the wallets `with_connected_users`
//! lists. Every one of them is read from the population: the members Pulse
//! publishes (a lower-cased wallet with a live native session, the realm it
//! stated and the parcel it stands on), held in process by the comms module
//! and attached once it is up through [`Population`]. There is no second
//! source and no cache here: a request reads the state as it is.
//!
//! What a row counts:
//! - A Genesis place: the wallets standing on its `positions`, each parcel
//!   once. A wallet is on one parcel, so two parcels of one place add up.
//! - A World (its catalogue row): the wallets in that World's realm.
//! - A World scene place: the wallets on its parcels inside its World's realm.
//!
//! `connected_addresses` lists those wallets. When the population is
//! unavailable (nothing received, or nothing for 30 s) nothing is known:
//! `user_count` reads 0 and `connected_addresses` is `null`, never an empty
//! room. A known empty place answers `[]`. The `user_count` a mirrored row
//! carries (another network's figure) is never shown.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, OnceLock};

use sqlx::PgPool;

use super::rows::{PlaceListFilters, PlaceRow};

/// A parcel of a place.
pub type Parcel = (i32, i32);

/// Where the members stand, as the comms module's population view knows it.
/// The comms module sits above this one in the module layers, so this is the
/// narrow shape Explore needs and `serve` implements.
pub trait Population: Send + Sync {
    /// The current state: whether it is known at all, and who stands where.
    fn headcount(&self) -> Headcount;
}

/// Who stands where, per place: the Genesis realm and each World.
#[derive(Debug, Default)]
pub struct Crowd {
    genesis: HashMap<Parcel, Vec<String>>,
    worlds: HashMap<String, WorldCrowd>,
}

#[derive(Debug, Default)]
struct WorldCrowd {
    /// Everyone in the World's realm, on a parcel or not.
    wallets: Vec<String>,
    parcels: HashMap<Parcel, Vec<String>>,
}

impl Crowd {
    /// Puts one member in a place. `world` is the lower-cased World name (with
    /// its suffix), `None` for Genesis; a member without a parcel is in the
    /// World's realm and on no parcel. Genesis members without a parcel are in
    /// no place.
    pub fn place(&mut self, world: Option<&str>, parcel: Option<Parcel>, wallet: &str) {
        match world {
            Some(name) => {
                let crowd = self.worlds.entry(name.to_string()).or_default();
                crowd.wallets.push(wallet.to_string());
                if let Some(parcel) = parcel {
                    crowd
                        .parcels
                        .entry(parcel)
                        .or_default()
                        .push(wallet.to_string());
                }
            }
            None => {
                if let Some(parcel) = parcel {
                    self.genesis
                        .entry(parcel)
                        .or_default()
                        .push(wallet.to_string());
                }
            }
        }
    }
}

/// One consistent reading of the population.
#[derive(Clone, Debug)]
pub struct Headcount {
    known: bool,
    crowd: Arc<Crowd>,
}

/// Where a row's headcount is taken.
enum Site {
    Genesis(Vec<Parcel>),
    World(String),
    WorldParcels(String, Vec<Parcel>),
}

fn parcels_of(positions: &[String]) -> Vec<Parcel> {
    positions
        .iter()
        .filter_map(|p| crate::auth::pointer::parse_pointer(p))
        .filter_map(|(x, y)| Some((i32::try_from(x).ok()?, i32::try_from(y).ok()?)))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn site_of(row: &PlaceRow) -> Site {
    if !row.world {
        return Site::Genesis(parcels_of(&row.positions));
    }
    let name = row
        .world_name
        .as_deref()
        .unwrap_or(&row.id)
        .to_ascii_lowercase();
    if row.is_world_catalogue_row() || row.world_name.is_none() {
        Site::World(name)
    } else {
        Site::WorldParcels(name, parcels_of(&row.positions))
    }
}

impl Headcount {
    /// A population that holds nothing known: before comms is attached, and
    /// while the view is unavailable.
    pub fn unknown() -> Self {
        Self {
            known: false,
            crowd: Arc::default(),
        }
    }

    /// A population whose state is known (fresh or stale).
    pub fn known(crowd: Arc<Crowd>) -> Self {
        Self { known: true, crowd }
    }

    pub fn is_known(&self) -> bool {
        self.known
    }

    fn count_at(&self, site: &Site) -> usize {
        if !self.known {
            return 0;
        }
        match site {
            Site::Genesis(parcels) => parcels
                .iter()
                .map(|p| self.crowd.genesis.get(p).map_or(0, Vec::len))
                .sum(),
            Site::World(name) => self
                .crowd
                .worlds
                .get(name)
                .map_or(0, |world| world.wallets.len()),
            Site::WorldParcels(name, parcels) => self.crowd.worlds.get(name).map_or(0, |world| {
                parcels
                    .iter()
                    .map(|p| world.parcels.get(p).map_or(0, Vec::len))
                    .sum()
            }),
        }
    }

    fn wallets_at(&self, site: &Site) -> Option<Vec<String>> {
        if !self.known {
            return None;
        }
        let mut wallets: Vec<String> = match site {
            Site::Genesis(parcels) => parcels
                .iter()
                .filter_map(|p| self.crowd.genesis.get(p))
                .flatten()
                .cloned()
                .collect(),
            Site::World(name) => self
                .crowd
                .worlds
                .get(name)
                .map_or_else(Vec::new, |world| world.wallets.clone()),
            Site::WorldParcels(name, parcels) => {
                self.crowd.worlds.get(name).map_or_else(Vec::new, |world| {
                    parcels
                        .iter()
                        .filter_map(|p| world.parcels.get(p))
                        .flatten()
                        .cloned()
                        .collect()
                })
            }
        };
        wallets.sort_unstable();
        wallets.dedup();
        Some(wallets)
    }

    /// The players a row shows: 0 when nothing is known.
    pub fn count_of(&self, row: &PlaceRow) -> i32 {
        crate::casts::len_i32(self.count_at(&site_of(row)))
    }

    /// The wallets a row lists: `None` when nothing is known, `[]` for a known
    /// empty place.
    pub fn wallets_of(&self, row: &PlaceRow) -> Option<Vec<String>> {
        self.wallets_at(&site_of(row))
    }

    /// The wallets standing on `parcels` of Genesis (`world` `None`) or of a
    /// World (its lower-cased name), or in the whole World when `parcels` is
    /// `None`; `None` when nothing is known.
    pub fn wallets_in(
        &self,
        world: Option<&str>,
        parcels: Option<&[Parcel]>,
    ) -> Option<Vec<String>> {
        let site = match (world, parcels) {
            (None, parcels) => Site::Genesis(parcels.unwrap_or_default().to_vec()),
            (Some(name), None) => Site::World(name.to_string()),
            (Some(name), Some(parcels)) => Site::WorldParcels(name.to_string(), parcels.to_vec()),
        };
        self.wallets_at(&site)
    }
}

pub struct Live {
    pool: PgPool,
    population: OnceLock<Arc<dyn Population>>,
}

impl Live {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            population: OnceLock::new(),
        }
    }

    /// Attaches the population (once; a second call is ignored).
    pub fn set_population(&self, population: Arc<dyn Population>) {
        let _ = self.population.set(population);
    }

    /// The population as it is now; nothing known while none is attached.
    pub fn headcount(&self) -> Headcount {
        self.population
            .get()
            .map_or_else(Headcount::unknown, |population| population.headcount())
    }

    /// The headcount of every place that has players, by the id rows answer
    /// to: what `most_active` orders on. Candidates are the rows that hold an
    /// occupied parcel or an occupied World (read through the positions
    /// index); each is counted by the rule that fills its `user_count`, so the
    /// order and the figure agree. An unknown population, or a failed read,
    /// lists nothing and the stored order stands.
    pub async fn counts_by_id(&self, headcount: &Headcount) -> Vec<(String, i32)> {
        if !headcount.known
            || (headcount.crowd.genesis.is_empty() && headcount.crowd.worlds.is_empty())
        {
            return Vec::new();
        }
        match self.read_counts_by_id(headcount).await {
            Ok(counts) => counts,
            Err(e) => {
                tracing::debug!(error = %e, "headcount candidates read failed");
                Vec::new()
            }
        }
    }

    async fn read_counts_by_id(
        &self,
        headcount: &Headcount,
    ) -> Result<Vec<(String, i32)>, sqlx::Error> {
        let crowd = &headcount.crowd;
        let genesis: Vec<serde_json::Value> = crowd
            .genesis
            .keys()
            .map(|(x, y)| serde_json::json!([format!("{x},{y}")]))
            .collect();
        let worlds: Vec<String> = crowd.worlds.keys().cloned().collect();
        let world_parcels: Vec<String> = crowd
            .worlds
            .values()
            .flat_map(|world| world.parcels.keys())
            .map(|(x, y)| format!("{x},{y}"))
            .collect();
        let mut counts: HashMap<String, i32> = HashMap::new();
        let catalogue: Vec<(String, bool, Option<String>, Option<serde_json::Value>)> =
            sqlx::query_as(
                "SELECT id, world, world_name, raw->'positions' FROM explore.place_indexed \
                 WHERE world IS FALSE AND raw->'positions' @> ANY($1::jsonb[]) \
                 UNION ALL \
                 SELECT id, world, world_name, raw->'positions' FROM explore.place_indexed \
                 WHERE world IS TRUE AND lower(world_name) = ANY($2)",
            )
            .bind(&genesis)
            .bind(&worlds)
            .fetch_all(&self.pool)
            .await?;
        for (id, world, world_name, positions) in catalogue {
            let positions: Vec<String> = positions
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            let row = PlaceRow {
                id: id.clone(),
                world,
                world_name,
                positions,
                ..PlaceRow::default()
            };
            counts.insert(id, headcount.count_of(&row));
        }
        let scenes: Vec<(String, String, Vec<String>)> = sqlx::query_as(
            "SELECT identity::text, world_name, parcels FROM explore.world_scene_place \
             WHERE active AND lower(world_name) = ANY($1) AND parcels && $2::text[]",
        )
        .bind(&worlds)
        .bind(&world_parcels)
        .fetch_all(&self.pool)
        .await?;
        for (id, world_name, positions) in scenes {
            let row = PlaceRow {
                id: id.clone(),
                world: true,
                scene_place: true,
                world_name: Some(world_name),
                positions,
                ..PlaceRow::default()
            };
            counts.insert(id, headcount.count_of(&row));
        }
        counts.retain(|_, n| *n > 0);
        let mut counts: Vec<(String, i32)> = counts.into_iter().collect();
        counts.sort_unstable();
        Ok(counts)
    }

    /// The parcels of the places events name, by place id. A place that cannot
    /// be read is left out; the caller falls back to the event's own parcel.
    pub async fn parcels_of_places(&self, ids: &[String]) -> HashMap<String, Vec<Parcel>> {
        if ids.is_empty() {
            return HashMap::new();
        }
        let rows: Result<Vec<(String, Option<serde_json::Value>)>, _> = sqlx::query_as(
            "SELECT id, raw->'positions' FROM explore.place_indexed \
             WHERE id = ANY($1) AND world IS FALSE",
        )
        .bind(ids)
        .fetch_all(&self.pool)
        .await;
        match rows {
            Ok(rows) => rows
                .into_iter()
                .filter_map(|(id, positions)| {
                    let positions: Vec<String> =
                        positions.and_then(|v| serde_json::from_value(v).ok())?;
                    Some((id, parcels_of(&positions)))
                })
                .collect(),
            Err(e) => {
                tracing::debug!(error = %e, "event place parcels read failed");
                HashMap::new()
            }
        }
    }
}

/// `most_active` orders by the live headcounts: the id-keyed counts go onto
/// the filters for the SQL to sort on. Returns the headcount the rows are
/// filled from, so the order and the figures come from one reading. Other
/// orders read no counts.
pub async fn inject_live_user_counts(live: &Live, filters: &mut PlaceListFilters) -> Headcount {
    let headcount = live.headcount();
    if matches!(filters.order_by, super::rows::PlaceOrderBy::MostActive) {
        filters.place_user_counts = live.counts_by_id(&headcount).await;
    }
    headcount
}

/// Every row's `user_count` from the headcount: 0 when nothing is known. The
/// figure a mirrored row carries is replaced, never read.
pub fn fill_user_counts(rows: &mut [PlaceRow], headcount: &Headcount) {
    for row in rows.iter_mut() {
        row.user_count = Some(headcount.count_of(row));
    }
}

/// `connected_addresses` for each row: the wallets there, `null` when nothing
/// is known, `[]` when the place is known to be empty.
pub fn fill_connected(rows: &mut [PlaceRow], headcount: &Headcount) {
    for row in rows.iter_mut() {
        row.connected_addresses = Some(headcount.wallets_of(row));
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A fake population: a fixed reading.
    pub(crate) struct Fixed(pub Headcount);

    impl Population for Fixed {
        fn headcount(&self) -> Headcount {
            self.0.clone()
        }
    }

    pub(crate) fn known(build: impl FnOnce(&mut Crowd)) -> Headcount {
        let mut crowd = Crowd::default();
        build(&mut crowd);
        Headcount::known(Arc::new(crowd))
    }

    fn row(world: bool, id: &str, positions: &[&str], name: Option<&str>) -> PlaceRow {
        PlaceRow {
            id: id.into(),
            world,
            base_position: positions.first().copied().unwrap_or("0,0").into(),
            positions: positions.iter().map(|p| (*p).into()).collect(),
            world_name: name.map(str::to_string),
            ..PlaceRow::default()
        }
    }

    fn counts(rows: &[PlaceRow]) -> Vec<Option<i32>> {
        rows.iter().map(|r| r.user_count).collect()
    }

    fn lazy_pool() -> PgPool {
        PgPool::connect_lazy("postgres://localhost/unused").unwrap()
    }

    #[test]
    fn a_place_counts_each_wallet_on_each_of_its_parcels_once() {
        let headcount = known(|c| {
            c.place(None, Some((1, 2)), "0xa");
            c.place(None, Some((1, 3)), "0xb");
            c.place(None, Some((9, 9)), "0xc");
        });
        let mut rows = vec![
            row(false, "two-parcels", &["1,2", "1,3"], None),
            row(false, "repeated", &["1,2", "1,2"], None),
            row(false, "elsewhere", &["5,5"], None),
        ];
        fill_user_counts(&mut rows, &headcount);
        assert_eq!(counts(&rows), [Some(2), Some(1), Some(0)]);
        fill_connected(&mut rows, &headcount);
        assert_eq!(
            rows[0].connected_addresses,
            Some(Some(vec!["0xa".to_string(), "0xb".to_string()]))
        );
        assert_eq!(rows[2].connected_addresses, Some(Some(vec![])));
    }

    #[test]
    fn a_world_counts_its_realm_and_a_world_scene_its_parcels_inside_it() {
        let headcount = known(|c| {
            c.place(Some("w.dcl.eth"), Some((0, 0)), "0xa");
            c.place(Some("w.dcl.eth"), Some((4, 4)), "0xb");
            c.place(Some("w.dcl.eth"), None, "0xc");
            c.place(Some("other.dcl.eth"), Some((0, 0)), "0xd");
            // Genesis parcel (0,0) holds nobody of a World.
            c.place(None, Some((0, 0)), "0xe");
        });
        let mut scene = row(true, "uuid-scene", &["0,0"], Some("W.dcl.eth"));
        scene.scene_place = true;
        let mut rows = vec![
            row(true, "w.dcl.eth", &[], Some("W.dcl.eth")),
            scene,
            row(false, "genesis", &["0,0"], None),
        ];
        fill_user_counts(&mut rows, &headcount);
        assert_eq!(counts(&rows), [Some(3), Some(1), Some(1)]);
        fill_connected(&mut rows, &headcount);
        assert_eq!(
            rows[0].connected_addresses,
            Some(Some(vec!["0xa".into(), "0xb".into(), "0xc".into()]))
        );
        assert_eq!(
            rows[1].connected_addresses,
            Some(Some(vec!["0xa".to_string()]))
        );
        assert_eq!(
            rows[2].connected_addresses,
            Some(Some(vec!["0xe".to_string()]))
        );
    }

    #[tokio::test]
    async fn an_unavailable_population_reads_zero_and_unknown_never_an_empty_room() {
        let mut rows = vec![
            row(false, "p", &["1,2"], None),
            row(true, "w.dcl.eth", &[], Some("w.dcl.eth")),
        ];
        for headcount in [Headcount::unknown(), Live::new(lazy_pool()).headcount()] {
            fill_user_counts(&mut rows, &headcount);
            fill_connected(&mut rows, &headcount);
            assert_eq!(counts(&rows), [Some(0), Some(0)]);
            assert!(rows.iter().all(|r| r.connected_addresses == Some(None)));
        }
        let empty = known(|_| {});
        fill_connected(&mut rows, &empty);
        assert!(
            rows.iter()
                .all(|r| r.connected_addresses == Some(Some(vec![]))),
            "known and empty is an array"
        );
    }

    #[test]
    fn a_mirrored_figure_is_replaced_by_the_live_count() {
        let headcount = known(|c| c.place(None, Some((1, 2)), "0xa"));
        let mut rows = vec![
            PlaceRow {
                user_count: Some(40),
                ..row(false, "mirrored", &["9,9"], None)
            },
            PlaceRow {
                user_count: Some(40),
                ..row(true, "w.dcl.eth", &[], Some("w.dcl.eth"))
            },
            PlaceRow {
                user_count: Some(40),
                ..row(false, "live", &["1,2"], None)
            },
        ];
        fill_user_counts(&mut rows, &headcount);
        assert_eq!(counts(&rows), [Some(0), Some(0), Some(1)]);
        fill_user_counts(&mut rows, &Headcount::unknown());
        assert_eq!(counts(&rows), [Some(0), Some(0), Some(0)]);
    }

    #[tokio::test]
    async fn the_live_reads_the_attached_population_each_time() {
        let live = Live::new(lazy_pool());
        assert!(!live.headcount().is_known(), "none attached");
        live.set_population(Arc::new(Fixed(known(|c| {
            c.place(None, Some((1, 2)), "0xa")
        }))));
        let mut rows = vec![row(false, "p", &["1,2"], None)];
        fill_user_counts(&mut rows, &live.headcount());
        assert_eq!(counts(&rows), [Some(1)]);
        // A second attach is ignored.
        live.set_population(Arc::new(Fixed(Headcount::unknown())));
        assert!(live.headcount().is_known());
    }

    /// Nothing is sampled or cached: a visit that began and ended between any
    /// two collector passes is counted while it lasts and gone when it ends.
    #[tokio::test]
    async fn a_short_visit_is_counted_while_it_lasts_and_gone_when_it_ends() {
        struct Switch(parking_lot::Mutex<Headcount>);
        impl Population for Switch {
            fn headcount(&self) -> Headcount {
                self.0.lock().clone()
            }
        }
        let switch = Arc::new(Switch(parking_lot::Mutex::new(known(|_| {}))));
        let live = Live::new(lazy_pool());
        live.set_population(switch.clone());
        let shown = |live: &Live| {
            let mut rows = vec![row(false, "p", &["1,2"], None)];
            fill_user_counts(&mut rows, &live.headcount());
            fill_connected(&mut rows, &live.headcount());
            (rows[0].user_count, rows[0].connected_addresses.clone())
        };
        assert_eq!(shown(&live), (Some(0), Some(Some(vec![]))));
        *switch.0.lock() = known(|c| c.place(None, Some((1, 2)), "0xa"));
        assert_eq!(shown(&live), (Some(1), Some(Some(vec!["0xa".to_string()]))));
        *switch.0.lock() = known(|_| {});
        assert_eq!(shown(&live), (Some(0), Some(Some(vec![]))));
        *switch.0.lock() = Headcount::unknown();
        assert_eq!(shown(&live), (Some(0), Some(None)));
    }

    /// Candidates come through the positions index and are counted by the rule
    /// that fills `user_count`: the ids the SQL orders on carry the figure the
    /// rows show.
    #[tokio::test]
    async fn the_ordering_counts_match_the_figures_rows_show() {
        use crate::db::scratch::{OwnedDatabase, Schema};
        let Some(db) = OwnedDatabase::new("places_live_counts", Schema::Full, 1).await else {
            return;
        };
        sqlx::raw_sql(
            "INSERT INTO explore.place (id, base_position, raw) VALUES \
               ('multi', '1,2', '{\"positions\":[\"1,2\",\"1,3\"]}'), \
               ('single', '9,9', '{\"positions\":[\"9,9\"]}'), \
               ('empty', '7,7', '{\"positions\":[\"7,7\"]}'), \
               ('w.dcl.eth', '0,0', '{\"world\":true,\"world_name\":\"W.dcl.eth\",\"positions\":[]}');",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let headcount = known(|c| {
            c.place(None, Some((1, 2)), "0xa");
            c.place(None, Some((1, 3)), "0xb");
            c.place(None, Some((9, 9)), "0xc");
            c.place(Some("w.dcl.eth"), Some((0, 0)), "0xd");
            c.place(Some("w.dcl.eth"), None, "0xe");
        });
        let live = Live::new(db.pool.clone());
        assert_eq!(
            live.counts_by_id(&headcount).await,
            [
                ("multi".to_string(), 2),
                ("single".to_string(), 1),
                ("w.dcl.eth".to_string(), 2)
            ]
        );
        assert!(live.counts_by_id(&Headcount::unknown()).await.is_empty());
        db.drop().await;
    }
}
