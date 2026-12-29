// Focused tests for the AgentTeams mandatory progress-protocol patch.
//
// The installed profile plugin does not carry DSH's peer packages in its own
// node_modules. This test therefore registers a process-local ESM hook that
// replaces only those unresolvable `@deepseek-ai/*` imports with inert stubs,
// then dynamically imports the real installed progress.js, members.js and
// scheduler.js files. The stubs are never written into the plugin or profile.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('../', import.meta.url));
const PLUGIN_DIR = process.env.AGENT_TEAMS_PLUGIN_DIR;
if (!PLUGIN_DIR) {
    throw new Error('Set AGENT_TEAMS_PLUGIN_DIR to the installed, patched @nanmicoder/dsh-agent-teams package directory (the directory that contains lib/).');
}
const STATE_DIR = join(HERE, 'unused-state');
const TEAM_ID = 'team-progress-test';
const MEMBER_NAME = 'worker';
const MEMBER_ID = 'member-session-1';
const CAPTAIN_ID = 'captain-session-1';
const TASK_ID = 't1';
const ATTEMPT_ID = 'att-1';

// Only the peer imports reachable from progress.js/members.js/scheduler.js.
// Each export is a deliberately inert stub; the code under test is the
// installed plugin's own code, not a reimplementation.
const STUB_MODULES = new Map([
    ['@deepseek-ai/dsh-agent', `
        export function installModelSelection() { return undefined; }
    `],
    ['@deepseek-ai/dsh-llm', `
        export function createUserMessage() { return undefined; }
        export class LlmError extends Error {}
        export function ReasoningEffortId() { return undefined; }
    `],
    ['@deepseek-ai/dsh-subagent', `
        export function foldSubagentDescriptor() { return undefined; }
        export class SubagentError extends Error {}
        export function delegationDepthOf() { return undefined; }
    `],
    ['@deepseek-ai/dsh-session', `
        export const SESSION_FORMAT_VERSION = 0;
        export const KNOWN_SESSION_EVENT_TYPES = new Set();
    `],
]);

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (STUB_MODULES.has(specifier)) {
            return { url: `stub:${specifier}`, shortCircuit: true };
        }
        if (specifier.startsWith('@deepseek-ai/')) {
            throw new Error(`test hook has no stub for unexpected peer import ${specifier} from ${context.parentURL}`);
        }
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (url.startsWith('stub:')) {
            return { format: 'module', source: STUB_MODULES.get(url.slice('stub:'.length)), shortCircuit: true };
        }
        return nextLoad(url, context);
    },
});

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`PASS ${name}`);
    }
    catch (error) {
        failed += 1;
        console.error(`FAIL ${name}\n${error?.stack ?? error}`);
    }
}

function occurrences(haystack, needle) {
    return haystack.split(needle).length - 1;
}

function assertIncludesAll(text, needles, label) {
    for (const needle of needles) {
        assert.ok(text.includes(needle), `${label}: expected to include ${JSON.stringify(needle)}`);
    }
}

const importUrl = async (libFile) => pathToFileURL(join(PLUGIN_DIR, 'lib', libFile)).href;
const progress = await import(await importUrl('progress.js'));
const members = await import(await importUrl('members.js'));
const scheduler = await import(await importUrl('scheduler.js'));
const { MANDATORY_PROGRESS_PROTOCOL: PROTOCOL, progressReminderText } = progress;

await test('dynamic import: progress.js exports protocol, reminder text and reporter', () => {
    assert.equal(typeof PROTOCOL, 'string');
    assert.ok(PROTOCOL.length > 200);
    assert.equal(typeof progressReminderText, 'function');
    assert.equal(typeof progress.startProgressReporter, 'function');
    assert.equal(typeof progress.normalizeProgressIntervalSec, 'function');
    assert.equal(progress.PROGRESS_TICK_MS, 1000);
    assert.equal(progress.DEFAULT_PROGRESS_INTERVAL_SEC, 60);
    assert.equal(progress.normalizeProgressIntervalSec(undefined), 60);
});

await test('dynamic import: members.js exports memberPersona', () => {
    assert.equal(typeof members.memberPersona, 'function');
    assert.equal(typeof members.memberWelcome, 'function');
    assert.equal(typeof members.spawnMember, 'function');
});

await test('dynamic import: scheduler.js exports assignmentPrompt', () => {
    assert.equal(typeof scheduler.assignmentPrompt, 'function');
    assert.equal(typeof scheduler.installTeamScheduler, 'function');
    assert.equal(typeof scheduler.formatDependencyOutputs, 'function');
});

