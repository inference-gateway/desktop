use crate::error::blocking_string;
use crate::markdown_agents::{MarkdownAgent, agent_dir, list_in, parse_agent, valid_agent_name};
use chrono::{DateTime, Local, NaiveDateTime, TimeDelta};
use std::fs::DirEntry;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

/// Under an agents dir, one folder per agent with the versions of its file a
/// later write replaced, named by the local time of that write. The CLI keeps
/// the same layout, so `infer agents revisions` lists these too.
pub(crate) const REVISIONS_DIR: &str = ".revisions";
const REVISIONS_KEPT: usize = 20;
const REVISION_FORMAT: &str = "%Y%m%d-%H%M%S%.3f";

/// One kept version of an agent file: the name the CLI reverts by, where it
/// is, when the write that replaced it happened (RFC 3339) and its size.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct AgentRevision {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) time: String,
    pub(crate) size: u64,
}

fn revisions_dir(dir: &Path, name: &str) -> PathBuf {
    dir.join(REVISIONS_DIR).join(name)
}

fn agent_file(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.md"))
}

/// Copies `<dir>/<name>.md` into its revisions folder before a write replaces
/// it and drops the oldest past the cap. No file to keep is not an error.
pub(crate) fn keep_revision_in(dir: &Path, name: &str) -> Result<Option<PathBuf>, String> {
    let data = match std::fs::read(agent_file(dir, name)) {
        Ok(data) => data,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("reading {name}.md: {e}")),
    };
    let folder = revisions_dir(dir, name);
    std::fs::create_dir_all(&folder).map_err(|e| format!("creating {}: {e}", folder.display()))?;
    let path = free_revision_path(&folder, Local::now());
    std::fs::write(&path, data).map_err(|e| format!("writing {}: {e}", path.display()))?;
    prune_in(dir, name)?;
    Ok(Some(path))
}

/// Names the revision after `at`, stepping forward a millisecond past any
/// revision written in the same one, so none is overwritten.
fn free_revision_path(folder: &Path, mut at: DateTime<Local>) -> PathBuf {
    loop {
        let path = folder.join(format!("{}.md", at.format(REVISION_FORMAT)));
        if !path.exists() {
            return path;
        }
        at += TimeDelta::milliseconds(1);
    }
}

/// The kept versions of `<dir>/<name>.md`, newest first.
pub(crate) fn list_revisions_in(dir: &Path, name: &str) -> Result<Vec<AgentRevision>, String> {
    let folder = revisions_dir(dir, name);
    let entries = match std::fs::read_dir(&folder) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("reading {}: {e}", folder.display())),
    };
    let mut revisions: Vec<AgentRevision> = entries.flatten().filter_map(revision_of).collect();
    revisions.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(revisions)
}

fn revision_of(entry: DirEntry) -> Option<AgentRevision> {
    let file = entry.file_name().into_string().ok()?;
    let stem = file.strip_suffix(".md")?;
    let at = NaiveDateTime::parse_from_str(stem, REVISION_FORMAT)
        .ok()?
        .and_local_timezone(Local)
        .single()?;
    Some(AgentRevision {
        name: stem.to_owned(),
        path: entry.path().display().to_string(),
        time: at.to_rfc3339(),
        size: entry.metadata().ok()?.len(),
    })
}

/// Writes the revision back as `<dir>/<name>.md`, keeping the file it replaces
/// as a revision of its own. No revision name means the newest.
pub(crate) fn revert_in(
    dir: &Path,
    name: &str,
    revision: Option<&str>,
) -> Result<MarkdownAgent, String> {
    let revisions = list_revisions_in(dir, name)?;
    let chosen = revisions
        .iter()
        .find(|r| revision.is_none_or(|wanted| r.name == wanted))
        .ok_or_else(|| format!("no revision kept for {name}"))?;
    let text = std::fs::read_to_string(&chosen.path)
        .map_err(|e| format!("reading {}: {e}", chosen.path))?;
    let target = agent_file(dir, name);
    parse_agent(&target, &text)?;
    keep_revision_in(dir, name)?;
    std::fs::write(&target, text).map_err(|e| format!("writing {}: {e}", target.display()))?;
    list_in(dir)
        .into_iter()
        .find(|agent| agent.name == name)
        .ok_or_else(|| format!("the revision of {name} names another agent"))
}

