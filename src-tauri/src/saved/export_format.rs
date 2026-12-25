use std::collections::HashMap;
use std::io::BufRead;

use crate::db::SavedArticleRecord;

pub const SAVED_ARTICLES_MARKDOWN_INDEX_FILE: &str = "articles.md";
pub const SAVED_ARTICLES_MARKDOWN_ARTICLES_DIR: &str = "articles";

const DEFAULT_TITLE: &str = "Untitled";
const MAX_TITLE_LENGTH: usize = 180;
const MAX_FILENAME_LENGTH: usize = 180;

#[derive(Clone)]
pub struct SavedArticleIndexEntry {
    pub title: String,
    pub file_name: String,
}

pub fn normalize_title(title: Option<&str>) -> String {
    let raw = title.unwrap_or(DEFAULT_TITLE).trim();
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.len() <= MAX_TITLE_LENGTH {
        return collapsed;
    }

    format!(
        "{}...",
        collapsed
            .chars()
            .take(MAX_TITLE_LENGTH.saturating_sub(3))
            .collect::<String>()
            .trim_end()
    )
}

pub fn sanitize_filename(name: &str) -> String {
    let normalized = normalize_title(Some(name));
    let mut sanitized = normalized.replace(['<', '>', ':', '"', '/', '\\', '|', '?', '*'], "_");

    sanitized.retain(|character| !character.is_control());
    sanitized = sanitized.trim().trim_end_matches('.').to_string();

    if is_windows_reserved_name(&sanitized) {
        sanitized = format!("{sanitized}_file");
    }

    if sanitized.len() > MAX_FILENAME_LENGTH {
        sanitized = sanitized
            .chars()
            .take(MAX_FILENAME_LENGTH)
            .collect::<String>()
            .trim_end()
            .trim_end_matches('.')
            .to_string();
    }

    if sanitized.is_empty() {
        return DEFAULT_TITLE.to_lowercase();
    }

    sanitized
}

pub fn create_saved_article_markdown_file_name(
    title: Option<&str>,
    used_names: &mut HashMap<String, u32>,
) -> (String, String) {
    let normalized_title = normalize_title(title);
    let base_name = sanitize_filename(&normalized_title);
    let current = used_names.entry(base_name.clone()).or_insert(0);
    *current += 1;

    let file_name = if *current == 1 {
        format!("{base_name}.md")
    } else {
        format!("{base_name}-{current}.md")
    };

    (normalized_title, file_name)
}

pub fn create_saved_article_markdown(article: &SavedArticleRecord) -> String {
    let title = normalize_title(article.title.as_deref());
    let source = article
        .link
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("unknown");
    let content = article
        .content
        .as_deref()
        .or(article.description.as_deref())
        .unwrap_or("");
    let raw_markdown_body = content_to_markdown_body(content);
    let markdown_body = strip_duplicate_leading_title_heading(&raw_markdown_body, &title);

    let mut lines = vec![
        "---".to_string(),
        format!("title: {}", format_yaml_double_quoted(&title)),
        format!("source: {}", format_yaml_double_quoted(source)),
    ];

    if let Some(author) = non_empty_trimmed(article.author.as_deref()) {
        lines.push(format!("author: {}", format_yaml_double_quoted(author)));
    }
    if let Some(feed) = non_empty_trimmed(article.feed_title.as_deref()) {
        lines.push(format!("feed: {}", format_yaml_double_quoted(feed)));
    }
    if let Some(published) = non_empty_trimmed(article.published_date.as_deref()) {
        lines.push(format!("published: {}", format_yaml_double_quoted(published)));
    }
    if let Some(saved) = non_empty_trimmed(Some(article.saved_date.as_str())) {
        lines.push(format!("saved: {}", format_yaml_double_quoted(saved)));
    }

    lines.push("---".to_string());

    let frontmatter = lines.join("\n");
    let trimmed_body = markdown_body.trim_matches('\n');
    if trimmed_body.is_empty() {
        format!("{frontmatter}\n")
    } else {
        format!("{frontmatter}\n\n{trimmed_body}\n")
    }
}

