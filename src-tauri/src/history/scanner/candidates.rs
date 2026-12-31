//! Candidate discovery, workspace aliases and the stat signature for the current scan.

use super::Candidate;
use crate::history::discovery::{
    codebuddy_transcripts, codex_candidates, discover_agy, discover_claude, discover_codebuddy_in,
    discover_grok, discover_kimi, discover_minimax, discover_opencode, discover_qoder,
    dsh_candidates, pi_family_candidates,
};
use crate::history::{stat_signature, SessionFile};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::PathBuf;

pub(super) struct ScanInput {
    pub candidates: Vec<Candidate>,
    pub stats: Vec<Option<(i64, i64)>>,
    pub workspaces: Vec<String>,
    pub pi_aliases: std::collections::BTreeMap<String, String>,
    pub accepted: crate::db::AcceptedFrameIndex,
}

/// Share one config snapshot across discovery and cleanup. A disabled engine
/// must not pay for directory walks or have its indexed files probed by GC.
pub(super) fn disabled_engines() -> HashSet<&'static str> {
    let Ok(config) = crate::config::read_config() else {
        // Unreadable config must not silently hide history.
        return HashSet::new();
    };
    crate::config::ENGINES
        .into_iter()
        .filter(|id| {
            config.section(id).and_then(|s| s.current.as_deref())
                == Some(crate::config::DISABLED_PROVIDER_ID)
        })
        .collect()
}

pub(super) fn preflight(
    db: &crate::db::Db,
    disabled: &HashSet<&str>,
) -> Result<(ScanInput, String), String> {
    let workspaces = db.workspace_paths()?;
    let candidates = gather_candidates(&workspaces, db, disabled)?;
    let (accepted, mut accepted_signature) = db.accepted_internal_frame_index()?;
    let mut pi_aliases = std::collections::BTreeMap::new();
    if candidates.iter().any(|c| c.engine == "pi") {
        pi_aliases = crate::workspace_extensions::pi_aliases(db)?;
        pi_aliases.retain(|root, _| !workspaces.contains(root));
        if !pi_aliases.is_empty() {
            // A newly trusted link can make an unchanged transcript visible.
            accepted_signature
                .push_str(&serde_json::to_string(&pi_aliases).map_err(|e| e.to_string())?);
        }
    }
    let (stats, signature) = stat_all(&workspaces, &candidates, &accepted_signature);

    Ok((
        ScanInput {
            candidates,
            stats,
            workspaces,
            pi_aliases,
            accepted,
        },
        signature,
    ))
}

// The first owner discovered for a transcript wins. Windows AGY resolves
// ownership across workspaces, while the other engines enumerate per root.
fn collect_identified(
    candidates: &mut Vec<Candidate>,
    seen_paths: &mut HashSet<PathBuf>,
    files: impl IntoIterator<Item = SessionFile>,
) {
    for file in files {
        if seen_paths.insert(file.file_path.clone()) {
            candidates.push(Candidate {
                engine: file.engine,
                path: file.file_path,
                known_id: Some(file.session_id),
                known_workspace: Some(file.workspace_path),
            });
        }
    }
}