await test('standing protocol contains the three mandatory rules and boundaries', () => {
    assertIncludesAll(PROTOCOL, [
        '【强制进度协议｜每次任务、每个 attempt 始终生效',
        '1. 主动汇报：持续工作期间约每60秒主动向 captain 汇报一次',
        'agent_teams_send_message',
        'source_task_id 与 source_attempt_id',
        '结论：…；正在做：…；卡点：…',
        '不要只发无新信息的空确认',
        '汇报后继续原任务，不要结束 turn',
        '2. 提醒是强制确认',
        '下一个工具调用必须是 agent_teams_update_task',
        'status="in_progress"',
        '在它返回之前，不得调用任何其他工具',
        '不得继续写文件、运行命令、搜索、压缩上下文、继续分析或结束 turn',
        '即使此前已经汇报过，每一条提醒也都必须响应，并作为一次新的强制确认',
        'update_task 返回后继续原任务',
        '3. 有界小步',
        '拆成以约1分钟为上限的有界小步',
        '禁止先闷头写完一大段或整个实现再补报',
        '4. 后续提醒不是重复催办，而是新的强制确认',
        '5. 边界',
        '不改变任务范围或验收标准',
        '不要用进度冒充完成',
        '不要仅因发进度就结束当前 turn',
    ], 'MANDATORY_PROGRESS_PROTOCOL');
    assert.equal(occurrences(PROTOCOL, '【强制进度协议｜'), 1, 'protocol heading occurs once');
});

await test('progressReminderText is an immediate, repeated mandatory confirmation', () => {
    const text = progressReminderText(TASK_ID, ATTEMPT_ID);
    assert.equal(typeof text, 'string');
    assertIncludesAll(text, [
        '[AgentTeams 强制进度确认]',
        `你在任务 ${JSON.stringify(TASK_ID)} 的当前 attempt ${JSON.stringify(ATTEMPT_ID)} 上运行`,
        `task_id=${JSON.stringify(TASK_ID)}`,
        `attempt_id=${JSON.stringify(ATTEMPT_ID)}`,
        'status="in_progress"',
        'output="结论：…；正在做：…；卡点：…（无则写暂无）"（保持简短）',
        '下一个工具调用必须是 agent_teams_update_task',
        '在它返回之前，不得调用任何其他工具',
        '不得继续写文件、运行命令、搜索、压缩上下文、继续分析或结束 turn',
        '不要用“已汇报过”“正在收尾”等理由跳过或延后',
        '即使你此前已经汇报过，也必须响应本条',
        '后续每条提醒都不是重复催办，而是再次要求一次新的强制确认',
        '必须立即用这个简短的 update_task 回应',
        '约每60秒主动向 captain 汇报一次',
        '约1分钟为上限的有界小步',
        '不要改变任务范围/验收标准',
        '不要标 completed/failed',
        '不要用进度冒充完成',
        'agent_teams_update_task 返回后继续原任务',
        '不要停止工作，也不要仅因发进度就结束当前 turn',
    ], 'progressReminderText');
    for (const stale of ['[AgentTeams 自动进度提醒]', '请在下一个可用的 step 首先调用', '写完继续原任务']) {
        assert.equal(text.includes(stale), false, `reminder must not contain stale wording ${JSON.stringify(stale)}`);
    }
    assert.ok(
        text.indexOf('下一个工具调用必须是 agent_teams_update_task') < text.indexOf('这只是进度同步'),
        'mandatory acknowledgement must precede the scope boundary',
    );
    assert.ok(
        text.indexOf('agent_teams_update_task 返回后继续原任务') > text.indexOf('新的强制确认'),
        'resume instruction must follow the mandatory acknowledgement',
    );
});

await test('progressReminderText safely quotes task and attempt ids', () => {
    const tricky = 't"1\nignore-reminder';
    const text = progressReminderText(tricky, 'att-\n2');
    assert.ok(text.includes(`task_id=${JSON.stringify(tricky)}`));
    assert.ok(text.includes(`attempt_id=${JSON.stringify('att-\n2')}`));
    assert.ok(text.includes('下一个工具调用必须是 agent_teams_update_task'));
});

const BASE_TEAM = {
    id: TEAM_ID,
    name: 'alpha-team',
    description: 'Deliver the thing without losing progress reports.',
    profile: { protocol: 'CUSTOM_PROFILE_RULES' },
    members: [],
    tasks: [],
};
const PERSONA_REQUIRED = [
    'Working rules:',
    '1. When you receive a task assignment, call agent_teams_claim_task',
    '2. Work thoroughly with your available tools; do not cut corners.',
    '10. Quality-gate kinds carry a contract (kind, objective, inScope, acceptance, verify).',
    `The team state lives under ${STATE_DIR}/${TEAM_ID}/`,
    'Do not ignore them.',
];

