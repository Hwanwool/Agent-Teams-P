/**
 * Periodic member progress reminders for AgentTeams.
 *
 * The reporter is deliberately a thin heartbeat around the plugin's existing
 * internal dispatch closure. It never writes the mailbox itself and never
 * bypasses the team lock, admission rules or attempt capability checks in
 * `dispatchMember`: it only decides when a member with a running, open
 * in-progress attempt is due for a single best-effort steer reminder.
 *
 * Per-attempt state is bounded by the active attempts seen on tracked teams:
 *   { firstSeenAt, nextDueAt, lastSentAt?, pendingSince? }
 * `pendingSince` means a steer was accepted but the task has not been updated
 * since; no further steer is queued for that attempt until `updatedAt` moves
 * past it or the attempt is replaced. Dates are epoch milliseconds.
 * @module dsh-agent-teams/progress
 */
import { isMemberAdmitted, isTeamSuspended, readTeam } from "./state.js";

/** Heartbeat cadence; configuration changes the reminder period, not this tick. */
export const PROGRESS_TICK_MS = 1000;
export const DEFAULT_PROGRESS_INTERVAL_SEC = 60;
export const MIN_PROGRESS_INTERVAL_SEC = 15;
export const MAX_PROGRESS_INTERVAL_SEC = 3600;
/** Upper bound for the member progress projection returned by snapshots. */
export const PROGRESS_TEXT_MAX_CHARS = 300;

/**
 * Standing progress contract injected into every member persona and task
 * assignment. The plugin originally relied on a softer reminder and on the
 * captain remembering to brief each member; long reasoning turns then skipped
 * the reminder without an acknowledgement. Keep this text explicit so every
 * new member and every auto-assignment carries the same enforceable rule.
 */
export const MANDATORY_PROGRESS_PROTOCOL = [
    '【强制进度协议｜每次任务、每个 attempt 始终生效，优先于任何“有空再报/做完再报”的习惯】',
    '1. 主动汇报：持续工作期间约每60秒主动向 captain 汇报一次。用 agent_teams_send_message（to="captain"，带 source_task_id 与 source_attempt_id）发 2–4 行：结论：…；正在做：…；卡点：…（无则写暂无）；下一步：…。主动汇报要说明最新状态，不要只发无新信息的空确认；汇报后继续原任务，不要结束 turn。',
    '2. 提醒是强制确认：收到任何 AgentTeams 自动进度提醒后，你的下一个工具调用必须是 agent_teams_update_task（task_id、当前 attempt_id、status="in_progress"、简短 output="结论：…；正在做：…；卡点：…"）。在它返回之前，不得调用任何其他工具，不得继续写文件、运行命令、搜索、压缩上下文、继续分析或结束 turn。不得以“已汇报过”“刚收到过提醒”“正在收尾”为理由跳过或延后；即使此前已经汇报过，每一条提醒也都必须响应，并作为一次新的强制确认。update_task 返回后继续原任务。',
    '3. 有界小步：把工作拆成以约1分钟为上限的有界小步；禁止先闷头写完一大段或整个实现再补报。无法确认时间时，每完成一个有界小步就立即汇报；不要长时间既不更新任务也不汇报。',
    '4. 后续提醒不是重复催办，而是新的强制确认；不要把它当成“知道了、稍后再报”的例行提示。必须立即用一个简短的 update_task 回应，然后继续原任务。',
    '5. 边界：此协议不改变任务范围或验收标准，也不改变质量门禁。完成或阻塞仍按正常契约用 update_task(status=completed/failed) 加结构化证据收尾；不要用进度冒充完成，不要仅因发进度就结束当前 turn。',
].join('\n');

/**
 * Normalize the owner-configured interval to an integer number of seconds.
 * Missing/non-numeric values fall back to the 60s default; numeric values are
 * clamped to the supported 15..3600 range. The Config schema already rejects
 * out-of-range values at mount, so this is a runtime safety net for the
 * volatile accessor.
 */
