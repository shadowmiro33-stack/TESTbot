/**
 * 개발 전달 티켓 — DB 에서 실패 결과를 읽어 티켓(Markdown)으로 만들고, 실행 완료 알림을 보냅니다.
 * 티켓 본문 형식은 @autohands/shared 의 buildHandoffTicket (순수 로직) 참고.
 */
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { RedmineClient, redmineConfig, type RedmineUpload } from './redmine.js';
import { buildHandoffTicket, buildRunSummaryText, type HandoffHistory, type HandoffStep, type HandoffTicket } from '@autohands/shared';
import { prisma } from './db.js';

/** 사람이 확정한 판정이 있으면 그것을 사용 */
const effective = (r: { result: string; manualResult: string | null }) => r.manualResult ?? r.result;

/** 대시보드 주소 (티켓·알림에 결과 링크를 넣을 때 사용). 예: https://qa.example.com */
const dashboardBase = () => (process.env.PUBLIC_DASHBOARD_URL ?? '').trim().replace(/\/+$/, '');

/** 연결된 Redmine 일감. inherited = 이전 실패에서 등록한 일감을 이어받음(이 결과로는 아직 등록·댓글 안 함) */
export type TrackerLink = { issueId: string; issueUrl: string | null; inherited: boolean };
export type ResultTicket = HandoffTicket & { resultId: string; testCaseId: string; effectiveResult: string; tracker: TrackerLink | null; screenshotPaths: string[] };