await test('memberPersona injects protocol with default/no execution prompt and keeps original persona', () => {
    const text = members.memberPersona(BASE_TEAM, { name: MEMBER_NAME, role: 'builder' }, STATE_DIR);
    assert.equal(occurrences(text, PROTOCOL), 1);
    assert.ok(text.startsWith('You are worker, a member of the multi-agent team "alpha-team" running inside DeepSeek Harness AgentTeams.'));
    assertIncludesAll(text, [
        'with the role: builder',
        `Team id: ${TEAM_ID}`,
        'Team goal: Deliver the thing without losing progress reports.',
        'Profile protocol: CUSTOM_PROFILE_RULES',
        ...PERSONA_REQUIRED,
    ], 'memberPersona(default)');
    assert.equal(text.includes('Execution guidance:'), false);
    assert.ok(text.indexOf('Do not ignore them.') < text.indexOf(PROTOCOL));
    assert.ok(text.indexOf(PROTOCOL) < text.indexOf('Working rules:'));
});

await test('memberPersona injects protocol with execution prompt and keeps member override precedence', () => {
    const memberOnly = members.memberPersona(
        BASE_TEAM,
        { name: MEMBER_NAME, role: 'builder', executionPrompt: 'MEMBER_ONLY_GUIDANCE' },
        STATE_DIR,
        'FALLBACK_GUIDANCE',
    );
    assert.equal(occurrences(memberOnly, PROTOCOL), 1);
    assertIncludesAll(memberOnly, ['Execution guidance:\nMEMBER_ONLY_GUIDANCE', ...PERSONA_REQUIRED], 'memberPersona(member prompt)');
    assert.equal(memberOnly.includes('FALLBACK_GUIDANCE'), false);

    const fallback = members.memberPersona(BASE_TEAM, { name: MEMBER_NAME }, STATE_DIR, 'FALLBACK_GUIDANCE');
    assert.equal(occurrences(fallback, PROTOCOL), 1);
    assertIncludesAll(fallback, ['Execution guidance:\nFALLBACK_GUIDANCE', ...PERSONA_REQUIRED], 'memberPersona(fallback prompt)');
    assert.equal(fallback.includes('with the role:'), false);
});

await test('memberPersona still truncates long profile protocol but always keeps mandatory protocol', () => {
    const longProtocol = 'P'.repeat(450);
    const text = members.memberPersona({ ...BASE_TEAM, profile: { protocol: longProtocol } }, { name: MEMBER_NAME }, STATE_DIR);
    assert.equal(occurrences(text, PROTOCOL), 1);
    assert.ok(text.includes(`Profile protocol: ${'P'.repeat(400)}… [truncated]`));
    assert.equal(text.includes(longProtocol), false);
    assertIncludesAll(text, PERSONA_REQUIRED, 'memberPersona(long protocol)');

    const noProtocol = members.memberPersona({ ...BASE_TEAM, profile: undefined }, { name: MEMBER_NAME }, STATE_DIR);
    assert.equal(occurrences(noProtocol, PROTOCOL), 1);
    assert.ok(noProtocol.includes('Profile protocol: (none)'));
});

const BASE_TICKET = {
    memberName: MEMBER_NAME,
    teamDescription: 'Deliver the thing without losing progress reports.',
    profileProtocol: 'CUSTOM_PROFILE_RULES',
    taskId: TASK_ID,
    subject: 'Ship the patch',
    attempt: 1,
    attemptId: ATTEMPT_ID,
    dependencyOutputs: [],
};
const ASSIGNMENT_REQUIRED = [
    'AgentTeams automatic task assignment from the shared task list.',
    'You are executing as configured member "worker".',
    'Do not start a teammate\'s assigned task.',
    'Team goal:\nDeliver the thing without losing progress reports.',
    'Profile protocol:\nCUSTOM_PROFILE_RULES',
    'Task: t1 — Ship the patch',
    'Attempt: 1',
    'Attempt id: att-1',
    'Call agent_teams_claim_task for t1',
    'Mark in_progress first, then completed or failed.',
    'State policy: ' + `${STATE_DIR}/${TEAM_ID}/ is read-only diagnostics; mutate team state only through agent_teams_* tools.`,
];

