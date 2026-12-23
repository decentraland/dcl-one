use bevy::asset::{io::Reader, AssetLoader, LoadContext};
use bevy_kira_audio::AudioSource;
use kira::sound::{static_sound::StaticSoundData, FromFileError};
use std::io::Cursor;
use thiserror::Error;

// Format-agnostic loader for scene-content audio assets served without a file
// extension on the wire. Kira's `StaticSoundData::from_cursor` internally uses
// symphonia's probe to sniff the container (mp3/ogg/wav/flac) from the byte
// stream, so we don't need to know the original extension up front.
#[derive(Default)]
pub struct AudioAssetLoader;

#[non_exhaustive]
#[derive(Debug, Error)]
pub enum AudioLoaderError {
    #[error("Could not read audio asset: {0}")]
    Io(#[from] std::io::Error),
    #[error("Error decoding audio asset: {0}")]
    FileError(#[from] FromFileError),
}

impl AssetLoader for AudioAssetLoader {
    type Asset = AudioSource;
    type Settings = ();
    type Error = AudioLoaderError;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &(),
        load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let byte_count = bytes.len();
        let sound = StaticSoundData::from_cursor(Cursor::new(bytes))?;
        bevy::log::debug!(
            "loaded .audio asset {:?} ({} bytes, {} frames @ {} Hz)",
            load_context.path(),
            byte_count,
            sound.frames.len(),
            sound.sample_rate,
        );
        Ok(AudioSource { sound })
    }

    fn extensions(&self) -> &[&str] {
        &["audio"]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `tone.mp3` is 500 samples encoded by LAME, whose delay and padding fill two MPEG frames
    /// (2304 samples). Decoding them would put a gap in a looped sound.
    #[test]
    fn an_mp3_decodes_to_the_length_of_its_source() {
        let bytes = include_bytes!("testdata/tone.mp3");
        let sound = StaticSoundData::from_cursor(Cursor::new(bytes)).unwrap();
        assert_eq!(sound.frames.len(), 500);
    }

    /// `untagged_vbr.mp3` starts at a higher bitrate than its average and has no header that
    /// gives its length, so a length estimated from its first frames is about half the real one.
    #[test]
    fn an_mp3_without_a_header_keeps_its_end() {
        let bytes = include_bytes!("testdata/untagged_vbr.mp3");
        let sound = StaticSoundData::from_cursor(Cursor::new(bytes)).unwrap();
        assert_eq!(sound.frames.len(), 34560);
    }

    /// `one_page.ogg` holds 2205 samples and 99 of padding at its end, which symphonia reports as
    /// a delay at its start: trimming that would cut the start of the sound.
    #[test]
    fn an_ogg_with_one_audio_page_is_not_trimmed() {
        let bytes = include_bytes!("testdata/one_page.ogg");
        let sound = StaticSoundData::from_cursor(Cursor::new(bytes)).unwrap();
        assert_eq!(sound.frames.len(), 2304);
    }
}
