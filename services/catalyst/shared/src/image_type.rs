//! The image type a file begins as.

/// The most bytes [`image_type`] reads.
pub const IMAGE_SIGNATURE_BYTES: usize = 12;

/// The media type of a PNG, JPEG, GIF or WebP file, read from its first bytes. `None` for
/// anything else, whatever type was declared for it.
pub fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP".as_slice()) {
        Some("image/webp")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_whole_signature_names_its_type() {
        for (signature, kind) in [
            (&b"\x89PNG\r\n\x1a\n"[..], "image/png"),
            (b"\xff\xd8\xff", "image/jpeg"),
            (b"GIF87a", "image/gif"),
            (b"GIF89a", "image/gif"),
            (b"RIFF\0\0\0\0WEBP", "image/webp"),
        ] {
            assert!(signature.len() <= IMAGE_SIGNATURE_BYTES);
            assert_eq!(image_type(signature), Some(kind));
            assert_eq!(image_type(&[signature, b"more"].concat()), Some(kind));
            assert_eq!(
                image_type(&signature[..signature.len() - 1]),
                None,
                "{kind}"
            );
        }
    }

    #[test]
    fn other_files_have_none() {
        for bytes in [
            &b""[..],
            b"GIF8XX",
            b"RIFF\0\0\0\0WAVEfmt ",
            b"\0\0\0\x10ftypavif\0\0\0\0",
            b"<svg xmlns=...>",
            b"<html></html>",
            b"#!/bin/sh\n",
        ] {
            assert_eq!(image_type(bytes), None, "{bytes:?}");
        }
    }
}
