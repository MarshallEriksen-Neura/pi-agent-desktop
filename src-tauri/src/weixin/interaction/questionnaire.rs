use serde::{Deserialize, Serialize};
use std::fmt::Write;

pub(super) const PREFIX: &str = "pi-weixin-questionnaire-v1:";
const MAX_QUESTIONS: usize = 8;
const MAX_OPTIONS: usize = 8;
const MAX_CUSTOM: usize = 512;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Form {
    questions: Vec<Question>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Question {
    question: String,
    #[serde(default)]
    header: String,
    #[serde(default)]
    multi_select: bool,
    options: Vec<Choice>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    label: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    recommended: Option<bool>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Draft {
    stage: Stage,
    answers: Vec<Option<Answer>>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
enum Stage {
    Recommended,
    Question { index: usize, back_to_review: bool },
    Review,
}

#[derive(Clone, Deserialize, Serialize)]
struct Answer {
    selected: Vec<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custom: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Action {
    Prompt,
    Submit(String),
    Invalid(&'static str),
}

#[derive(Clone, Copy)]
enum Command {
    Recommended,
    Review,
    Continue,
    Back,
    Edit(usize),
    InvalidEdit,
    Submit,
}

fn command(text: &str) -> Option<Command> {
    let normalized = text.trim().to_ascii_lowercase();
    let command = match normalized.as_str() {
        "按推荐" | "按推荐的来" | "推荐方案" | "recommended" | "use recommended" => {
            Command::Recommended
        }
        "逐项选" | "逐项选择" | "继续填写" | "continue" => Command::Continue,
        "查看答案" | "查看问卷" | "review" => Command::Review,
        "上一步" | "上一题" | "back" => Command::Back,
        "提交" | "提交问卷" | "submit" => Command::Submit,
        _ => {
            let index = normalized
                .strip_prefix("修改")
                .or_else(|| normalized.strip_prefix("edit "))?;
            // Require an index-shaped suffix so normal prose like “修改代码” stays ordinary.
            if index.trim().is_empty() {
                Command::InvalidEdit
            } else if !index
                .trim()
                .chars()
                .all(|ch| ch.is_ascii_digit() || ('０'..='９').contains(&ch))
            {
                return None;
            } else {
                super::number(index.trim())
                    .and_then(|n| n.checked_sub(1))
                    .map_or(Command::InvalidEdit, Command::Edit)
            }
        }
    };
    Some(command)
}

pub(super) fn is_command(text: &str) -> bool {
    command(text).is_some()
}

fn tr(zh: bool, cn: &'static str, en: &'static str) -> &'static str {
    if zh {
        cn
    } else {
        en
    }
}

fn display(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn fit(text: &str, max: usize) -> String {
    let mut chars = text.char_indices();
    if chars.nth(max).is_none() {
        return text.to_owned();
    }
    if max == 0 {
        return String::new();
    }
    let cut = text
        .char_indices()
        .nth(max - 1)
        .map_or(0, |(index, _)| index);
    format!("{}…", text[..cut].trim_end())
}

fn label_without_marker(label: &str) -> Option<&str> {
    let trimmed = label.trim();
    if let Some(label) = trimmed
        .strip_suffix("（推荐）")
        .or_else(|| trimmed.strip_suffix("(推荐)"))
    {
        return Some(label.trim_end());
    }
    const MARKER: &str = "(recommended)";
    let split = trimmed.len().checked_sub(MARKER.len())?;
    trimmed
        .get(split..)?
        .eq_ignore_ascii_case(MARKER)
        .then(|| trimmed[..split].trim_end())
}

impl Choice {
    fn is_recommended(&self) -> bool {
        self.recommended
            .unwrap_or_else(|| label_without_marker(&self.label).is_some())
    }

    fn display_label(&self) -> String {
        label_without_marker(&self.label)
            .filter(|label| !label.is_empty())
            .map_or_else(|| display(&self.label), display)
    }
}

impl Answer {
    fn validate(&self, question: &Question) -> bool {
        self.selected
            .iter()
            .all(|&index| index < question.options.len())
            && self.selected.windows(2).all(|pair| pair[0] < pair[1])
            && self.custom.as_ref().map_or(true, |text| {
                !text.trim().is_empty() && text.chars().count() <= MAX_CUSTOM
            })
            && (!self.selected.is_empty() || self.custom.is_some())
            && (question.multi_select
                || self.selected.len() + usize::from(self.custom.is_some()) == 1)
    }

    fn summary(&self, question: &Question) -> String {
        let options = self
            .selected
            .iter()
            .filter_map(|&index| question.options.get(index))
            .map(Choice::display_label);
        options
            .chain(self.custom.iter().map(|text| display(text)))
            .collect::<Vec<_>>()
            .join(" · ")
    }
}

impl Question {
    fn recommended(&self) -> Option<Answer> {
        let selected = self
            .options
            .iter()
            .enumerate()
            .filter_map(|(index, choice)| choice.is_recommended().then_some(index))
            .collect();
        let answer = Answer {
            selected,
            custom: None,
        };
        answer.validate(self).then_some(answer)
    }

    fn pick(&self, text: &str) -> Option<usize> {
        if let Some(index) = option_number(text) {
            return index
                .checked_sub(1)
                .filter(|&index| index < self.options.len());
        }
        let mut matches = self
            .options
            .iter()
            .enumerate()
            .filter_map(|(index, choice)| {
                (choice.label.trim().eq_ignore_ascii_case(text)
                    || choice.display_label().eq_ignore_ascii_case(text))
                .then_some(index)
            });
        let first = matches.next()?;
        matches.next().is_none().then_some(first)
    }

    fn answer(&self, text: &str) -> Option<Answer> {
        let tokens = if self.options.is_empty() {
            ("", Some(text))
        } else if let Some(custom) = custom_answer(text) {
            ("", Some(custom))
        } else if self.multi_select {
            match text.split_once('\n') {
                Some((choices, custom)) => (choices.trim(), Some(custom_answer(custom.trim())?)),
                None => (text, None),
            }
        } else {
            (text, None)
        };
        let (choices, custom) = tokens;
        let custom = custom.map(|text| text.trim().to_owned());
        let mut selected = Vec::new();
        if !choices.is_empty() {
            if let Some(index) = self.pick(choices) {
                selected.push(index);
            } else if self.multi_select {
                let comma_separated = choices.contains([',', '，', '、']);
                let delimiter = |ch: char| {
                    matches!(ch, ',' | '，' | '、') || (!comma_separated && ch.is_whitespace())
                };
                for choice in choices
                    .split(delimiter)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    selected.push(self.pick(choice)?);
                }
                selected.sort_unstable();
                selected.dedup();
            } else {
                return None;
            }
        }
        let answer = Answer { selected, custom };
        answer.validate(self).then_some(answer)
    }
}

fn option_number(text: &str) -> Option<usize> {
    let trimmed = text.trim();
    let ordinal = trimmed
        .strip_prefix('第')
        .and_then(|s| s.strip_suffix('个').or_else(|| s.strip_suffix('项')))
        .unwrap_or(trimmed);
    match ordinal {
        "一" => Some(1),
        "二" | "两" => Some(2),
        "三" => Some(3),
        "四" => Some(4),
        "五" => Some(5),
        "六" => Some(6),
        "七" => Some(7),
        "八" => Some(8),
        _ => super::number(ordinal),
    }
}

fn custom_answer(text: &str) -> Option<&str> {
    text.strip_prefix("自填 ")
        .or_else(|| text.strip_prefix("自填："))
        .or_else(|| text.strip_prefix("自填:"))
        .or_else(|| {
            text.get(..7)?
                .eq_ignore_ascii_case("custom ")
                .then(|| &text[7..])
        })
}

impl Form {
    /// Parse only the versioned marker. Ordinary extension input placeholders stay ordinary.
    pub(super) fn parse(placeholder: &str) -> Result<Option<Self>, ()> {
        let Some(payload) = placeholder.strip_prefix(PREFIX) else {
            return Ok(None);
        };
        if payload.len() > 32 * 1024 {
            return Err(());
        }
        let form: Self = serde_json::from_str(payload).map_err(|_| ())?;
        let valid = (1..=MAX_QUESTIONS).contains(&form.questions.len())
            && form.questions.iter().all(|question| {
                let question_length = display(&question.question).chars().count();
                (1..=430).contains(&question_length)
                    && question.options.len() <= MAX_OPTIONS
                    && question
                        .options
                        .iter()
                        .all(|choice| (1..=68).contains(&choice.display_label().chars().count()))
                    && !question
                        .question
                        .chars()
                        .any(|ch| ch.is_control() && !ch.is_whitespace())
                    && question.options.iter().all(|choice| {
                        !choice
                            .label
                            .chars()
                            .any(|ch| ch.is_control() && !ch.is_whitespace())
                    })
            });
        valid.then_some(form).map(Some).ok_or(())
    }

    fn recommendations(&self) -> Option<Vec<Option<Answer>>> {
        self.questions
            .iter()
            .map(|question| question.recommended().map(Some))
            .collect()
    }

    pub(super) fn draft(&self) -> Draft {
        Draft {
            stage: if self.recommendations().is_some() {
                Stage::Recommended
            } else {
                Stage::Question {
                    index: 0,
                    back_to_review: false,
                }
            },
            answers: vec![None; self.questions.len()],
        }
    }

    pub(super) fn validate_draft(&self, draft: &Draft) -> bool {
        draft.answers.len() == self.questions.len()
            && match draft.stage {
                Stage::Recommended => {
                    draft.answers.iter().all(Option::is_none) && self.recommendations().is_some()
                }
                Stage::Question { index, .. } => index < self.questions.len(),
                Stage::Review => true,
            }
            && draft
                .answers
                .iter()
                .zip(&self.questions)
                .all(|(answer, question)| {
                    answer
                        .as_ref()
                        .map_or(true, |answer| answer.validate(question))
                })
    }

    pub(super) fn prompt(&self, draft: &Draft, zh: bool) -> String {
        match draft.stage {
            Stage::Recommended if self.questions.len() == 1 => self.question(0, None, true, zh),
            Stage::Recommended => {
                let answers = self.recommendations().expect("validated recommendations");
                self.summary(&answers, true, zh)
            }
            Stage::Review => self.summary(&draft.answers, false, zh),
            Stage::Question { index, .. } => {
                self.question(index, draft.answers[index].as_ref(), false, zh)
            }
        }
    }

    fn summary(&self, answers: &[Option<Answer>], recommended: bool, zh: bool) -> String {
        let mut output = match recommended {
            true => tr(zh, "推荐方案", "Recommended answers").to_owned(),
            false => tr(zh, "问卷答案", "Review your answers").to_owned(),
        };
        for (index, (question, answer)) in self.questions.iter().zip(answers).enumerate() {
            let title = if question.header.trim().is_empty() {
                &question.question
            } else {
                &question.header
            };
            let current = answer.as_ref().map_or_else(
                || tr(zh, "待填写", "Unanswered").to_owned(),
                |answer| fit(&answer.summary(question), 72),
            );
            let _ = write!(
                output,
                "\n{}. {} · {current}",
                index + 1,
                fit(&display(title), 43)
            );
        }
        let hint = if recommended {
            tr(
                zh,
                "回「按推荐」采用，或回「逐项选」。",
                "Reply “recommended” to use these answers, or “continue” to answer individually.",
            )
        } else if self.questions.len() == 1 {
            if answers[0].is_some() {
                tr(
                    zh,
                    "回「提交」确认，或回「修改 1」重新选择。",
                    "Reply “submit” to confirm or “edit 1” to change your answer.",
                )
            } else {
                tr(
                    zh,
                    "回「继续填写」回答第 1 题。",
                    "Reply “continue” to answer question 1.",
                )
            }
        } else if answers.iter().all(Option::is_some) {
            tr(
                zh,
                "回「提交」确认，或回「修改 题号」更改答案，例如「修改 2」。",
                "Reply “submit” to confirm or “edit” followed by a question number, e.g. “edit 2”.",
            )
        } else {
            tr(
                zh,
                "回「继续填写」，或回「修改 题号」跳转到指定题目，例如「修改 2」。",
                "Reply “continue” or “edit” followed by a question number, e.g. “edit 2”.",
            )
        };
        let _ = write!(output, "\n\n{hint}");
        output
    }

    fn question(
        &self,
        index: usize,
        answer: Option<&Answer>,
        offer_recommended: bool,
        zh: bool,
    ) -> String {
        let question = &self.questions[index];
        let count = self.questions.len();
        let heading = tr(zh, "问卷", "Questionnaire");
        let mut output = format!(
            "{heading} · {}/{count}\n{}",
            index + 1,
            display(&question.question)
        );
        if !question.options.is_empty() {
            let option_labels = question
                .options
                .iter()
                .map(Choice::display_label)
                .collect::<Vec<_>>();
            let labels_length = option_labels
                .iter()
                .map(|s| s.chars().count() + 25)
                .sum::<usize>();
            let description_length = 1100usize
                .saturating_sub(output.chars().count() + labels_length)
                / option_labels.len();
            let recommended = tr(zh, "（推荐）", " (recommended)");
            for (index, (choice, label)) in question.options.iter().zip(option_labels).enumerate() {
                let mark = if answer.is_some_and(|answer| answer.selected.contains(&index)) {
                    "✓ "
                } else {
                    ""
                };
                let recommendation = if choice.is_recommended() {
                    recommended
                } else {
                    ""
                };
                let _ = write!(output, "\n{mark}{}. {label}{recommendation}", index + 1);
                if description_length >= 15 && !choice.description.trim().is_empty() {
                    let description =
                        fit(&display(&choice.description), description_length.min(100));
                    let _ = write!(output, " · {description}");
                }
            }
        }
        if let Some(custom) = answer.and_then(|answer| answer.custom.as_ref()) {
            let remaining = 1130usize.saturating_sub(output.chars().count());
            if remaining >= 25 {
                let current = tr(zh, "已填写", "Entered");
                let _ = write!(
                    output,
                    "\n{current} · {}",
                    fit(&display(custom), remaining - 12)
                );
            }
        }
        let reply_hint = if question.options.is_empty() {
            tr(zh, "直接回复答案。", "Reply with your answer.")
        } else if question.multi_select {
            tr(
                zh,
                "可多选，用逗号分隔编号，也可回「自填 内容」。",
                "Reply with comma-separated numbers or “custom your answer”.",
            )
        } else {
            tr(
                zh,
                "回编号或选项文字，也可回「自填 内容」。",
                "Reply with a number or option label, or “custom your answer”.",
            )
        };
        let nav_hint = if offer_recommended {
            tr(
                zh,
                "回「按推荐」采用推荐选项。",
                "Reply “recommended” to accept the recommendation.",
            )
        } else {
            tr(zh, "上一步 · 查看答案", "back · review")
        };
        let _ = write!(output, "\n\n{reply_hint}\n{nav_hint}");
        output
    }

    pub(super) fn apply(&self, draft: &mut Draft, text: &str, zh: bool) -> Action {
        let text = text.trim();
        match command(text) {
            Some(Command::Recommended) if matches!(draft.stage, Stage::Recommended) => {
                if let Some(answers) = self.recommendations() {
                    draft.answers = answers;
                    draft.stage = Stage::Review;
                }
            }
            Some(Command::Recommended) => {
                return Action::Invalid(tr(
                    zh,
                    "推荐方案只在问卷开始时可用。",
                    "Recommended answers are available at the start of the questionnaire.",
                ))
            }
            Some(Command::Review) => draft.stage = Stage::Review,
            Some(Command::Continue) => {
                draft.stage =
                    draft
                        .answers
                        .iter()
                        .position(Option::is_none)
                        .map_or(Stage::Review, |index| Stage::Question {
                            index,
                            back_to_review: false,
                        });
            }
            Some(Command::Back) => {
                draft.stage = match draft.stage {
                    Stage::Question {
                        back_to_review: true,
                        ..
                    } => Stage::Review,
                    Stage::Question { index, .. } if index > 0 => Stage::Question {
                        index: index - 1,
                        back_to_review: false,
                    },
                    Stage::Review => Stage::Question {
                        index: draft
                            .answers
                            .iter()
                            .position(Option::is_none)
                            .filter(|&index| index > 0)
                            .map_or(self.questions.len() - 1, |index| index - 1),
                        back_to_review: true,
                    },
                    stage => stage,
                };
            }
            Some(Command::Edit(index)) if index < self.questions.len() => {
                draft.stage = Stage::Question {
                    index,
                    back_to_review: true,
                };
            }
            Some(Command::Edit(_)) | Some(Command::InvalidEdit) => {
                return Action::Invalid(tr(
                    zh,
                    "请使用问卷中的题号，例如「修改 1」。",
                    "Use a question number from the form, e.g. “edit 1”.",
                ))
            }
            Some(Command::Submit) => {
                if let Some(index) = draft.answers.iter().position(Option::is_none) {
                    draft.stage = Stage::Question {
                        index,
                        back_to_review: false,
                    };
                } else if !matches!(draft.stage, Stage::Review) {
                    draft.stage = Stage::Review;
                } else {
                    let value = serde_json::json!({"answers": draft.answers});
                    return Action::Submit(value.to_string());
                }
            }
            None => {
                let (index, back_to_review) = match draft.stage {
                    Stage::Recommended if self.questions.len() == 1 => (0, false),
                    Stage::Question {
                        index,
                        back_to_review,
                    } => (index, back_to_review),
                    _ => {
                        return Action::Invalid(tr(
                            zh,
                            "请使用消息中的回复方式。",
                            "Reply using one of the instructions in the message.",
                        ))
                    }
                };
                let Some(answer) = self.questions[index].answer(text) else {
                    return Action::Invalid(tr(
                        zh,
                        "没有匹配的选项。请按提示回复。",
                        "That answer does not match. Use one of the reply options shown.",
                    ));
                };
                draft.answers[index] = Some(answer);
                let next = (index + 1..self.questions.len())
                    .chain(0..index)
                    .find(|&n| draft.answers[n].is_none());
                draft.stage = if back_to_review {
                    Stage::Review
                } else {
                    next.map_or(Stage::Review, |index| Stage::Question {
                        index,
                        back_to_review: false,
                    })
                };
            }
        }
        Action::Prompt
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn form() -> Form {
        Form::parse(&format!("{PREFIX}{}", json!({"questions": [
            {"question": "用哪种来源？", "options":[{"label":"公开搜索（推荐）"}, {"label":"官方 API"}]},
            {"question": "哪些领域？","multiSelect":true,"options":[
                {"label":"科技","recommended":true}, {"label":"商业"},{"label":"社交"}]}
        ]}))).unwrap().unwrap()
    }

    #[test]
    fn single_recommendation_shows_all_options_and_reviews_before_submit() {
        let form = Form::parse(&format!(
            "{PREFIX}{}",
            json!({"questions": [{
                "header":"迁移范围", "question":"要迁移哪些内容？", "options":[
                    {"label":"安全迁移（推荐）", "recommended":true},
                    {"label":"同时试验新功能"}, {"label":"只启用现有开关"}
                ]
            }]})
        ))
        .unwrap()
        .unwrap();
        for zh in [true, false] {
            let mut draft = form.draft();
            let prompt = form.prompt(&draft, zh);
            assert!(prompt.contains("1/1\n要迁移哪些内容？"));
            assert!(prompt.contains(tr(zh, "1. 安全迁移（推荐）", "1. 安全迁移 (recommended)")));
            assert!(prompt.contains("2. 同时试验新功能\n3. 只启用现有开关"));
            assert!(prompt.contains(tr(zh, "按推荐", "recommended")));
            assert_eq!(form.apply(&mut draft, "recommended", zh), Action::Prompt);
            let review = form.prompt(&draft, zh);
            assert!(review.contains("1. 迁移范围 · 安全迁移"));
            assert!(review.contains(tr(zh, "修改 1", "edit 1")));
            assert!(!review.contains(tr(zh, "修改 2", "edit 2")));
            let Action::Invalid(reason) = form.apply(&mut draft, "edit 2", zh) else {
                panic!()
            };
            assert!(reason.contains(tr(zh, "修改 1", "edit 1")));
            assert_eq!(form.apply(&mut draft, "edit 1", zh), Action::Prompt);
            assert_eq!(form.apply(&mut draft, "3", zh), Action::Prompt);
            assert_eq!(
                form.apply(&mut draft, "submit", zh),
                Action::Submit(json!({"answers":[{"selected":[2]}]}).to_string())
            );
        }
        let mut draft = form.draft();
        assert_eq!(form.apply(&mut draft, "2", true), Action::Prompt);
        assert!(form
            .prompt(&draft, true)
            .contains("迁移范围 · 同时试验新功能"));
        let mut draft = form.draft();
        assert_eq!(form.apply(&mut draft, "查看答案", true), Action::Prompt);
        assert!(!form.prompt(&draft, true).contains("修改 2"));
        assert_eq!(form.apply(&mut draft, "continue", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("1/1"));
    }

    #[test]
    fn recommendations_and_review_include_every_question_up_to_the_limit() {
        let questions = (1..=MAX_QUESTIONS).map(|i| json!({
            "question":format!("问题{i}"), "options":[{"label":"甲","recommended":true},{"label":"乙"}]
        })).collect::<Vec<_>>();
        let form = Form::parse(&format!("{PREFIX}{}", json!({"questions":questions})))
            .unwrap()
            .unwrap();
        let mut draft = form.draft();
        let initial = form.prompt(&draft, true);
        assert_eq!(form.apply(&mut draft, "按推荐", true), Action::Prompt);
        let review = form.prompt(&draft, true);
        for i in 1..=MAX_QUESTIONS {
            let row = format!("{i}. 问题{i} · 甲");
            assert!(initial.contains(&row) && review.contains(&row));
        }
        assert_eq!(form.apply(&mut draft, "edit 3", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("3/8"));
        assert_eq!(form.apply(&mut draft, "2", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("3. 问题3 · 乙"));
    }

    #[test]
    fn recommendation_requires_submit_and_can_be_reviewed_and_edited() {
        let form = form();
        let draft = form.draft();
        assert!(form.prompt(&draft, true).contains("推荐方案"));
        let mut draft: Draft =
            serde_json::from_str(&serde_json::to_string(&draft).unwrap()).unwrap();
        assert!(form.validate_draft(&draft));
        assert_eq!(form.apply(&mut draft, "按推荐", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("问卷答案"));
        assert_eq!(form.apply(&mut draft, "修改 ２", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("✓ 1. 科技"));
        assert_eq!(
            form.apply(&mut draft, "科技、3\n自填 每天附带链接", true),
            Action::Prompt
        );
        let Action::Submit(result) = form.apply(&mut draft, "提交", true) else {
            panic!("expected result")
        };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&result).unwrap(),
            json!({"answers":[
                {"selected":[0]}, {"selected":[0,2],"custom":"每天附带链接"}
            ]})
        );
    }

    #[test]
    fn answers_stay_in_draft_when_going_back_or_reopening() {
        let form = form();
        let mut draft = form.draft();
        assert_eq!(form.apply(&mut draft, "逐项选", true), Action::Prompt);
        assert_eq!(form.apply(&mut draft, "第二个", true), Action::Prompt);
        assert_eq!(form.apply(&mut draft, "上一步", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("✓ 2. 官方 API"));
        assert_eq!(form.apply(&mut draft, "查看答案", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("待填写"));
        assert_eq!(form.apply(&mut draft, "提交", true), Action::Prompt);
        assert!(form.prompt(&draft, true).contains("2/2"));
        assert!(matches!(
            form.apply(&mut draft, "1、9", true),
            Action::Invalid(_)
        ));
        assert_eq!(form.apply(&mut draft, "1 2", true), Action::Prompt);
        assert_eq!(
            form.apply(&mut draft, "提交", true),
            Action::Submit(r#"{"answers":[{"selected":[1]},{"selected":[0,1]}]}"#.to_owned())
        );
    }

    #[test]
    fn recommendation_needs_complete_unambiguous_metadata_and_message_is_bounded() {
        let max = json!({"question": "问".repeat(430), "options": (0..MAX_OPTIONS).map(|n| json!({
            "label": format!("{n}{}", "答".repeat(67)), "description": "选".repeat(78),
            "recommended": n < 2
        })).collect::<Vec<_>>()});
        let form = Form::parse(&format!("{PREFIX}{}", json!({"questions": [max]})))
            .unwrap()
            .unwrap();
        let mut draft = form.draft();
        assert!(matches!(draft.stage, Stage::Question { index: 0, .. }));
        assert!(form.prompt(&draft, false).chars().count() <= 1300);
        assert!(matches!(
            form.apply(&mut draft, "recommended", false),
            Action::Invalid(_)
        ));
        assert!(is_command("修改 8"));
        assert!(!is_command("修改代码"));
        assert!(Form::parse(&format!("{PREFIX}{{}}")).is_err());
        assert!(Form::parse("Enter text").unwrap().is_none());
    }
}