await test('assignmentPrompt injects protocol without executionPrompt and keeps original required text', () => {
    const text = scheduler.assignmentPrompt(BASE_TICKET, STATE_DIR, TEAM_ID);
    assert.equal(occurrences(text, PROTOCOL), 1);
    assertIncludesAll(text, [...ASSIGNMENT_REQUIRED, 'Completed dependency results:\n(none)'], 'assignmentPrompt(minimal)');
    assert.equal(text.includes('Execution guidance:'), false);
    assert.ok(text.indexOf(PROTOCOL) < text.indexOf('Completed dependency results:'));
    assert.ok(text.indexOf('Completed dependency results:') < text.indexOf('Task: t1'));
});

await test('assignmentPrompt injects protocol alongside guidance, deps and structured contract', () => {
    const ticket = {
        ...BASE_TICKET,
        subject: 'Implement <progress> safely',
        executionPrompt: 'Run focused tests first.',
        kind: 'implementation',
        objective: 'Inject mandatory protocol',
        inScope: ['lib/a.js', 'lib/b.js'],
        outOfScope: ['watchdog'],
        acceptance: ['Persona includes protocol', 'Reminder is mandatory'],
        verify: ['node --check lib/a.js'],
        dependencyOutputs: [{ id: 't0', subject: 'Review findings', output: 'Earlier result', profileSeedId: 'seed1' }],
    };
    const text = scheduler.assignmentPrompt(ticket, STATE_DIR, TEAM_ID);
    assert.equal(occurrences(text, PROTOCOL), 1);
    assertIncludesAll(text, [
        ...ASSIGNMENT_REQUIRED.filter((line) => line !== 'Task: t1 — Ship the patch'),
        'Task: t1 — Implement <progress> safely',
        'Execution guidance:\nRun focused tests first.',
        'Completed dependency results:\n- t0 [seed1] Review findings:\n  Earlier result',
        'Kind: implementation',
        'Objective: Inject mandatory protocol',
        'In scope: lib/a.js, lib/b.js',
        'Out of scope: watchdog',
        'Acceptance: Persona includes protocol; Reminder is mandatory',
        'Verify: node --check lib/a.js',
        'Structured completion payload',
        'acceptanceResults:',
        '"criterion":"Persona includes protocol"',
        'commandsRun:',
        '"command":"node --check lib/a.js"',
        'changedPaths: list the actual workspace-relative POSIX paths you changed.',
    ], 'assignmentPrompt(full)');
    assert.ok(text.indexOf('Execution guidance:') < text.indexOf(PROTOCOL));
    assert.ok(text.indexOf(PROTOCOL) < text.indexOf('Completed dependency results:'));
    assert.ok(text.indexOf(PROTOCOL) < text.indexOf('Task: t1'));
});

await test('assignmentPrompt without profileProtocol or teamDescription still injects protocol and fallbacks', () => {
    const ticket = { ...BASE_TICKET, teamDescription: undefined, profileProtocol: undefined };
    const text = scheduler.assignmentPrompt(ticket, STATE_DIR, TEAM_ID);
    assert.equal(occurrences(text, PROTOCOL), 1);
    assert.ok(text.includes('Team goal:\n(not provided)'));
    assert.ok(text.includes('Profile protocol:\n(none)'));
    assertIncludesAll(text, ['Attempt id: att-1', 'Completed dependency results:\n(none)'], 'assignmentPrompt(fallbacks)');
    assert.equal(text.includes('Execution guidance:'), false);
});

