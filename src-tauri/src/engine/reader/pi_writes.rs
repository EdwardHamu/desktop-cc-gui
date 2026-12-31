//! Pi has no safe equivalent of Claude's early newline: a prompt sent
//! during a tool call can be rejected or become part of the wrong run.
//! Never complete a JSON object until the old turn has settled. Pi's JSONL
//! reader also consumes the remaining buffer on EOF, even without LF.
use super::*;
use crate::engine::registry::{FollowupRequest, StdinGuard};
use std::collections::VecDeque;
use std::sync::atomic::Ordering;

const MAX_WRITES: usize = 16;
pub(super) const REPLY_FAILED: &str = "CCGUI_FOLLOWUP_REPLY_FAILED";
const CHANGED: &str = "CCGUI_FOLLOWUP_CHANGED";

type Write = std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), &'static str>> + Send>>;

// Poll only the head. Dropping the reader cancels every unstarted response
// and closes any pipe on which a partial write is possible. No detached task.
#[derive(Default)]
pub(super) struct PiWrites(VecDeque<Write>);

impl PiWrites {
    pub(super) fn pending(&self) -> bool {
        !self.0.is_empty()
    }

    pub(super) fn close(&mut self, ctx: &RunContext, state: &mut TurnState) {
        if self.pending() {
            self.0.clear();
            if !ctx.killed.load(Ordering::SeqCst) && !state.saw_error {
                ctx.dispatch_event(state, EngineEvent::Error(REPLY_FAILED.into()));
            }
        }
    }

    pub(super) fn full(&self) -> bool {
        self.0.len() >= MAX_WRITES
    }

    pub(super) async fn advance(&mut self) -> Option<Result<(), &'static str>> {
        let result = self.0.front_mut()?.await;
        self.0.pop_front();
        Some(result)
    }

    pub(super) fn response(
        &mut self,
        ctx: &RunContext,
        session: Option<String>,
        line: String,
    ) -> Result<(), String> {
        let run = ctx.core.run_id.clone();
        let registry = Arc::clone(&ctx.core.registry);
        let killed = Arc::clone(&ctx.killed);
        let entry = registry.get(&run).ok_or(REPLY_FAILED)?;
        if self.full() || !Arc::ptr_eq(&entry.killed, &killed) || killed.load(Ordering::SeqCst) {
            return Err(REPLY_FAILED.into());
        }
        let stdin = entry.stdin.ok_or(REPLY_FAILED)?;
        self.0.push_back(Box::pin(async move {
            let write = async {
                let guard = Arc::clone(&stdin).lock_owned().await;
                // A denied old request can be queued behind the prompt. It
                // may outlive its run alias but never the original pipe.
                let live = registry
                    .get(&run)
                    .or_else(|| registry.get(session.as_deref()?))
                    .is_some_and(|entry| {
                        !entry.killed.load(Ordering::SeqCst)
                            && entry.stdin.is_some_and(|pipe| Arc::ptr_eq(&pipe, &stdin))
                    });
                if !live || killed.load(Ordering::SeqCst) {
                    return Err(REPLY_FAILED);
                }
                write_line(guard, line).await
            };
            tokio::time::timeout(READER_SETTLE_GRACE, write)
                .await
                .unwrap_or(Err(REPLY_FAILED))
        }));
        Ok(())
    }

    // An automatic callback won after the body started. Complete a read-only
    // state query, not a prompt. The reply can then follow on the same pipe.
    pub(super) fn yield_to_callback(&mut self, request: FollowupRequest, mut staged: Staged) {
        self.0.push_front(Box::pin(async move {
            let result = tokio::time::timeout(
                READER_SETTLE_GRACE,
                staged.write(b"\"id\":\"ccgui-handoff-state\",\"type\":\"get_state\"}\n"),
            )
            .await
            .unwrap_or(Err(REPLY_FAILED));
            if result.is_ok() {
                staged.release();
            }
            let _ = request.reply.send(Err(CHANGED.into()));
            result
        }));
    }

    pub(super) fn commit(&mut self, mut request: FollowupRequest, mut staged: Staged) {
        self.0.push_front(Box::pin(async move {
            let result = if request.reply.is_closed() || request.generation.load(Ordering::SeqCst) {
                Err(CHANGED)
            } else {
                // Pi also parses a final JSON object on EOF without LF. Once
                // the write is attempted even an aborted task cannot retry.
                request.committed.store(true, Ordering::Release);
                let tail = staged.tail;
                tokio::select! {
                    _ = request.reply.closed() => Err(CHANGED),
                    result = tokio::time::timeout(READER_SETTLE_GRACE, staged.write(tail)) => {
                        result.unwrap_or(Err(REPLY_FAILED))
                    }
                }
            };
            if result.is_ok() {
                staged.release();
            }
            let _ = request
                .reply
                .send(result.map(|_| true).map_err(String::from));
            result
        }));
    }
}

// Keep the shared slot empty for the entire partial frame. Drop without
// release (cancellation, error, EOF) closes exactly this process's writer.
pub(super) struct Staged {
    guard: StdinGuard,
    writer: tokio::process::ChildStdin,
    tail: &'static [u8],
}

impl Staged {
    fn take(mut guard: StdinGuard) -> Result<Self, &'static str> {
        let writer = guard.take().ok_or(REPLY_FAILED)?;
        Ok(Self {
            guard,
            writer,
            tail: &[],
        })
    }

    async fn write(&mut self, bytes: &[u8]) -> Result<(), &'static str> {
        self.writer
            .write_all(bytes)
            .await
            .map_err(|_| REPLY_FAILED)?;
        self.writer.flush().await.map_err(|_| REPLY_FAILED)
    }

    fn release(mut self) {
        *self.guard = Some(self.writer);
    }

    pub(super) async fn stage(guard: StdinGuard, line: String) -> Result<Self, &'static str> {
        // The command discriminator is the commit point. Borrow the raw
        // message/images so staging does not decode or re-encode large data.
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Command<'a> {
            #[serde(rename = "type")]
            kind: &'a str,
            id: Option<&'a str>,
            #[serde(borrow)]
            message: Option<&'a serde_json::value::RawValue>,
            #[serde(borrow)]
            images: Option<&'a serde_json::value::RawValue>,
        }
        let cmd: Command<'_> = serde_json::from_str(&line).map_err(|_| CHANGED)?;
        let mut staged = Self::take(guard)?;
        staged.tail = match (cmd.kind, cmd.id) {
            ("prompt", Some("ccgui-prompt")) => b"\"id\":\"ccgui-prompt\",\"type\":\"prompt\"}\n",
            ("compact", Some("ccgui-compact")) => {
                b"\"id\":\"ccgui-compact\",\"type\":\"compact\"}\n"
            }
            ("prompt", None) => b"\"type\":\"prompt\"}\n",
            _ => return Err(CHANGED),
        };
        let prefix = async {
            staged.write(b"{").await?;
            for (field, value) in [("message", cmd.message), ("images", cmd.images)] {
                if let Some(value) = value {
                    staged.write(format!("\"{field}\":").as_bytes()).await?;
                    staged.write(value.get().as_bytes()).await?;
                    staged.write(b",").await?;
                }
            }
            Ok::<(), &'static str>(())
        };
        tokio::time::timeout(READER_SETTLE_GRACE, prefix)
            .await
            .map_err(|_| REPLY_FAILED)??;
        Ok(staged)
    }
}

async fn write_line(guard: StdinGuard, line: String) -> Result<(), &'static str> {
    let mut staged = Staged::take(guard)?;
    staged.write(line.as_bytes()).await?;
    staged.release();
    Ok(())
}