export function normalizeProgressIntervalSec(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return DEFAULT_PROGRESS_INTERVAL_SEC;
    return Math.min(MAX_PROGRESS_INTERVAL_SEC, Math.max(MIN_PROGRESS_INTERVAL_SEC, Math.trunc(value)));
}

/** Bound text without splitting a surrogate pair, in UTF-16 code units. */
function clipText(text, maxChars) {
    if (text.length <= maxChars)
        return text;
    let clipped = '';
    let used = 0;
    for (const char of text) {
        if (used + char.length > maxChars)
            break;
        clipped += char;
        used += char.length;
    }
    return clipped;
}

/**
 * Project the newest reportable progress for one member. Only tasks owned by
 * this member whose status is `in_progress` and whose trimmed `output` is
 * non-empty participate. The newest such task wins; text is trimmed and
 * clipped to 300 UTF-16 code units. Returns undefined when there is nothing
 * to show, so snapshot fields stay absent for older clients and quiet members.
 */
export function memberProgressSnapshot(tasks, memberName) {
    if (!Array.isArray(tasks))
        return undefined;
    let selected;
    for (const task of tasks) {
        if (task === null || typeof task !== 'object')
            continue;
        if (task.assignee !== memberName || task.status !== 'in_progress')
            continue;
        if (typeof task.output !== 'string')
            continue;
        const text = task.output.trim();
        if (text === '')
            continue;
        const updatedAt = typeof task.updatedAt === 'number' && Number.isFinite(task.updatedAt) ? task.updatedAt : 0;
        if (selected === undefined || updatedAt > selected.updatedAt)
            selected = { task, text, updatedAt };
    }
    if (selected === undefined)
        return undefined;
    return {
        progressText: clipText(selected.text, PROGRESS_TEXT_MAX_CHARS),
        progressUpdatedAt: selected.updatedAt,
        progressTaskId: selected.task.id,
    };
}

/** Reminder text: a mandatory acknowledgement, never a scope/status change. */
export function progressReminderText(taskId, attemptId) {
    return `[AgentTeams 强制进度确认] 你在任务 ${JSON.stringify(taskId)} 的当前 attempt ${JSON.stringify(attemptId)} 上运行。`
        + `收到本条后，你的下一个工具调用必须是 agent_teams_update_task，task_id=${JSON.stringify(taskId)}，attempt_id=${JSON.stringify(attemptId)}，status="in_progress"，output="结论：…；正在做：…；卡点：…（无则写暂无）"（保持简短）。`
        + '在它返回之前，不得调用任何其他工具，不得继续写文件、运行命令、搜索、压缩上下文、继续分析或结束 turn；不要用“已汇报过”“正在收尾”等理由跳过或延后。'
        + '即使你此前已经汇报过，也必须响应本条：后续每条提醒都不是重复催办，而是再次要求一次新的强制确认；必须立即用这个简短的 update_task 回应。'
        + '请持续按约每60秒主动向 captain 汇报一次，并把工作拆成以约1分钟为上限的有界小步，完成一小步就同步进度。'
        + '这只是进度同步：不要改变任务范围/验收标准，不要标 completed/failed，不要用进度冒充完成。'
        + 'agent_teams_update_task 返回后继续原任务，不要停止工作，也不要仅因发进度就结束当前 turn。';
}

/**
 * Start the single plugin-owned progress reporter.
 *
 * @param ctx - plugin context; needs `interval` (from the injected timer
 *   service), `agents`, `logger`, and normally `effect` for automatic unload
 *   cleanup.
 * @param options.dispatch - the existing internal `dispatchMember` closure.
 * @param options.getIntervalSeconds - reads the live volatile config value.
 * @param options.stateDir - resolved state directory name (diagnostics only;
 *   state is read from each tracked locator's root).
 * @returns `{ track(stateRoot, teamId), dispose() }`.
 */