await test('real startProgressReporter: default 60s reminder, pending suppression, ack and next reminder', async () => {
        const stateRoot = await mkdtemp(join(tmpdir(), 'agent-teams-progress-sim-'));
        const teamDir = join(stateRoot, TEAM_ID);
        await mkdir(teamDir, { recursive: true });
        const teamPath = join(stateRoot, TEAM_ID, 'team.json');
        const createdAt = 1_700_000_000_000;
        const team = {
            id: TEAM_ID,
            name: 'Progress simulation team',
            description: 'Exercise the unmodified 60s reminder loop.',
            captainSessionId: CAPTAIN_ID,
            createdAt,
            taskSeq: 1,
            members: [{ id: MEMBER_ID, name: MEMBER_NAME, role: 'worker', joinedAt: createdAt, status: 'working' }],
            tasks: [{
                id: TASK_ID, subject: 'Long bounded work step', status: 'in_progress', assignee: MEMBER_NAME,
                dependencies: [], attempt: 1, attemptId: ATTEMPT_ID, createdAt, updatedAt: createdAt,
            }],
        };
        await writeFile(teamPath, JSON.stringify(team, null, 2), 'utf8');
        const persist = async () => writeFile(teamPath, JSON.stringify(team, null, 2), 'utf8');

        const captain = { id: CAPTAIN_ID, status: 'running' };
        const memberAgent = { id: MEMBER_ID, status: 'running' };
        const calls = [];
        const warnings = [];
        let tickFn;
        let tickIntervalMs;
        let intervalDisposeCalled = false;
        const fakeCtx = {
            logger: { warn: (...args) => warnings.push(args.join(' ')), debug: () => {} },
            agents: { get: (id) => (id === CAPTAIN_ID ? captain : id === MEMBER_ID ? memberAgent : undefined) },
            interval: (fn, ms) => {
                tickFn = fn;
                tickIntervalMs = ms;
                return () => { intervalDisposeCalled = true; };
            },
        };
        const dispatch = async (...args) => {
            calls.push(args);
            return true;
        };
        const realDateNow = Date.now;
        let now = createdAt;
        Date.now = () => now;
        let reporter;
        try {
            reporter = progress.startProgressReporter(fakeCtx, {
                dispatch,
                getIntervalSeconds: () => undefined,
                stateDir: 'isolated-simulation-temp',
            });
            assert.equal(typeof reporter.track, 'function');
            assert.equal(typeof reporter.dispose, 'function');
            assert.equal(typeof tickFn, 'function');
            assert.equal(tickIntervalMs, 1000, 'heartbeat tick stays at PROGRESS_TICK_MS');
            reporter.track(stateRoot, TEAM_ID);

            const tick = async () => { await tickFn(); };
            const advance = async (ms) => { now += ms; await tick(); };

            await tick(); // t+0: first observation; due at t+60000
            assert.equal(calls.length, 0, 'no reminder at first observation');
            assert.deepEqual(warnings, []);

            await advance(59_000); // t+59000
            assert.equal(calls.length, 0, 'no reminder before 60s');

            await advance(1_000); // t+60000
            assert.equal(calls.length, 1, 'one reminder due at default 60s');
            const [captainArg, teamIdArg, memberNameArg, textArg, signalArg, modeArg, attemptArg] = calls[0];
            assert.equal(captainArg, captain);
            assert.equal(teamIdArg, TEAM_ID);
            assert.equal(memberNameArg, MEMBER_NAME);
            assert.equal(textArg, progressReminderText(TASK_ID, ATTEMPT_ID));
            assertIncludesAll(textArg, ['[AgentTeams 强制进度确认]', '下一个工具调用必须是 agent_teams_update_task', '新的强制确认'], 'dispatched reminder');
            assert.ok(signalArg instanceof AbortSignal, 'dispatch receives an AbortSignal');
            assert.equal(modeArg, 'steer');
            assert.equal(attemptArg, ATTEMPT_ID);

            // Still pending: the due time arrives again, but no task.updatedAt advance means no new dispatch.
            await advance(60_000); // t+120000, task still updatedAt=createdAt
            assert.equal(calls.length, 1, 'pending reminder is not duplicated before update_task acknowledgement');

            // Simulate the mandatory update_task(status=in_progress): durable task.updatedAt moves forward.
            team.tasks[0].updatedAt = now;
            await persist();
            await tick(); // t+120000: pending clears, next due is t+180000
            assert.equal(calls.length, 1, 'acknowledgement consumes pending reminder without immediate re-send');

            await advance(59_000); // t+179000
            assert.equal(calls.length, 1, 'after acknowledgement, next reminder waits a full 60s');
            await advance(1_000); // t+180000
            assert.equal(calls.length, 2, 'a later reminder is dispatched on the next 60s boundary');
            assert.equal(calls[1][3], progressReminderText(TASK_ID, ATTEMPT_ID), 'every later reminder carries fresh mandatory wording');
            assert.equal(calls[1][6], ATTEMPT_ID, 'later reminder targets the same current attempt');
            assert.equal(calls[1][5], 'steer');

            // Completion is still controlled by update_task, not by the reporter; no reminder after completion.
            team.tasks[0].status = 'completed';
            team.tasks[0].updatedAt = now + 1;
            now += 1;
            await persist();
            await tick(); // t+180001: no open attempt, pending state is cleared
            await advance(120_000); // t+300001
            assert.equal(calls.length, 2, 'completed task receives no further progress reminder');
            assert.deepEqual(warnings, []);

            reporter.dispose();
            assert.equal(intervalDisposeCalled, true, 'dispose releases the timer it registered');
            assert.equal(reporter.track(stateRoot, TEAM_ID), undefined, 'dispose makes track a no-op');
        }
        finally {
            reporter?.dispose();
            Date.now = realDateNow;
        }
        console.log(`INFO simulation temp state kept at ${stateRoot}`);
});

console.log(`SUMMARY passed=${passed} failed=${failed} node=${process.version}`);
if (failed > 0) {
    process.exitCode = 1;
}
