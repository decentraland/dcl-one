//! Where the formatters read what ICU4X knows of each language.
//!
//! ICU4X's own way is tables compiled into the program, which hold pointers. Those are set as
//! the program starts, so their pages are memory of each scene host's own, whether or not its
//! scene formats anything. Here the same tables are one file in the executable (`build.rs`),
//! read in place as a formatter is made.

use icu::casemap::CaseMapper;
use icu::locale::fallback::LocaleFallbacker;
use icu::locale::{LocaleCanonicalizer, LocaleExpander};
use icu::time::zone::iana::IanaParserExtended;
use icu_provider::{buf::AsDeserializingBufferProvider, prelude::*};
use icu_provider_adapters::fallback::LocaleFallbackProvider;
use icu_provider_blob::BlobDataProvider;
use std::sync::LazyLock;

/// The data of every language, for the constructors of ICU4X that are told where it is.
pub(crate) struct Data;

static FILE: LazyLock<BlobDataProvider> = LazyLock::new(|| {
    let file = include_bytes!(concat!(env!("OUT_DIR"), "/icu.postcard"));
    BlobDataProvider::try_new_from_static_blob(file).expect("the locale data")
});

/// The same file, where a locale that has no data of its own has its parent's.
static WITH_PARENTS: LazyLock<LocaleFallbackProvider<BlobDataProvider>> = LazyLock::new(|| {
    let parents = LocaleFallbacker::try_new_unstable(&Data).expect("the parents of locales");
    LocaleFallbackProvider::new(FILE.clone(), parents)
});

/// Gives `Data` each kind of data listed in `markers.rs`. One that a formatter needs and the
/// list has not is an error of the compiler's, and so is one the build does not write.
macro_rules! markers {
    ($($table:ident => $marker:path,)*) => { $(
        impl DataProvider<$marker> for Data {
            fn load(&self, request: DataRequest) -> Result<DataResponse<$marker>, DataError> {
                // as the compiled tables have it, a response names a locale only where the data
                // is a parent's: `locale.rs` reads which locales there are from that
                let mut exact = request;
                exact.metadata.silent = true;
                let own = FILE.as_deserializing().load(exact);
                match own.allow_identifier_not_found()? {
                    Some(own) => Ok(own),
                    None => WITH_PARENTS.as_deserializing().load(request),
                }
            }
        }
    )* };
}
include!("markers.rs");

pub(crate) static CANONICALIZER: LazyLock<LocaleCanonicalizer> =
    LazyLock::new(|| LocaleCanonicalizer::try_new_extended_unstable(&Data).expect("aliases"));
pub(crate) static EXPANDER: LazyLock<LocaleExpander> =
    LazyLock::new(|| LocaleExpander::try_new_extended_unstable(&Data).expect("likely subtags"));
pub(crate) static ZONES: LazyLock<IanaParserExtended<icu::time::zone::IanaParser>> =
    LazyLock::new(|| IanaParserExtended::try_new_unstable(&Data).expect("time zones"));
pub(crate) static CASES: LazyLock<CaseMapper> =
    LazyLock::new(|| CaseMapper::try_new_unstable(&Data).expect("case mappings"));