/// Reads the `(title, source)` identity from a synced saved-article Markdown
/// file header without scanning the full body. Recognizes both current YAML
/// frontmatter (`title:` / `source:`) and legacy `# <title>\nSource: <url>`
/// exports so existing vault files reconcile without duplication.
pub(crate) fn parse_saved_article_markdown_identity<R: BufRead>(
    reader: R,
) -> Option<(String, String)> {
    const MAX_FRONTMATTER_LINES: usize = 64;
    let mut lines = reader.lines();
    let first = lines.next()?.ok()?;
    let first_trimmed = first.trim_start_matches('\u{feff}').trim_end_matches('\r');

    if first_trimmed.trim() == "---" {
        let mut title = None;
        let mut source = None;

        for line in lines.take(MAX_FRONTMATTER_LINES) {
            let Ok(line) = line else {
                break;
            };
            let trimmed = line.trim_end_matches('\r').trim();
            if trimmed == "---" || trimmed == "..." {
                break;
            }
            if let Some(value) = trimmed.strip_prefix("title:") {
                title = Some(parse_yaml_scalar(value));
            } else if let Some(value) = trimmed.strip_prefix("source:") {
                source = Some(parse_yaml_scalar(value));
            }
            if title.is_some() && source.is_some() {
                break;
            }
        }

        return match (title, source) {
            (Some(title), Some(source)) => Some((title, source)),
            _ => None,
        };
    }

    let second = lines.next()?.ok()?;
    let second_trimmed = second.trim_end_matches('\r');
    match (
        first_trimmed.strip_prefix("# "),
        second_trimmed.strip_prefix("Source: "),
    ) {
        (Some(title), Some(source)) => Some((title.to_string(), source.to_string())),
        _ => None,
    }
}

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|trimmed| !trimmed.is_empty())
}

fn format_yaml_double_quoted(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len() + 2);
    escaped.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            c if c.is_control() => {}
            c => escaped.push(c),
        }
    }
    escaped.push('"');
    escaped
}

fn parse_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut unescaped = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('"') => unescaped.push('"'),
                    Some('\\') => unescaped.push('\\'),
                    Some('n') => unescaped.push('\n'),
                    Some('r') => unescaped.push('\r'),
                    Some('t') => unescaped.push('\t'),
                    Some(other) => {
                        unescaped.push('\\');
                        unescaped.push(other);
                    }
                    None => unescaped.push('\\'),
                }
            } else {
                unescaped.push(ch);
            }
        }
        return unescaped;
    }

    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        return trimmed[1..trimmed.len() - 1].replace("''", "'");
    }

    trimmed.to_string()
}

fn strip_duplicate_leading_title_heading(markdown_body: &str, title: &str) -> String {
    let normalized_title = normalize_heading_for_compare(title);
    if normalized_title.is_empty() {
        return markdown_body.to_string();
    }

    let trimmed = markdown_body.trim_start_matches(['\u{feff}', ' ', '\t', '\r', '\n']);
    let mut lines = trimmed.split('\n');
    let Some(first_line) = lines.next() else {
        return markdown_body.to_string();
    };
    let first_clean = first_line.trim_end_matches('\r').trim();

    // Case 1: ATX H1 (`# Title` or `# Title #`). Never touch `##` or deeper.
    if let Some(after_hash) = first_clean.strip_prefix("# ") {
        let heading_text = after_hash.trim_end_matches('#').trim();
        if normalize_heading_for_compare(heading_text) == normalized_title {
            let remainder = lines.collect::<Vec<_>>().join("\n");
            return remainder.trim_start_matches(['\r', '\n']).to_string();
        }
    }

    // Case 2: Setext H1 (`Title\n=====`) produced by `html2md` for `<h1>`.
    if let Some(second_line) = lines.next() {
        let second_clean = second_line.trim_end_matches('\r').trim();
        if second_clean.len() >= 3
            && second_clean.bytes().all(|byte| byte == b'=')
            && normalize_heading_for_compare(first_clean) == normalized_title
        {
            let remainder = lines.collect::<Vec<_>>().join("\n");
            return remainder.trim_start_matches(['\r', '\n']).to_string();
        }
    }

    markdown_body.to_string()
}

