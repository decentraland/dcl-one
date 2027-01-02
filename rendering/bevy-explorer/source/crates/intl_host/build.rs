//! Writes the locale data this crate carries: the tables ICU4X compiles into a program, as the
//! one file `src/data.rs` reads.

// what the tables' macros name
extern crate alloc;
// the macros `markers.rs` names, which use others of theirs
#[macro_use]
extern crate icu_calendar_data;
#[macro_use]
extern crate icu_casemap_data;
#[macro_use]
extern crate icu_collator_data;
#[macro_use]
extern crate icu_datetime_data;
#[macro_use]
extern crate icu_decimal_data;
#[macro_use]
extern crate icu_experimental_data;
#[macro_use]
extern crate icu_list_data;
#[macro_use]
extern crate icu_locale_data;
#[macro_use]
extern crate icu_normalizer_data;
#[macro_use]
extern crate icu_plurals_data;
#[macro_use]
extern crate icu_time_data;

// the macros misspell `BTreeSet` where a kind has one table for every language
mod std {
    pub mod collections {
        pub use ::std::collections::{BTreeSet, BTreeSet as BtreeSet};
    }
}

use icu_provider::export::{DataExporter, ExportMarker, FlushMetadata};
use icu_provider::{dynutil::UpcastDataPayload, prelude::*};
use icu_provider_blob::export::BlobExporter;

/// ICU4X's tables of the kinds listed in `markers.rs`.
struct Tables;
icu_calendar_data::make_provider!(Tables);

fn write<M: DataMarker>(file: &BlobExporter) -> Result<(), DataError>
where
    Tables: IterableDataProvider<M>,
    ExportMarker: UpcastDataPayload<M>,
{
    let mut metadata = FlushMetadata::default();
    for id in Tables.iter_ids()? {
        let response: DataResponse<M> = Tables.load(DataRequest {
            id: id.as_borrowed(),
            ..Default::default()
        })?;
        metadata.checksum = response.metadata.checksum;
        let payload = ExportMarker::upcast(response.payload);
        file.put_payload(M::INFO, id.as_borrowed(), &payload)?;
    }
    file.flush(M::INFO, metadata)
}

macro_rules! markers {
    ($($table:ident => $marker:path,)*) => {
        $($table!(Tables, ITER);)*

        fn write_all(file: &BlobExporter) -> Result<(), DataError> {
            $(write::<$marker>(file)?;)*
            Ok(())
        }
    };
}
include!("src/markers.rs");

fn main() -> Result<(), Box<dyn ::std::error::Error>> {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/markers.rs");
    let out = ::std::path::Path::new(&::std::env::var("OUT_DIR")?).join("icu.postcard");
    let mut file = BlobExporter::new_with_sink(Box::new(::std::fs::File::create(out)?));
    write_all(&file)?;
    file.close()?;
    Ok(())
}