export function startProgressReporter(ctx, options = {}) {
    const { dispatch, getIntervalSeconds, stateDir } = options;
    if (typeof dispatch !== 'function')
        throw new TypeError('startProgressReporter requires a dispatch function');
    /** locatorKey -> { stateRoot, teamId } */
    const tracked = new Map();
    /** locatorKey -> Map(attemptKey, per-attempt timing state) */
    const statesByLocator = new Map();
    const activeControllers = new Set();
    let disposed = false;
    let ticking = false;
    let timerDispose;

    const warn = (message, error) => {
        try {
            ctx.logger?.warn?.(`agent-teams: ${message}: ${String(error)}`);
        }
        catch {
            // Logging must never break scheduling or teardown.
        }
    };
    const locatorKeyOf = (stateRoot, teamId) => `${stateRoot}\u0000${teamId}`;
    const attemptKeyOf = (member, task) => JSON.stringify([member.id, member.name, task.id, task.attemptId]);
    const forgetLocator = (locatorKey) => {
        tracked.delete(locatorKey);
        statesByLocator.delete(locatorKey);
    };

    /**
     * Register a team locator observed by the scheduler. Idempotent. The key
     * is re-read from disk on every tick; this is only a discovery hint, not
     * an authority on activation, attempts or admission.
     */
    const track = (stateRoot, teamId) => {
        if (disposed)
            return;
        if (typeof stateRoot !== 'string' || stateRoot === '' || typeof teamId !== 'string' || teamId === '')
            return;
        const locatorKey = locatorKeyOf(stateRoot, teamId);
        if (!tracked.has(locatorKey))
            tracked.set(locatorKey, { stateRoot, teamId });
    };

    const readIntervalMs = () => {
        let raw;
        try {
            raw = typeof getIntervalSeconds === 'function' ? getIntervalSeconds() : undefined;
        }
        catch (error) {
            warn('progress interval read failed; using default', error);
            raw = undefined;
        }
        return normalizeProgressIntervalSec(raw) * 1000;
    };

    const isEnoent = (error) => error !== null && typeof error === 'object' && error.code === 'ENOENT';

    const processLocator = async (locatorKey, locator, intervalMs) => {
        let team;
        try {
            team = await readTeam(locator.stateRoot, locator.teamId);
        }
        catch (error) {
            if (isEnoent(error)) {
                forgetLocator(locatorKey);
                return;
            }
            // Transient/unreadable state: keep pending suppression for a retry
            // next tick, but do not advance or send from stale facts.
            warn(`progress state read failed for team ${locator.teamId}${stateDir === undefined ? '' : ` in ${stateDir}`}`, error);
            return;
        }
        if (disposed)
            return;
        if (team === undefined || isTeamSuspended(team) || team.phase === 'staged') {
            // Deleted/archived (undefined), halted, paused, partial or staged:
            // stop tracking and drop all per-attempt state. Resume/re-activation
            // goes through the scheduler's kick hooks and tracks the team again.
            forgetLocator(locatorKey);
            return;
        }
        const tasks = Array.isArray(team.tasks) ? team.tasks : [];
        const members = Array.isArray(team.members) ? team.members : [];
        const membersByName = new Map();
        for (const member of members) {
            if (member === null || typeof member !== 'object' || member.status === 'removed')
                continue;
            if (typeof member.name !== 'string' || member.name === '' || membersByName.has(member.name))
                continue;
            membersByName.set(member.name, member);
        }
        // Keep timing state for every still-open attempt owned by a live
        // member, including attempts whose agent is temporarily not running.
        // Otherwise an accepted-but-unconsumed steer could be forgotten and
        // re-queued when the same attempt is woken again.
        const seen = new Set();
        let hasOpenAttempt = false;
        for (const task of tasks) {
            if (task === null || typeof task !== 'object')
                continue;
            if (task.status !== 'claimed' && task.status !== 'in_progress')
                continue;
            const owner = typeof task.assignee === 'string' ? membersByName.get(task.assignee) : undefined;
            if (owner === undefined)
                continue;
            hasOpenAttempt = true;
            if (typeof task.attemptId === 'string' && task.attemptId !== '')
                seen.add(attemptKeyOf(owner, task));
        }
        let states = statesByLocator.get(locatorKey);

        for (const member of membersByName.values()) {
            if (disposed)
                return;
            if (member.stopping === true)
                continue;
            if (typeof member.id !== 'string' || member.id === '')
                continue;
            if (tasks.some(task => task?.reassigning === true && task.assignee === member.name))
                continue;
            // Re-evaluated every tick against the fresh record; the timer is
            // never a substitute for the dispatch closure's own checks.
            if (!isMemberAdmitted(team, member.name))
                continue;
            let agent;
            try {
                agent = ctx.agents.get(member.id);
            }
            catch (error) {
                warn(`progress agent lookup failed for member ${member.name}`, error);
                continue;
            }
            if (agent?.status !== 'running')
                continue;
            // One reminder at a time: if a member owns several open tasks, use
            // only the most recently updated in-progress attempt with a
            // non-empty capability. The reminder carries that exact pair.
            let task;
            for (const candidate of tasks) {
                if (candidate === null || typeof candidate !== 'object')
                    continue;
                if (candidate.assignee !== member.name || candidate.status !== 'in_progress')
                    continue;
                if (typeof candidate.attemptId !== 'string' || candidate.attemptId === '')
                    continue;
                const candidateUpdatedAt = typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt) ? candidate.updatedAt : 0;
                const selectedUpdatedAt = task === undefined ? -Infinity : (typeof task.updatedAt === 'number' && Number.isFinite(task.updatedAt) ? task.updatedAt : 0);
                if (task === undefined || candidateUpdatedAt > selectedUpdatedAt)
                    task = candidate;
            }
            if (task === undefined)
                continue;
            let captain;
            try {
                captain = ctx.agents.get(team.captainSessionId);
            }
            catch (error) {
                warn(`progress captain lookup failed for team ${team.id}`, error);
                continue;
            }
            if (captain === undefined)
                continue;
            const now = Date.now();
            const attemptKey = attemptKeyOf(member, task);
            let state = states?.get(attemptKey);
            if (state === undefined) {
                // First observation of this running, reportable attempt: due
                // after one full interval, not immediately.
                state = { firstSeenAt: now, nextDueAt: now + intervalMs };
                if (states === undefined) {
                    states = new Map();
                    statesByLocator.set(locatorKey, states);
                }
                states.set(attemptKey, state);
            }
            if (state.pendingSince !== undefined) {
                // An accepted steer is only considered consumed once the task
                // itself is newer than the accepted dispatch. Strict `>` avoids
                // treating a same-millisecond timestamp as acknowledgement.
                const updatedAt = typeof task.updatedAt === 'number' && Number.isFinite(task.updatedAt) ? task.updatedAt : NaN;
                if (updatedAt > state.pendingSince) {
                    delete state.pendingSince;
                    if (state.nextDueAt <= now)
                        state.nextDueAt = now + intervalMs;
                }
            }
            if (state.pendingSince === undefined) {
                // Live interval changes: never schedule sooner than the last
                // accepted/attempted dispatch (or first observation) plus the
                // new period; if the period shrank and the old due is further
                // than one new period away, pull it in to now + new period.
                const baseline = state.lastSentAt ?? state.firstSeenAt;
                const earliestDue = baseline + intervalMs;
                if (state.nextDueAt < earliestDue)
                    state.nextDueAt = earliestDue;
                if (state.nextDueAt - now > intervalMs)
                    state.nextDueAt = now + intervalMs;
            }
            if (state.pendingSince !== undefined || now < state.nextDueAt)
                continue;
            const text = progressReminderText(task.id, task.attemptId);
            const controller = new AbortController();
            activeControllers.add(controller);
            // Capture before awaiting transport: a very fast member can finish
            // its update_task while dispatchMember is still resolving, and
            // that update must count as consumption of this steer.
            const sentAt = Date.now();
            let accepted = false;
            let dispatchError;
            try {
                accepted = await dispatch(captain, team.id, member.name, text, controller.signal, 'steer', task.attemptId);
            }
            catch (error) {
                dispatchError = error;
            }
            finally {
                activeControllers.delete(controller);
            }
            if (disposed)
                return;
            if (dispatchError !== undefined)
                warn(`progress steer failed for member ${member.name} on task ${task.id}`, dispatchError);
            // dispatchMember itself re-checks captain ownership, admission,
            // reassignment and the exact attempt under the team lock, but it
            // deliberately does not own pause/halt policy. Re-read the team
            // after the await so a halt/pause/delete that happened while this
            // steer was in flight stops all further sends in this tick too.
            let current;
            try {
                current = await readTeam(locator.stateRoot, locator.teamId);
            }
            catch (error) {
                if (isEnoent(error)) {
                    forgetLocator(locatorKey);
                    return;
                }
                warn(`progress state re-read failed for team ${locator.teamId}`, error);
                return;
            }
            if (disposed)
                return;
            if (current === undefined || isTeamSuspended(current) || current.phase === 'staged') {
                forgetLocator(locatorKey);
                return;
            }
            const finishedAt = Date.now();
            if (accepted === true) {
                // accepted is transport acceptance, not a read receipt. Keep
                // ready=false via pendingSince until task.updatedAt moves.
                state.lastSentAt = finishedAt;
                state.pendingSince = sentAt;
                state.nextDueAt = finishedAt + intervalMs;
            }
            else {
                // Rejected/failed transport: not pending (nothing was queued),
                // but do not retry every tick; wait one full interval.
                delete state.pendingSince;
                state.lastSentAt = finishedAt;
                state.nextDueAt = finishedAt + intervalMs;
            }
        }

        if (states !== undefined) {
            for (const key of [...states.keys()]) {
                if (!seen.has(key))
                    states.delete(key);
            }
            if (states.size === 0)
                statesByLocator.delete(locatorKey);
        }
        // Terminal team (no open owned attempts): stop re-reading until a
        // later scheduler kick tracks it again for new work.
        if (!hasOpenAttempt)
            tracked.delete(locatorKey);
    };

    const tick = async () => {
        if (disposed || ticking)
            return;
        ticking = true;
        try {
            const intervalMs = readIntervalMs();
            for (const [locatorKey, locator] of [...tracked.entries()]) {
                if (disposed)
                    break;
                if (!tracked.has(locatorKey))
                    continue;
                try {
                    await processLocator(locatorKey, locator, intervalMs);
                }
                catch (error) {
                    // Isolate locators: one corrupt/adversarial record or a
                    // weird dispatch failure never stops the heartbeat or
                    // rejects the timer callback.
                    warn(`progress check failed for team ${locator.teamId}`, error);
                }
            }
        }
        catch (error) {
            warn('progress tick failed', error);
        }
        finally {
            ticking = false;
        }
    };

    const shutdown = (clearTimer) => {
        if (disposed)
            return;
        disposed = true;
        if (clearTimer) {
            const disposer = timerDispose;
            timerDispose = undefined;
            try {
                disposer?.();
            }
            catch (error) {
                warn('progress timer dispose failed', error);
            }
        }
        for (const controller of activeControllers) {
            try {
                controller.abort();
            }
            catch {
                // Already aborted/disposed.
            }
        }
        activeControllers.clear();
        tracked.clear();
        statesByLocator.clear();
    };
    const dispose = () => shutdown(true);

    // TimerService.interval registers through ctx.effect and returns its
    // disposer. The callback returns the guarded tick promise so callers/tests
    // can observe completion; Node's timer ignores the return value. The
    // catch is a final backstop against unhandled rejections.
    timerDispose = ctx.interval(() => tick().catch((error) => {
        warn('progress tick rejected', error);
    }), PROGRESS_TICK_MS);
    // Plugin unload disposes this effect (and the interval effect) with the
    // owning fiber. Mark disposed, abort an in-flight steer delivery and drop
    // maps even when nobody called the returned dispose() explicitly.
    if (typeof ctx.effect === 'function') {
        try {
            ctx.effect(() => () => {
                shutdown(false);
            }, 'agent-teams: progress reporter');
        }
        catch (error) {
            warn('progress effect registration failed', error);
        }
    }
    return { track, dispose };
}
