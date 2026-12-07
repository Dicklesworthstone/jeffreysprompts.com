//! Live terminal search. Raw mode is active only while picking a result.

use std::io::{self, Write};

use crossterm::{
    cursor::{Hide, MoveTo, Show},
    event::{
        self, DisableBracketedPaste, EnableBracketedPaste, Event, KeyCode, KeyEventKind,
        KeyModifiers,
    },
    execute, queue,
    style::Print,
    terminal::{
        self, Clear, ClearType, DisableLineWrap, EnableLineWrap, EnterAlternateScreen,
        LeaveAlternateScreen,
    },
};

use super::filter_prompts;
use crate::{storage::Database, types::Prompt};

struct Screen;

impl Screen {
    fn enter() -> io::Result<Self> {
        terminal::enable_raw_mode()?;
        let screen = Self;
        execute!(
            io::stdout(),
            EnterAlternateScreen,
            DisableLineWrap,
            Hide,
            EnableBracketedPaste
        )?;
        Ok(screen)
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = execute!(
            io::stdout(),
            DisableBracketedPaste,
            Show,
            EnableLineWrap,
            LeaveAlternateScreen
        );
        let _ = terminal::disable_raw_mode();
    }
}

#[derive(Default)]
pub(super) struct Picker {
    query: String,
    selected: usize,
}

#[derive(PartialEq, Debug)]
enum Action {
    Redraw,
    Search,
    Choose,
    Exit,
    Ignore,
}

impl Picker {
    fn input(&mut self, event: Event, count: usize, page: usize) -> Action {
        match event {
            Event::Key(key) if key.kind != KeyEventKind::Release => {
                let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
                match key.code {
                    KeyCode::Esc => return Action::Exit,
                    KeyCode::Char('c' | 'd') if ctrl => return Action::Exit,
                    KeyCode::Enter if count > 0 => return Action::Choose,
                    KeyCode::Up => self.selected = self.selected.saturating_sub(1),
                    KeyCode::Down => {
                        self.selected = (self.selected + 1).min(count.saturating_sub(1))
                    }
                    KeyCode::PageUp => self.selected = self.selected.saturating_sub(page),
                    KeyCode::PageDown => {
                        self.selected = self
                            .selected
                            .saturating_add(page)
                            .min(count.saturating_sub(1))
                    }
                    KeyCode::Backspace if self.query.pop().is_some() => return self.search(),
                    KeyCode::Char('u') if ctrl => {
                        self.query.clear();
                        return self.search();
                    }
                    KeyCode::Char(c)
                        if !ctrl
                            && !key.modifiers.contains(KeyModifiers::ALT)
                            && !c.is_control() =>
                    {
                        self.query.push(c);
                        return self.search();
                    }
                    _ => return Action::Ignore,
                }
            }
            Event::Paste(value) => {
                self.query
                    .extend(value.chars().map(|c| if c.is_control() { ' ' } else { c }));
                return self.search();
            }
            Event::Resize(_, _) => {}
            _ => return Action::Ignore,
        }
        Action::Redraw
    }

    fn search(&mut self) -> Action {
        self.selected = 0;
        Action::Search
    }

    fn draw(&self, matches: &[&Prompt], width: u16, height: u16) -> io::Result<usize> {
        let mut out = io::stdout().lock();
        queue!(out, MoveTo(0, 0), Clear(ClearType::All))?;
        let mut row = 0;
        // Remote and scratchpad text is data. Strip embedded cursor controls
        // and bound each line before printing it to the terminal.
        let mut line = |text: &str| -> io::Result<()> {
            if row < height {
                let display: String = text
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(width.into())
                    .collect();
                queue!(out, MoveTo(0, row), Print(display))?;
                row += 1;
            }
            Ok(())
        };
        line(&format!("Search prompts: {}", self.query))?;
        line("Type to search  |  ↑/↓ select  |  Enter open  |  Esc quit")?;
        let preview = height >= 8;
        let page = usize::from(height.saturating_sub(if preview { 5 } else { 2 })).max(1);
        let start = self.selected.saturating_sub(page - 1);
        if matches.is_empty() {
            line("No matching prompts.")?;
        }
        for (i, prompt) in matches.iter().enumerate().skip(start).take(page) {
            let cursor = if i == self.selected { ">" } else { " " };
            line(&format!(
                "{cursor} {} [{}]",
                prompt.title,
                prompt.category.as_deref().unwrap_or("uncategorized")
            ))?;
        }
        if preview && let Some(prompt) = matches.get(self.selected) {
            line("")?;
            line(&format!(
                "{}  ({}/{})",
                prompt.id,
                self.selected + 1,
                matches.len()
            ))?;
            line(prompt.description.as_deref().unwrap_or(""))?;
        }
        out.flush()?;
        Ok(page)
    }

    /// Fall back to line input when the terminal cannot enter picker mode.
    pub(super) fn choose<'a>(
        &mut self,
        db: &Database,
        prompts: &'a [Prompt],
    ) -> anyhow::Result<Choice<'a>> {
        let Ok(_screen) = Screen::enter() else {
            return Ok(Choice::Plain);
        };
        let mut matches = filter_prompts(db, prompts, &self.query)?;
        self.selected = self.selected.min(matches.len().saturating_sub(1));
        loop {
            let (width, height) = terminal::size()?;
            let page = self.draw(&matches, width, height)?;
            loop {
                match self.input(event::read()?, matches.len(), page) {
                    Action::Ignore => continue,
                    Action::Exit => return Ok(Choice::Exit),
                    Action::Choose => return Ok(Choice::Prompt(matches[self.selected])),
                    Action::Redraw => break,
                    Action::Search => {
                        matches = filter_prompts(db, prompts, &self.query)?;
                        break;
                    }
                }
            }
        }
    }
}

pub(super) enum Choice<'a> {
    Plain,
    Prompt(&'a Prompt),
    Exit,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::KeyEvent;

    fn key(code: KeyCode) -> Event {
        Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
    }

    #[test]
    fn selection_is_bounded_and_search_edits_reset_it() {
        let mut picker = Picker::default();
        assert_eq!(picker.input(key(KeyCode::PageDown), 3, 8), Action::Redraw);
        assert_eq!(picker.selected, 2);
        assert_eq!(picker.input(key(KeyCode::Char('é')), 3, 8), Action::Search);
        assert_eq!(picker.query, "é");
        assert_eq!(picker.selected, 0);
        assert_eq!(picker.input(key(KeyCode::Enter), 0, 8), Action::Ignore);
        assert_eq!(picker.input(key(KeyCode::Backspace), 0, 8), Action::Search);
        assert!(picker.query.is_empty());
        assert_eq!(picker.input(key(KeyCode::Enter), 3, 8), Action::Choose);
    }

    #[test]
    fn pasted_queries_stay_on_one_line_and_can_be_cleared_or_cancelled() {
        let mut picker = Picker::default();
        assert_eq!(
            picker.input(Event::Paste("review\ncode".into()), 8, 1),
            Action::Search
        );
        assert_eq!(picker.query, "review code");
        let ctrl = |c| Event::Key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL));
        assert_eq!(picker.input(ctrl('u'), 2, 1), Action::Search);
        assert!(picker.query.is_empty());
        assert_eq!(picker.input(key(KeyCode::Char('c')), 2, 1), Action::Search);
        assert_eq!(picker.input(ctrl('c'), 2, 1), Action::Exit);
        assert_eq!(picker.input(key(KeyCode::Esc), 2, 1), Action::Exit);
    }
}
