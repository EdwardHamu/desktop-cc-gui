use super::*;

use super::pi_writes::{PiWrites, Staged};
use crate::engine::registry::{FollowupInput, FollowupRequest, StdinGuard};

type Stage =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<Staged, &'static str>> + Send>>;

pub(super) enum Frame {
    Idle,
    // No pipe ownership yet. Any stdout/control activity can preempt this
    // wait; a self-started Pi callback invalidates the claim entirely.
    Waiting {
        request: FollowupRequest,
        deadline: tokio::time::Instant,
    },
    PiWriting {
        request: FollowupRequest,
        write: Stage,
        needs_reply: bool,
    },
    PiStaged {
        request: FollowupRequest,
        staged: Staged,
        needs_reply: bool,
    },
    Writing {
        write: std::pin::Pin<Box<dyn std::future::Future<Output = FollowupRequest> + Send>>,
        needs_reply: bool,
    },
    Staged {
        request: FollowupRequest,
        needs_reply: bool,
    },
    // The old turn needs a control response to finish. Only in this case
    // submit the line before switching routes. Never retry a queued line.
    Queued(FollowupRequest),
}

impl Frame {
    pub(super) fn begin(&mut self, request: FollowupRequest) {
        *self = match request.input {
            FollowupInput::Deferred(_) => Frame::Waiting {
                request,
                deadline: tokio::time::Instant::now() + READER_SETTLE_GRACE,
            },
            FollowupInput::Locked(_) => Frame::Writing {
                write: Box::pin(stage_claude_frame(request)),
                needs_reply: false,
            },
            FollowupInput::Restart => Frame::Staged {
                request,
                needs_reply: false,
            },
        };
    }

    pub(super) async fn acquire(&mut self) -> Option<StdinGuard> {
        let Frame::Waiting { request, deadline } = self else {
            unreachable!()
        };
        let FollowupInput::Deferred(stdin) = &request.input else {
            unreachable!()
        };
        tokio::select! {
            guard = Arc::clone(stdin).lock_owned() => Some(guard),
            _ = request.reply.closed() => None,
            _ = tokio::time::sleep_until(*deadline) => None,
        }
    }

    pub(super) fn start_pi(
        &mut self,
        ctx: &mut RunContext,
        state: &mut TurnState,
        guard: Option<StdinGuard>,
    ) {
        let Frame::Waiting { mut request, .. } = std::mem::replace(self, Frame::Idle) else {
            unreachable!()
        };
        let current = ctx.core.registry.get(&ctx.core.run_id);
        let live = current.is_some_and(|entry| {
            Arc::ptr_eq(&entry.killed, &ctx.killed)
                && matches!((&entry.stdin, &request.input),
                    (Some(pipe), FollowupInput::Deferred(expected)) if Arc::ptr_eq(pipe, expected))
        });
        let Some(guard) = guard.filter(|_| live && frame_live(ctx, &request)) else {
            if live
                && state.awaiting_followup
                && !ctx.killed.load(std::sync::atomic::Ordering::SeqCst)
            {
                ctx.core.park_input(state);
            }
            let _ = request.reply.send(Err("CCGUI_FOLLOWUP_CHANGED".into()));
            return;
        };
        let Some(line) = request.payload.take().filter(|_| guard.is_some()) else {
            let _ = request.reply.send(Err("CCGUI_FOLLOWUP_CHANGED".into()));
            ctx.dispatch_event(state, EngineEvent::Error("CCGUI_FOLLOWUP_CHANGED".into()));
            return;
        };
        *self = Frame::PiWriting {
            request,
            write: Box::pin(Staged::stage(guard, line)),
            needs_reply: false,
        };
    }

    pub(super) fn pi_partial(&self) -> bool {
        matches!(self, Frame::PiWriting { .. } | Frame::PiStaged { .. })
    }

    pub(super) async fn stage_pi(&mut self) -> Result<(), &'static str> {
        let Frame::PiWriting { request, write, .. } = self else {
            unreachable!()
        };
        let staged = tokio::select! {
            result = write => result?,
            _ = request.reply.closed() => return Err("CCGUI_FOLLOWUP_CHANGED"),
        };
        let Frame::PiWriting {
            request,
            needs_reply,
            ..
        } = std::mem::replace(self, Frame::Idle)
        else {
            unreachable!()
        };
        *self = Frame::PiStaged {
            request,
            staged,
            needs_reply,
        };
        Ok(())
    }

    pub(super) fn yield_to_callback(&mut self, writes: &mut PiWrites) -> bool {
        if !matches!(self, Frame::PiStaged { needs_reply, .. } if *needs_reply || writes.pending())
        {
            return false;
        }
        let Frame::PiStaged {
            request, staged, ..
        } = std::mem::replace(self, Frame::Idle)
        else {
            unreachable!()
        };
        writes.yield_to_callback(request, staged);
        true
    }

    pub(super) async fn commit_pi(
        &mut self,
        ctx: &mut RunContext,
        state: &mut TurnState,
        writes: &mut PiWrites,
    ) -> Result<(), &'static str> {
        let Frame::PiStaged {
            mut request,
            staged,
            ..
        } = std::mem::replace(self, Frame::Idle)
        else {
            unreachable!()
        };
        if !matches!(
            accept_followup(ctx, state, &mut request, false).await,
            Ok(true)
        ) {
            return Err("CCGUI_FOLLOWUP_CHANGED");
        }
        writes.commit(request, staged);
        Ok(())
    }

    pub(super) async fn prepare(
        &mut self,
        ctx: &RunContext,
        state: &mut TurnState,
        can_commit: bool,
    ) -> bool {
        *self = match std::mem::replace(self, Frame::Idle) {
            Frame::Waiting { request, .. } if !can_commit || !frame_live(ctx, &request) => {
                if can_commit && state.awaiting_followup {
                    ctx.core.park_input(state);
                }
                let _ = request.reply.send(Err("CCGUI_FOLLOWUP_CHANGED".into()));
                Frame::Idle
            }
            Frame::Staged {
                mut request,
                needs_reply: true,
            } if !can_commit && matches!(request.input, FollowupInput::Locked(_)) => {
                if !frame_live(ctx, &request) || !finish_frame(&mut request).await {
                    ctx.dispatch_event(state, EngineEvent::Error("CCGUI_FOLLOWUP_CHANGED".into()));
                    return false;
                }
                Frame::Queued(request)
            }
            other => other,
        };
        true
    }

    pub(super) async fn commit(
        &mut self,
        ctx: &mut RunContext,
        state: &mut TurnState,
        stderr_reset: Option<&StderrReset>,
        queued: bool,
    ) {
        if let Frame::Staged { mut request, .. } | Frame::Queued(mut request) =
            std::mem::replace(self, Frame::Idle)
        {
            if !reset_process_diagnostics(ctx, stderr_reset).await && !queued {
                request.input = FollowupInput::Restart;
            }
            let result = accept_followup(ctx, state, &mut request, queued).await;
            let _ = request.reply.send(result);
        }
    }

    pub(super) fn note_control_request(&mut self, event: &EngineEvent) {
        if matches!(
            event,
            EngineEvent::ControlPermission { .. }
                | EngineEvent::ElicitationDecline { .. }
                | EngineEvent::ControlRequestError { .. }
                | EngineEvent::Question { .. }
        ) {
            if let Frame::Writing { needs_reply, .. }
            | Frame::Staged { needs_reply, .. }
            | Frame::PiWriting { needs_reply, .. }
            | Frame::PiStaged { needs_reply, .. } = self
            {
                *needs_reply = true;
            }
        }
    }
}