fn normalize_heading_for_compare(value: &str) -> String {
    let mut text = value.trim().to_string();
    // Unwrap a single enclosing markdown link `[Title](https://...)`.
    if let Some(rest) = text.strip_prefix('[') {
        if let Some((label, target)) = rest.split_once("](") {
            if target.ends_with(')') && !label.contains(']') {
                text = label.to_string();
            }
        }
    }
    // Strip simple outer bold/italic wrappers.
    let unwrapped = text.trim_matches(['*', '_', '`']);
    unwrapped
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Saved-article markdown export format used by Yomi Reader desktop.
/// convert stored HTML bodies to markdown before writing `.md` export/sync files.
pub(crate) fn content_to_markdown_body(content: &str) -> String {
    if content.is_empty() {
        return String::new();
    }

    if content_looks_like_html(content) {
        return html2md::parse_html(content);
    }

    content.to_string()
}

fn content_looks_like_html(content: &str) -> bool {
    let trimmed = content.trim_start();
    trimmed.starts_with('<') || trimmed.contains("</")
}

pub fn build_saved_articles_index_markdown(entries: &[SavedArticleIndexEntry]) -> String {
    let mut lines = vec!["# Saved Articles".to_string(), String::new()];

    for entry in entries {
        let encoded_path = entry
            .file_name
            .split('/')
            .map(encode_path_segment)
            .collect::<Vec<_>>()
            .join("/");
        let escaped_title = escape_markdown_link_text(&entry.title);
        lines.push(format!("- [{escaped_title}](./articles/{encoded_path})"));
    }

    lines.push(String::new());
    lines.join("\n")
}

pub fn format_csv_value(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

pub(super) fn encode_path_segment(segment: &str) -> String {
    segment
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || "-._~".contains(character) {
                character.to_string()
            } else {
                format!("%{:02X}", character as u32)
            }
        })
        .collect()
}

fn escape_markdown_link_text(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace(']', "\\]")
}

