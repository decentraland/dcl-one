use std::io::{Cursor, Write};

use super::{FileType, Geometry, PdfDocument};

fn zip(parts: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let opts: zip::write::FileOptions<'_, '_, ()> = zip::write::FileOptions::default();
    for &(name, data) in parts {
        zip.start_file(name, opts).expect("part");
        zip.write_all(data).expect("part content");
    }
    zip.finish().expect("zip").into_inner()
}

pub(crate) fn deck() -> Vec<u8> {
    let mut poster = tiny_skia::Pixmap::new(10, 10).expect("poster");
    poster.fill(tiny_skia::Color::from_rgba8(10, 80, 90, 255));
    let png = poster.encode_png().expect("png");
    deck_with_poster(&png)
}

fn deck_with_poster(png: &[u8]) -> Vec<u8> {
    zip(&[
        ("ppt/presentation.xml",br#"<p:presentation xmlns:p="urn:p" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldIdLst><p:sldId id="257" r:id="second"/><p:sldId id="256" r:id="first"/></p:sldIdLst>
        <p:sldSz cx="12192000" cy="6858000"/></p:presentation>"#),
        ("ppt/_rels/presentation.xml.rels",br#"<Relationships>
        <Relationship Id="first" Target="slides/slide1.xml"/>
        <Relationship Id="second" Target="slides/slide2.xml"/></Relationships>"#),
        ("ppt/slides/slide1.xml",br#"<sld xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><cSld><spTree><sp>
        <spPr><xfrm><off x="0" y="0"/><ext cx="12192000" cy="6858000"/></xfrm></spPr>
        <txBody><p><r><rPr sz="3200" b="1"/><t>Cast 123</t></r>
        <r><rPr><hlinkClick r:id="a"/></rPr><t>Clip A</t></r>
        <r><rPr><hlinkClick r:id="b"/></rPr><t>Clip B</t></r></p></txBody></sp>
        </spTree></cSld></sld>"#),
        ("ppt/slides/slide2.xml",br#"<p:sld xmlns:p="urn:p" xmlns:a="urn:a" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld>
        <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></p:bgPr></p:bg>
        <p:spTree>
        <p:pic><p:blipFill><a:blip r:embed="image"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr></p:pic>
        <p:pic><p:nvPicPr><p:nvPr><a:videoFile r:link="vid"/></p:nvPr></p:nvPicPr>
        <p:spPr><a:xfrm><a:off x="6096000" y="3429000"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr></p:pic>
        <p:sp><p:nvSpPr><p:cNvPr><a:hlinkClick r:id="link"/></p:cNvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="3429000"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr></p:sp>
        </p:spTree></p:cSld></p:sld>"#),
        ("ppt/slides/_rels/slide2.xml.rels",br#"<Relationships>
        <Relationship Id="image" Target="../media/poster.png"/>
        <Relationship Id="vid" Target="../media/clip.mp4"/>
        <Relationship Id="link" TargetMode="External" Target="https://drive.google.com/file/d/0123456789ab/view"/>
        </Relationships>"#),
        ("ppt/slides/_rels/slide1.xml.rels",br#"<Relationships>
        <Relationship Id="a" TargetMode="External" Target="https://youtu.be/12345678901"/>
        <Relationship Id="b" TargetMode="External" Target="https://drive.usercontent.google.com/download?id=0123456789ab"/>
        </Relationships>"#),
        ("ppt/media/poster.png",png),
        ("ppt/media/clip.mp4",b"opaque media"),
    ])
}

#[test]
fn pptx_uses_slide_order_and_scales_images_text_and_video_boxes() {
    let loaded = PdfDocument::load(deck()).expect("PPTX");
    assert_eq!(loaded.file_type(), FileType::Pptx);
    assert_eq!(loaded.page_count(), 2);
    let (frame, videos) = loaded.render(0).expect("first slide");
    assert_eq!((frame.width, frame.height), (1920, 1080));
    assert_eq!(&frame.rgba[4 * 100..4 * 101], &[10, 80, 90, 255]);
    assert_eq!(&frame.rgba[4 * 1500..4 * 1501], &[255, 0, 0, 255]);
    assert_eq!(videos.len(), 2);
    assert_eq!(
        videos[0].geometry,
        Geometry {
            x: 960,
            y: 540,
            width: 960,
            height: 540
        }
    );
    assert!(videos[0].url.starts_with("embedded:"));
    assert_eq!(
        loaded.embedded_video(&videos[0].url).as_deref(),
        Some(b"opaque media".as_slice())
    );
    assert_eq!(
        videos[1].url,
        "https://drive.google.com/file/d/0123456789ab/view"
    );
    assert!(loaded.embedded_video(&videos[1].url).is_none());
    let (frame, videos) = loaded.render(1).expect("text slide");
    // Run-level links must not obscure a whole text box or each other.
    assert_eq!(videos.len(), 2);
    assert_eq!(videos[0].url, "https://youtu.be/12345678901");
    assert!(videos[0].geometry.x > 0 && videos[0].geometry.width < 300);
    assert!(videos[1].geometry.x > videos[0].geometry.x);
    assert_eq!(
        videos[1].url,
        "https://drive.usercontent.google.com/download?id=0123456789ab"
    );
    assert_eq!(&frame.rgba[..4], &[255, 255, 255, 255]);
    assert!(frame.rgba.as_chunks::<4>().0.iter().any(|px| px[0] < 60));
    assert!(loaded.render(2).is_err());
}

pub(crate) fn oversized_xml() -> Vec<u8> {
    zip(&[("ppt/presentation.xml", &vec![b' '; 4 * 1024 * 1024 + 1])])
}

#[test]
fn rejects_invalid_packages_and_large_xml_before_rendering() {
    for invalid in [
        zip(&[(
            "ppt/presentation.xml",
            b"<!DOCTYPE x [<!ENTITY x '1'>]><x>&x;</x>",
        )]),
        zip(&[(
            "ppt/presentation.xml",
            br#"<presentation><sldIdLst/><sldSz cx="0" cy="1"/></presentation>"#,
        )]),
        oversized_xml(),
        zip(&[("ppt/media/../../bad", b"bad")]),
    ] {
        assert!(PdfDocument::load(invalid).is_err());
    }
}

#[test]
fn an_oversized_or_damaged_picture_does_not_break_the_first_slide() {
    let oversized = tiny_skia::Pixmap::new(8193, 1)
        .expect("wide")
        .encode_png()
        .expect("png");
    for bytes in [&oversized[..], &oversized[..16]] {
        let loaded = PdfDocument::load(deck_with_poster(bytes)).expect("deck");
        let (frame, videos) = loaded.render(0).expect("slide");
        assert_eq!(&frame.rgba[..4], &[255, 0, 0, 255]);
        assert_eq!(videos.len(), 2);
    }
}