fn prune_in(dir: &Path, name: &str) -> Result<(), String> {
    for stale in list_revisions_in(dir, name)?
        .into_iter()
        .skip(REVISIONS_KEPT)
    {
        std::fs::remove_file(&stale.path).map_err(|e| format!("removing {}: {e}", stale.path))?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn list_agent_revisions(name: String) -> Result<Vec<AgentRevision>, String> {
    if !valid_agent_name(&name) {
        return Err(format!("invalid agent name: {name}"));
    }
    blocking_string(move || list_revisions_in(&agent_dir(&name), &name)).await
}

#[tauri::command]
pub(crate) async fn revert_agent(
    name: String,
    revision: Option<String>,
) -> Result<MarkdownAgent, String> {
    if !valid_agent_name(&name) {
        return Err(format!("invalid agent name: {name}"));
    }
    blocking_string(move || revert_in(&agent_dir(&name), &name, revision.as_deref())).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    const FIRST: &str = "---\nname: mia\ndescription: first\n---\n\nFirst rules.\n";
    const SECOND: &str = "---\nname: mia\ndescription: second\n---\n\nSecond rules.\n";

    #[test]
    fn a_write_keeps_the_replaced_file_and_a_revert_brings_it_back() {
        let dir = TempDir::new("revisions");
        assert_eq!(keep_revision_in(&dir, "mia").unwrap(), None);

        std::fs::write(agent_file(&dir, "mia"), FIRST).unwrap();
        let kept = keep_revision_in(&dir, "mia").unwrap().unwrap();
        std::fs::write(agent_file(&dir, "mia"), SECOND).unwrap();

        let revisions = list_revisions_in(&dir, "mia").unwrap();
        assert_eq!(revisions.len(), 1);
        assert_eq!(revisions[0].path, kept.display().to_string());
        assert_eq!(revisions[0].size, FIRST.len() as u64);

        let reverted = revert_in(&dir, "mia", None).unwrap();
        assert_eq!(reverted.instructions, "First rules.");
        assert_eq!(
            std::fs::read_to_string(agent_file(&dir, "mia")).unwrap(),
            FIRST
        );
        assert_eq!(list_revisions_in(&dir, "mia").unwrap().len(), 2);
        assert_eq!(
            list_revisions_in(&dir, "mia").unwrap()[0].size,
            SECOND.len() as u64
        );

        assert!(revert_in(&dir, "mia", Some("never")).is_err());
        assert!(revert_in(&dir, "jeff", None).is_err());
    }

    #[test]
    fn revisions_past_the_cap_are_pruned_oldest_first() {
        let dir = TempDir::new("prune");
        let folder = revisions_dir(&dir, "mia");
        std::fs::create_dir_all(&folder).unwrap();
        for i in 0..REVISIONS_KEPT {
            std::fs::write(folder.join(format!("20200101-{i:02}0000.000.md")), "old").unwrap();
        }
        std::fs::write(agent_file(&dir, "mia"), FIRST).unwrap();

        keep_revision_in(&dir, "mia").unwrap();

        let revisions = list_revisions_in(&dir, "mia").unwrap();
        assert_eq!(revisions.len(), REVISIONS_KEPT);
        assert_ne!(revisions.last().unwrap().name, "20200101-000000.000");
    }

    #[test]
    fn a_revision_that_is_not_an_agent_file_is_refused_before_it_is_written() {
        let dir = TempDir::new("invalid");
        let folder = revisions_dir(&dir, "mia");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("20200101-000000.000.md"), "no frontmatter").unwrap();
        std::fs::write(agent_file(&dir, "mia"), FIRST).unwrap();

        assert!(revert_in(&dir, "mia", None).is_err());
        assert_eq!(
            std::fs::read_to_string(agent_file(&dir, "mia")).unwrap(),
            FIRST
        );
    }
}