const artifactRoot = path.resolve(process.env.ARTIFACT_ROOT ?? './artifacts');
const insideArtifactRoot = (target: string) => {
  const relative = path.relative(artifactRoot, path.resolve(target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

type Sibling = { id: string; result: string; manualResult: string | null; trackerIssueId: string | null; trackerIssueUrl: string | null };
/** at 번째 결과 직전의 연속 실패 구간에서 등록된 일감을 찾음 (같은 문제의 계속) */
function streakIssue(siblings: Sibling[], at: number): { issueId: string; issueUrl: string | null } | null {
  for (let i = at - 1; i >= 0 && effective(siblings[i]!) === 'FAIL'; i--) {
    const s = siblings[i]!;
    if (s.trackerIssueId) return { issueId: s.trackerIssueId, issueUrl: s.trackerIssueUrl };
  }
  return null;
}

export async function buildTicketForResult(resultId: string): Promise<ResultTicket> {
  const r = await prisma.testResult.findUniqueOrThrow({
    where: { id: resultId },
    include: {
      testCase: true,
      artifacts: { where: { type: 'SCREENSHOT' }, select: { id: true, path: true } },
      run: {
        include: {
          environment: { select: { id: true, name: true, webUrl: true, platform: true, appConfig: true, isProduction: true, credentials: { select: { role: true, username: true }, orderBy: { createdAt: 'asc' }, take: 1 } } },
          credential: { select: { role: true, username: true } }
        }
      }
    }
  });

  // 같은 케이스 · 같은 환경의 실행 이력 → 연속 실패 여부와 이후 재검수 결과
  const siblings = await prisma.testResult.findMany({
    where: { testCaseId: r.testCaseId, run: { environmentId: r.run.environmentId } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, result: true, manualResult: true, createdAt: true, trackerIssueId: true, trackerIssueUrl: true, run: { select: { version: true } } }
  });
  const at = siblings.findIndex((s) => s.id === r.id);
  const history: HandoffHistory = { previousFailCount: 0 };
  for (let i = at - 1; i >= 0 && effective(siblings[i]!) === 'FAIL'; i--) {
    history.previousFailCount++;
    history.firstFailedAt = siblings[i]!.createdAt.toISOString();
  }
  for (let i = siblings.length - 1; i > at; i--) {
    const e = effective(siblings[i]!);
    if (e !== 'PASS' && e !== 'FAIL') continue; // 테스트불가·재확인은 재검수 결과로 보지 않음
    history.laterResult = e;
    history.laterAt = siblings[i]!.createdAt.toISOString();
    history.laterVersion = siblings[i]!.run.version ?? undefined;
    break;
  }

  const meta = (r.testCase.metadata ?? {}) as { menuPath?: string[]; item?: string };
  const app = (r.run.environment.appConfig ?? {}) as { appId?: string; deviceName?: string; udid?: string };
  const base = dashboardBase();
  const shots = [...r.artifacts].sort((a, b) => a.path.localeCompare(b.path));
  // 캡처 폴더 이름(…/1440x900/…)에서 화면 크기를 읽음
  const viewport = shots.map((s) => /[\\/](\d{3,4}x\d{3,4})[\\/]/.exec(s.path)?.[1]).find(Boolean);
  const account = r.run.credential ?? r.run.environment.credentials[0] ?? null;

  const ticket = buildHandoffTicket({
    resultId: r.id,
    runId: r.runId,
    caseTitle: r.testCase.title,
    externalId: r.testCase.externalId,
    sheetName: r.testCase.sheetName,
    rowNumber: r.testCase.rowNumber,
    menuPath: meta.menuPath ?? [],
    item: meta.item ?? null,
    severity: r.testCase.severity,
    steps: (Array.isArray(r.testCase.steps) ? r.testCase.steps : []) as unknown as HandoffStep[],
    actual: r.actual,
    reviewerNote: r.manualNote,
    confirmedByHuman: r.manualResult === 'FAIL',
    environment: {
      name: r.run.environment.name,
      url: r.run.environment.webUrl,
      platform: r.run.environment.platform,
      appId: app.appId,
      deviceName: app.deviceName ?? app.udid,
      isProduction: r.run.environment.isProduction
    },
    // 역할·아이디만 전달 (비밀번호는 조회하지 않음)
    account: account ? { role: account.role, username: account.username } : null,
    viewport,
    version: r.run.version,
    executedAt: r.createdAt.toISOString(),
    screenshots: shots.map((s) => (base ? `${base}/api/artifacts/${s.id}/file` : path.basename(s.path))),
    history,
    dashboardUrl: base || null
  });
  const inherited = r.trackerIssueId ? null : streakIssue(siblings, at);
  const tracker: TrackerLink | null = r.trackerIssueId
    ? { issueId: r.trackerIssueId, issueUrl: r.trackerIssueUrl, inherited: false }
    : inherited ? { ...inherited, inherited: true } : null;
  return { ...ticket, resultId: r.id, testCaseId: r.testCaseId, effectiveResult: effective(r), tracker, screenshotPaths: shots.map((s) => s.path) };
}

// ── Redmine 연동 ────────────────────────────────────────────

export const integrations = () => ({ redmine: Boolean(redmineConfig()), slack: Boolean((process.env.SLACK_WEBHOOK_URL ?? '').trim()) });

const MAX_ATTACH = 3;
const MAX_ATTACH_BYTES = 5 * 1024 * 1024;

/**
 * 실패 결과를 Redmine 에 등록합니다.
 * - 이미 등록된 결과면 그대로 반환 (중복 등록 방지)
 * - 같은 조건의 이전 실패에서 등록한 일감이 있으면 새로 만들지 않고 그 일감에 댓글을 답니다
 * - 그 외에는 캡처(최대 3장)를 첨부해 새 일감을 만듭니다
 */
export async function registerTicketToRedmine(resultId: string): Promise<{ issueId: string; issueUrl: string | null; created: boolean }> {
  const cfg = redmineConfig();
  if (!cfg) throw new Error('Redmine 이 설정되지 않았습니다. .env 에 REDMINE_URL, REDMINE_API_KEY, REDMINE_PROJECT_ID 를 넣어 주세요.');
  const ticket = await buildTicketForResult(resultId);
  if (ticket.effectiveResult !== 'FAIL') throw new Error('실패로 판정된 결과만 등록할 수 있습니다.');
  if (ticket.tracker && !ticket.tracker.inherited) return { issueId: ticket.tracker.issueId, issueUrl: ticket.tracker.issueUrl, created: false };

  const client = new RedmineClient(cfg);
  if (ticket.tracker?.inherited) {
    const { issueId } = ticket.tracker;
    await client.addNote(issueId, `같은 조건에서 다시 실패했습니다.\n\n${ticket.markdown}`);
    const issueUrl = client.issueUrl(issueId);
    await prisma.testResult.update({ where: { id: resultId }, data: { trackerIssueId: issueId, trackerIssueUrl: issueUrl } });
    return { issueId, issueUrl, created: false };
  }

  const uploads: RedmineUpload[] = [];
  for (const file of ticket.screenshotPaths.slice(-MAX_ATTACH)) {
    try {
      if (!insideArtifactRoot(file) || !existsSync(file) || statSync(file).size > MAX_ATTACH_BYTES) continue;
      uploads.push(await client.upload(path.basename(file), new Uint8Array(await readFile(file))));
    } catch (error) {
      console.warn(`Redmine 캡처 첨부 실패 (일감은 계속 등록): ${(error as Error).message}`);
    }
  }
  const created = await client.createIssue({ subject: ticket.title, markdown: ticket.markdown, uploads });
  await prisma.testResult.update({ where: { id: resultId }, data: { trackerIssueId: String(created.id), trackerIssueUrl: created.url } });
  return { issueId: String(created.id), issueUrl: created.url, created: true };
}

/**
 * 실행이 끝난 뒤, 이전에 Redmine 에 등록한 문제를 다시 검수한 결과를 그 일감에 댓글로 남깁니다.
 * - 통과 → "재검수 통과" (REDMINE_DONE_STATUS_ID 가 있으면 그 상태로 변경)
 * - 여전히 실패 → "재검수 실패"
 * 새 실패를 자동으로 등록하지는 않습니다 (등록은 사람이 결과 화면에서 누름).
 */
export async function syncTrackerAfterRun(runId: string): Promise<void> {
  const cfg = redmineConfig();
  if (!cfg) return;
  const client = new RedmineClient(cfg);
  const run = await prisma.testRun.findUnique({ where: { id: runId }, select: { environmentId: true, version: true } });
  if (!run) return;
  const results = await prisma.testResult.findMany({ where: { runId, trackerIssueId: null }, select: { id: true, testCaseId: true, result: true, manualResult: true, actual: true } });
  for (const r of results) {
    const verdict = effective(r);
    if (verdict !== 'PASS' && verdict !== 'FAIL') continue;
    try {
      const siblings = await prisma.testResult.findMany({
        where: { testCaseId: r.testCaseId, run: { environmentId: run.environmentId } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, result: true, manualResult: true, trackerIssueId: true, trackerIssueUrl: true }
      });
      const linked = streakIssue(siblings, siblings.findIndex((s) => s.id === r.id));
      if (!linked) continue;
      const version = run.version ? ` (버전 ${run.version})` : '';
      if (verdict === 'PASS') {
        await client.addNote(linked.issueId, `**재검수 통과**${version} — 같은 계정·같은 순서로 다시 실행해 기대 결과를 충족했습니다.`, { close: true });
      } else {
        await client.addNote(linked.issueId, `**재검수 실패**${version} — 같은 조건에서 여전히 실패합니다.\n\n실제 결과: ${(r.actual ?? '').replace(/\s+/g, ' ').slice(0, 500)}`);
      }
      // 같은 결과로 댓글이 두 번 달리지 않도록 연결 기록
      await prisma.testResult.update({ where: { id: r.id }, data: { trackerIssueId: linked.issueId, trackerIssueUrl: linked.issueUrl ?? client.issueUrl(linked.issueId) } });
    } catch (error) {
      console.warn(`Redmine 재검수 기록 실패: ${(error as Error).message}`);
    }
  }
}

/** 실행의 실패(사람 판정 반영) 결과 전체 → 티켓 목록 */
export async function buildTicketsForRun(runId: string): Promise<ResultTicket[]> {
  const fails = await prisma.testResult.findMany({
    where: { runId, OR: [{ result: 'FAIL', manualResult: null }, { manualResult: 'FAIL' }] },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
    take: 300
  });
  const tickets: ResultTicket[] = [];
  for (const f of fails) tickets.push(await buildTicketForResult(f.id));
  return tickets;
}

export function ticketsToMarkdown(tickets: ResultTicket[]): string {
  if (!tickets.length) return '# 개발 전달 티켓\n\n실패 항목이 없습니다.\n';
  const index = tickets.map((t, i) => `${i + 1}. (${t.statusLabel}) ${t.title}`).join('\n');
  return [`# 개발 전달 티켓 ${tickets.length}건`, '', index, '', '---', '', tickets.map((t) => t.markdown).join('\n\n---\n\n'), ''].join('\n');
}

/**
 * 실행이 끝났을 때 Slack 으로 요약을 보냅니다 (SLACK_WEBHOOK_URL 을 설정한 경우에만).
 * 실패해도 실행 결과에는 영향을 주지 않습니다.
 */
export async function notifyRunFinished(runId: string): Promise<void> {
  const url = (process.env.SLACK_WEBHOOK_URL ?? '').trim();
  if (!url) return;
  try {
    // Slack 수신 웹훅 주소만 허용 (다른 주소로 결과가 나가지 않도록)
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'hooks.slack.com') {
      console.warn('SLACK_WEBHOOK_URL 은 https://hooks.slack.com/ 주소만 사용할 수 있습니다. 알림을 건너뜁니다.');
      return;
    }
    const run = await prisma.testRun.findUniqueOrThrow({
      where: { id: runId },
      select: { version: true, project: { select: { name: true } }, environment: { select: { name: true } }, results: { select: { result: true, manualResult: true } } }
    });
    const counts: Record<string, number> = {};
    for (const r of run.results) counts[effective(r)] = (counts[effective(r)] ?? 0) + 1;
    const tickets = (counts.FAIL ?? 0) > 0 ? await buildTicketsForRun(runId) : [];
    const text = buildRunSummaryText({
      projectName: run.project.name,
      environmentName: run.environment.name,
      version: run.version,
      counts,
      failures: tickets.map((t) => ({ title: t.title, status: t.status })),
      dashboardUrl: dashboardBase() || null
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: controller.signal });
      if (!res.ok) console.warn(`Slack 알림 실패: HTTP ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    console.warn(`Slack 알림 실패: ${(error as Error).message}`);
  }
}