fn is_windows_reserved_name(name: &str) -> bool {
    matches!(
        name.to_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_filename_replaces_reserved_characters() {
        assert_eq!(sanitize_filename("Hello: World?"), "Hello_ World_");
    }

    #[test]
    fn deduplicates_markdown_file_names() {
        let mut used_names = HashMap::new();
        let (_, first) = create_saved_article_markdown_file_name(Some("Title"), &mut used_names);
        let (_, second) = create_saved_article_markdown_file_name(Some("Title"), &mut used_names);
        assert_eq!(first, "Title.md");
        assert_eq!(second, "Title-2.md");
    }

    fn sample_article(title: Option<&str>, content: Option<&str>, link: Option<&str>) -> SavedArticleRecord {
        SavedArticleRecord {
            id: "saved-1".to_string(),
            article_hash: "hash-1".to_string(),
            title: title.map(ToString::to_string),
            description: None,
            content: content.map(ToString::to_string),
            link: link.map(ToString::to_string),
            author: None,
            published_date: None,
            saved_date: "2026-01-01T00:00:00.000Z".to_string(),
            last_read_at: None,
            feed_id: None,
            feed_url: None,
            feed_title: None,
            feed_favicon: None,
            feed_favicon_has_transparency: None,
            feed_favicon_bg_light: None,
            feed_favicon_bg_dark: None,
            feed_image: None,
            preview_image: None,
            metadata: None,
            highlights: Vec::new(),
            notes: None,
        }
    }

    #[test]
    fn converts_html_article_content_to_markdown_with_frontmatter_and_no_duplicate_h1() {
        let mut article = sample_article(
            Some("Sample"),
            Some("<p>Hello <strong>world</strong></p>"),
            Some("https://example.com/post"),
        );
        article.author = Some("Jane Doe".to_string());
        article.feed_title = Some("Example Feed".to_string());
        article.published_date = Some("2026-01-01T00:00:00Z".to_string());

        let markdown = create_saved_article_markdown(&article);

        assert!(markdown.starts_with("---\ntitle: \"Sample\"\nsource: \"https://example.com/post\"\n"));
        assert!(markdown.contains("author: \"Jane Doe\"\n"));
        assert!(markdown.contains("feed: \"Example Feed\"\n"));
        assert!(markdown.contains("published: \"2026-01-01T00:00:00Z\"\n"));
        assert!(markdown.contains("saved: \"2026-01-01T00:00:00.000Z\"\n---\n\n"));
        assert!(!markdown.contains("\n# Sample"));
        assert!(!markdown.starts_with("# Sample"));
        assert!(markdown.contains("**world**"));
        assert!(!markdown.contains("<p>"));
        assert!(!markdown.contains("<strong>"));
        assert!(markdown.ends_with('\n'));
    }

    #[test]
    fn strips_duplicate_leading_h1_from_html_or_markdown_body() {
        let html_article = sample_article(
            Some("存储芯片合约价两年首跌，AI超级周期见顶预期升温"),
            Some("<h1>存储芯片合约价两年首跌，AI超级周期见顶预期升温</h1><p>受AI热潮驱动。</p>"),
            Some("https://example.com/chips"),
        );
        let html_markdown = create_saved_article_markdown(&html_article);
        let (_, html_body) = html_markdown
            .split_once("\n---\n\n")
            .expect("frontmatter delimiter");
        assert!(!html_body.contains("存储芯片合约价两年首跌"));
        assert!(!html_body.contains("==="));
        assert!(html_body.starts_with("受AI热潮驱动。"));

        let md_article = sample_article(
            Some("Deep Dive"),
            Some("# Deep Dive\n\nBody paragraph."),
            Some("https://example.com/deep"),
        );
        let md_markdown = create_saved_article_markdown(&md_article);
        let (_, md_body) = md_markdown
            .split_once("\n---\n\n")
            .expect("frontmatter delimiter");
        assert_eq!(md_body, "Body paragraph.\n");

        // A non-matching heading or H2 must be preserved.
        let h2_article = sample_article(
            Some("Deep Dive"),
            Some("## Deep Dive\n\nKeep H2."),
            Some("https://example.com/h2"),
        );
        let h2_markdown = create_saved_article_markdown(&h2_article);
        let (_, h2_body) = h2_markdown
            .split_once("\n---\n\n")
            .expect("frontmatter delimiter");
        assert_eq!(h2_body, "## Deep Dive\n\nKeep H2.\n");
    }

    #[test]
    fn parses_identity_from_both_frontmatter_and_legacy_headers() {
        let frontmatter = "---\ntitle: \"Hello \\\"World\\\"\"\nsource: \"https://example.com/a\"\nsaved: \"2026-01-01\"\n---\n\nBody\n";
        assert_eq!(
            parse_saved_article_markdown_identity(std::io::Cursor::new(frontmatter)),
            Some(("Hello \"World\"".to_string(), "https://example.com/a".to_string()))
        );

        let legacy = "# Legacy Title\nSource: https://example.com/old\n\n---\n\nBody";
        assert_eq!(
            parse_saved_article_markdown_identity(std::io::Cursor::new(legacy)),
            Some(("Legacy Title".to_string(), "https://example.com/old".to_string()))
        );
    }

    #[test]
    fn preserves_plain_text_article_content() {
        let article = sample_article(Some("Plain"), Some("Already plain text."), None);

        let markdown = create_saved_article_markdown(&article);
        assert!(markdown.contains("source: \"unknown\"\n"));
        assert!(markdown.ends_with("\n---\n\nAlready plain text.\n"));
    }
}
