use ratatui::style::Style;
use ratatui::text::{Line, Span};
use tui_markdown::{from_str_with_options, Options};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use crate::text_wrap::wrap_ranges;
use crate::theme::TranscriptMarkdownStyleSheet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StyledMarkdownLine {
    pub text: String,
    pub spans: Vec<Span<'static>>,
    pub source_line: usize,
    pub source_text: String,
    pub start_char: usize,
    pub end_char: usize,
}

#[derive(Debug, Clone, Copy)]
struct StyledChar {
    ch: char,
    style: Style,
}

#[derive(Debug, Clone, Copy)]
struct StyledGrapheme {
    start_char: usize,
    end_char: usize,
    width: usize,
    whitespace: bool,
}

pub(crate) fn render_markdown(
    input: &str,
    first_line_width: usize,
    continuation_width: usize,
) -> Vec<StyledMarkdownLine> {
    let options = Options::new(TranscriptMarkdownStyleSheet);
    let prepared = expand_tables(input, first_line_width.min(continuation_width));
    let markdown = from_str_with_options(&prepared, &options);
    let mut rows = Vec::new();

    for (source_line, line) in markdown.lines.into_iter().enumerate() {
        let chars = styled_chars(line);
        let source_text = chars.iter().map(|styled| styled.ch).collect::<String>();
        let width = if rows.is_empty() {
            first_line_width
        } else {
            continuation_width
        };
        wrap_styled_line(
            &chars,
            width.max(1),
            continuation_width.max(1),
            source_line,
            &source_text,
            &mut rows,
        );
    }

    if rows.is_empty() {
        rows.push(StyledMarkdownLine {
            text: String::new(),
            spans: Vec::new(),
            source_line: 0,
            source_text: String::new(),
            start_char: 0,
            end_char: 0,
        });
    }

    rows
}

// tui-markdown ignores table tags. Keep rows together, and stack labelled
// cells when a table would overflow the terminal. Leave code blocks intact.
fn expand_tables(input: &str, width: usize) -> std::borrow::Cow<'_, str> {
    if !input.contains('|') || !input.contains("---") {
        return input.into();
    }
    fn cells(line: &str) -> Vec<&str> {
        let line = line.trim().trim_start_matches('|').trim_end_matches('|');
        let (mut escaped, mut code) = (false, false);
        line.split(|c| {
            let split = c == '|' && !escaped && !code;
            if c == '`' && !escaped {
                code = !code;
            }
            escaped = c == '\\' && !escaped;
            split
        })
        .map(str::trim)
        .collect()
    }
    let mut output = String::new();
    let mut lines = input.lines().peekable();
    let mut fence = None;
    while let Some(line) = lines.next() {
        let trimmed = line.trim_start();
        let in_code = fence.is_some();
        if let Some(marker) = fence {
            if trimmed.starts_with(marker) {
                fence = None;
            }
        } else {
            fence = ["```", "~~~"].into_iter().find(|m| trimmed.starts_with(m));
        }
        let divider = lines.peek().copied().unwrap_or_default();
        if in_code
            || fence.is_some()
            || line.starts_with("    ")
            || !line.contains('|')
            || !divider.contains("---")
        {
            output.push_str(line);
            output.push('\n');
            continue;
        }
        let header = cells(line);
        let bars = cells(divider);
        if header.len() < 2
            || bars.len() != header.len()
            || !bars.iter().all(|s| {
                let d = s.trim_matches(':');
                d.len() >= 3 && d.chars().all(|ch| ch == '-')
            })
        {
            output.push_str(line);
            output.push('\n');
            continue;
        }
        lines.next();
        let mut rows = vec![header];
        while let Some(next) = lines.peek().filter(|l| l.contains('|')) {
            let row = cells(next);
            if row.len() != rows[0].len() {
                break;
            }
            rows.push(row);
            lines.next();
        }
        let widths: Vec<_> = (0..rows[0].len())
            .map(|i| {
                rows.iter()
                    .map(|row| row[i].width())
                    .max()
                    .unwrap_or_default()
            })
            .collect();
        output.push('\n');
        if widths.iter().sum::<usize>() + 3 * (widths.len() - 1) <= width || rows.len() == 1 {
            for row in &rows {
                for (i, cell) in row.iter().enumerate() {
                    output.push_str(cell);
                    if i + 1 < row.len() {
                        output.push_str(&" ".repeat(widths[i] - cell.width()));
                        output.push_str(" │ ");
                    }
                }
                output.push_str("  \n");
            }
        } else {
            for row in &rows[1..] {
                for (key, value) in rows[0].iter().zip(row) {
                    output.push_str(&format!("**{key}**  {value}  \n"));
                }
                output.push('\n');
            }
        }
        output.push('\n');
    }
    output.into()
}

