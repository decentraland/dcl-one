//! The frame the Shop's own emails share: email-client-safe HTML (table
//! layout, inline styles), with the brand bar and logo, the message's own
//! rows, one button and the footer.

use crate::subscriptions::delivery::escape_html;

pub const CONTENT_WIDTH: u32 = 600;
pub const RUBY: &str = "#FF2D55";
pub const HEADING: &str = "#161518";
pub const BODY: &str = "#43404A";
const FOOTER_TEXT: &str = "#696969";
const DIVIDER: &str = "#808080";
/// Inter is the design font; no webmail loads a web font, so the stack
/// falls back to the same grotesque metrics.
pub const FONT: &str =
    "'Inter',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif";
const SOCIALS: [(&str, &str, u32); 7] = [
    ("discord", "https://dcl.gg/discord", 28),
    ("github", "https://github.com/decentraland", 23),
    ("x", "https://x.com/decentraland", 25),
    (
        "instagram",
        "https://instagram.com/decentraland_foundation/",
        28,
    ),
    (
        "youtube",
        "https://youtube.com/@decentraland_foundation",
        32,
    ),
    ("tiktok", "https://tiktok.com/@decentraland_fdn", 29),
    (
        "linkedin",
        "https://linkedin.com/company/decentralandorg",
        28,
    ),
];
const SOCIAL_ICON_HEIGHT: u32 = 28;
const SOCIAL_GAP: u32 = 36;

/// Fits the frame to a phone.
const NARROW: &str = "<style>@media (max-width:640px){.fluid{width:100%!important}.rule{width:89%!important}.social{padding-left:14px!important}}</style>\n";
const SNOW: &str = "#FCFCFC";

/// What a message puts in the frame. Every field is plain text or a URL,
/// escaped here, except `content`: rows of HTML its writer escaped.
pub struct Frame<'a> {
    pub title: &'a str,
    /// What an inbox shows beside the subject.
    pub preheader: &'a str,
    /// The images' base, no trailing slash.
    pub assets_url: &'a str,
    pub content: &'a str,
    pub button: (&'a str, &'a str),
    pub note: &'a str,
    pub footer: (&'a str, &'a str),
    /// Whether the frame narrows with the screen: `content` must too.
    pub narrows: bool,
}

pub fn frame(message: &Frame<'_>) -> String {
    let title = escape_html(message.title);
    let preheader = escape_html(message.preheader);
    let assets = escape_html(message.assets_url);
    let content = message.content;
    let narrow = if message.narrows { NARROW } else { "" };
    let [button_label, button_url] = [message.button.0, message.button.1].map(escape_html);
    let note = escape_html(message.note);
    let [footer_label, footer_url] = [message.footer.0, message.footer.1].map(escape_html);
    let social_cells: String = SOCIALS
        .iter()
        .enumerate()
        .map(|(index, (name, href, width))| {
            let (class, padding) = if index == 0 {
                ("", 0)
            } else {
                (r#" class="social""#, SOCIAL_GAP)
            };
            format!(
                r#"<td{class} style="padding:0 0 0 {padding}px;"><a href="{href}" target="_blank" style="text-decoration:none;"><img src="{assets}/social-{name}.png" width="{width}" height="{SOCIAL_ICON_HEIGHT}" alt="{name}" style="display:block;width:{width}px;height:{SOCIAL_ICON_HEIGHT}px;border:0;" /></a></td>"#
            )
        })
        .collect();
    format!(
        r#"<!doctype html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="x-apple-disable-message-reformatting" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<title>{title}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<!--[if !mso]><!-->
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;700;800&display=swap" rel="stylesheet" />
<!--<![endif]-->
{narrow}</head>
<body style="margin:0;padding:0;background-color:#ffffff;">
<div style="display:none;font-size:1px;color:#ffffff;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">{preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border-collapse:collapse;">
<tr><td style="padding:0;font-size:0;line-height:0;">
<img src="{assets}/top-bar.png" width="{CONTENT_WIDTH}" height="11" alt="" style="display:block;width:100%;height:11px;border:0;" />
</td></tr>
<tr><td align="center" style="padding:29px 16px 0 16px;">
<table role="presentation" class="fluid" width="{CONTENT_WIDTH}" cellpadding="0" cellspacing="0" border="0" style="width:{CONTENT_WIDTH}px;max-width:{CONTENT_WIDTH}px;border-collapse:collapse;">

<tr><td align="center" style="padding:0;">
<img src="{assets}/logo.png" width="48" height="48" alt="Decentraland" style="display:block;width:48px;height:48px;border:0;" />
</td></tr>

{content}<tr><td align="center" style="padding:24px 0 0 0;">
<table role="presentation" class="fluid" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
<tr><td class="fluid" width="368" height="42" align="center" valign="middle" bgcolor="{RUBY}" style="width:368px;height:42px;background-color:{RUBY};border-radius:11px;">
<a href="{button_url}" target="_blank" class="fluid" style="display:block;width:368px;height:42px;line-height:42px;font-family:{FONT};font-size:14.69px;font-weight:700;color:{SNOW};text-decoration:none;text-transform:uppercase;text-align:center;">{button_label}</a>
</td></tr>
</table>
</td></tr>

<tr><td style="padding:65px 0 0 0;">
<table role="presentation" class="fluid" width="{CONTENT_WIDTH}" cellpadding="0" cellspacing="0" border="0" style="width:{CONTENT_WIDTH}px;border-collapse:collapse;">
<tr><td align="center" style="padding:0;">
<table role="presentation" class="rule" width="534" cellpadding="0" cellspacing="0" border="0" style="width:534px;border-collapse:collapse;">
<tr><td style="font-size:0;line-height:0;border-top:1px solid {DIVIDER};">&nbsp;</td></tr>
</table>
</td></tr>
<tr><td align="center" style="padding:38px 0 0 0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><tr>{social_cells}</tr></table>
</td></tr>
<tr><td align="center" style="padding:35px 0 0 0;font-family:{FONT};font-size:14.5px;line-height:23px;color:{FOOTER_TEXT};">
{note}
</td></tr>
<tr><td align="center" style="padding:0;font-family:{FONT};font-size:14.5px;line-height:24px;">
<a href="{footer_url}" target="_blank" style="color:{RUBY};text-decoration:none;">{footer_label}</a>
</td></tr>
</table>
</td></tr>

</table>
</td></tr>
<tr><td style="padding:0 0 40px 0;font-size:0;line-height:0;">&nbsp;</td></tr>
</table>
</body>
</html>"#
    )
}