/// Enumerate every candidate session file (filename/index engines use no content).
pub(super) fn gather_candidates(
    workspaces: &[String],
    _db: &crate::db::Db,
    disabled: &HashSet<&str>,
) -> Result<Vec<Candidate>, String> {
    let enabled = |engine: &str| !disabled.contains(engine);
    let mut candidates = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut add_files = |files: Vec<SessionFile>| {
        collect_identified(&mut candidates, &mut seen_paths, files);
    };

    // CodeBuddy project dirs are CLI-private, so attribution needs each
    // transcript's recorded cwd. Its bounded cache reads only new/changed heads,
    // once per file rather than once per workspace.
    let codebuddy = enabled("codebuddy").then(codebuddy_transcripts);
    #[cfg(windows)]
    if enabled("agy") {
        let roots: Vec<_> = workspaces.iter().map(PathBuf::from).collect();
        let mut files = discover_agy(&roots, _db)?;
        files.sort_unstable_by(|a, b| a.session_id.cmp(&b.session_id));
        add_files(files);
    }
    for workspace_path in workspaces {
        let workspace = PathBuf::from(workspace_path);
        if enabled("claude") {
            add_files(discover_claude(&workspace));
        }
        if enabled("kimi") {
            add_files(discover_kimi(&workspace));
        }
        if enabled("grok") {
            add_files(discover_grok(&workspace));
        }
        #[cfg(not(windows))]
        if enabled("agy") {
            add_files(discover_agy(std::slice::from_ref(&workspace)));
        }
        if enabled("minimax") {
            add_files(discover_minimax(&workspace));
        }
        if enabled("qoder") {
            add_files(discover_qoder(
                &workspace,
                crate::engine::qoder::QoderDistribution::Global,
            ));
        }
        if enabled("qoder-cn") {
            add_files(discover_qoder(
                &workspace,
                crate::engine::qoder::QoderDistribution::Cn,
            ));
        }
        if enabled("opencode") {
            add_files(discover_opencode(&workspace));
        }
        if let Some(transcripts) = &codebuddy {
            add_files(discover_codebuddy_in(transcripts, &workspace));
        }
    }
    // Defer directory walks until after the gate, once per enabled engine.
    let head_engines: [(&str, fn() -> Vec<PathBuf>); 4] = [
        ("codex", codex_candidates),
        ("pi", || pi_family_candidates(".pi")),
        ("omp", || pi_family_candidates(".omp")),
        ("dsh", dsh_candidates),
    ];
    for (engine, discover) in head_engines {
        if !enabled(engine) {
            continue;
        }
        for path in discover() {
            if seen_paths.insert(path.clone()) {
                candidates.push(Candidate {
                    engine,
                    path,
                    known_id: None,
                    known_workspace: None,
                });
            }
        }
    }
    Ok(candidates)
}

/// Stat every candidate and fold (path, size, mtime) into one signature. The
/// recorded accepted-frame table signature folds in too: recording a new frame
/// identity changes derived history without touching any session file, and a
/// matching global signature would otherwise skip the scan entirely.
pub(super) fn stat_all(
    workspaces: &[String],
    candidates: &[Candidate],
    accepted_signature: &str,
) -> (Vec<Option<(i64, i64)>>, String) {
    let mut signature_hasher = Sha256::new();
    signature_hasher.update(format!("v{}|", crate::db::CACHE_VERSION).as_bytes());
    signature_hasher.update(accepted_signature.as_bytes());
    signature_hasher.update(b"codex_home=");
    signature_hasher.update(crate::engine::codex_home().to_string_lossy().as_bytes());
    signature_hasher.update(b"|");
    for w in workspaces {
        signature_hasher.update(w.as_bytes());
        signature_hasher.update(b"|");
    }
    let mut stats: Vec<Option<(i64, i64)>> = Vec::with_capacity(candidates.len());
    for cand in candidates {
        let sig = stat_signature(&cand.path);
        if let Some((size, mtime_ms)) = sig {
            signature_hasher.update(cand.path.to_string_lossy().as_bytes());
            signature_hasher.update(size.to_le_bytes());
            signature_hasher.update(mtime_ms.to_le_bytes());
        }
        #[cfg(windows)]
        if cand.engine == "agy" {
            // A changed owner must invalidate the scan even when the DB has
            // the same path, size and mtime (including after upgrading).
            if let Some(workspace) = &cand.known_workspace {
                signature_hasher.update(b"|agy_workspace=");
                signature_hasher.update(workspace.as_bytes());
                signature_hasher.update(b"|");
            }
        }
        if cand.engine == "claude" {
            signature_hasher
                .update(crate::history::claude_sessions::title_signature(&cand.path).as_bytes());
        }
        stats.push(sig);
    }
    (stats, format!("{:x}", signature_hasher.finalize()))
}