fn styled_chars(line: Line<'_>) -> Vec<StyledChar> {
    let line_style = line.style;
    line.spans
        .into_iter()
        .flat_map(|span| {
            let style = line_style.patch(span.style);
            span.content
                .into_owned()
                .chars()
                .map(move |ch| StyledChar { ch, style })
                .collect::<Vec<_>>()
        })
        .collect()
}

fn wrap_styled_line(
    chars: &[StyledChar],
    first_width: usize,
    continuation_width: usize,
    source_line: usize,
    source_text: &str,
    rows: &mut Vec<StyledMarkdownLine>,
) {
    if chars.is_empty() {
        rows.push(StyledMarkdownLine {
            text: String::new(),
            spans: Vec::new(),
            source_line,
            source_text: source_text.to_string(),
            start_char: 0,
            end_char: 0,
        });
        return;
    }

    let graphemes = styled_graphemes(source_text);
    for range in wrap_ranges(
        0,
        graphemes.len(),
        first_width,
        continuation_width,
        |index| graphemes[index].width,
        |index| graphemes[index].whitespace,
    ) {
        let start = grapheme_boundary(&graphemes, range.start, chars.len());
        let visible_end = grapheme_boundary(&graphemes, range.visible_end, chars.len());
        let source_end = grapheme_boundary(&graphemes, range.source_end, chars.len());
        push_row(
            chars,
            start,
            visible_end,
            source_end,
            source_line,
            source_text,
            rows,
        );
    }
}

fn styled_graphemes(source_text: &str) -> Vec<StyledGrapheme> {
    let mut char_index = 0;
    source_text
        .graphemes(true)
        .map(|grapheme| {
            let start_char = char_index;
            char_index += grapheme.chars().count();
            StyledGrapheme {
                start_char,
                end_char: char_index,
                width: UnicodeWidthStr::width(grapheme),
                whitespace: grapheme.chars().all(char::is_whitespace),
            }
        })
        .collect()
}

fn grapheme_boundary(graphemes: &[StyledGrapheme], index: usize, total_chars: usize) -> usize {
    graphemes
        .get(index)
        .map(|grapheme| grapheme.start_char)
        .or_else(|| graphemes.last().map(|grapheme| grapheme.end_char))
        .unwrap_or(total_chars)
}

fn push_row(
    chars: &[StyledChar],
    start: usize,
    visible_end: usize,
    source_end: usize,
    source_line: usize,
    source_text: &str,
    rows: &mut Vec<StyledMarkdownLine>,
) {
    let mut spans: Vec<Span<'static>> = Vec::new();
    for styled in &chars[start..visible_end] {
        if let Some(last) = spans.last_mut().filter(|last| last.style == styled.style) {
            last.content.to_mut().push(styled.ch);
        } else {
            spans.push(Span::styled(styled.ch.to_string(), styled.style));
        }
    }
    rows.push(StyledMarkdownLine {
        text: chars[start..visible_end]
            .iter()
            .map(|styled| styled.ch)
            .collect(),
        spans,
        source_line,
        source_text: source_text.to_string(),
        start_char: start,
        end_char: source_end,
    });
}

#[cfg(test)]
mod tests {
    use ratatui::style::Modifier;

    use super::render_markdown;

    #[test]
    fn preserves_inline_style_across_word_wrapping() {
        let rows = render_markdown("plain **bold words** after", 8, 18);

        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            ["plain", "bold words after"]
        );
        assert!(rows[1].spans.iter().any(|span| {
            span.content.contains("bold words") && span.style.add_modifier.contains(Modifier::BOLD)
        }));
    }

    #[test]
    fn tables_keep_rows_and_fold_to_fields_on_small_screens() {
        let input = "| Check | Count |\n|:---|---:|\n| Unit | 20 |\n| Live | 2 |";
        let rows = render_markdown(input, 70, 70);
        let rows: Vec<_> = rows.iter().filter(|r| !r.text.is_empty()).collect();
        assert_eq!(rows.len(), 3, "{rows:?}");
        assert!(rows[1].text.contains("20") && rows[2].text.contains("Live"));
        let narrow = render_markdown(input, 12, 12);
        assert!(narrow
            .iter()
            .any(|row| row.text.contains("Count") && row.text.contains("20")));
        let fenced = format!("~~~\n{input}\n~~~\n");
        assert_eq!(super::expand_tables(&fenced, 12), fenced);
    }

    #[test]
    fn wraps_unicode_using_terminal_column_width() {
        let rows = render_markdown("test **界界**", 8, 8);
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            ["test", "界界"]
        );
    }

    #[test]
    fn preserves_emoji_graphemes_across_markdown_wrapping() {
        let rows = render_markdown("**👩‍💻x**", 2, 2);
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            ["👩‍💻", "x"]
        );
    }

    #[test]
    fn splits_an_oversized_markdown_token_at_terminal_width() {
        let rows = render_markdown("**abcdefghijkl**", 8, 8);
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            ["abcdefgh", "ijkl"]
        );
    }
}
