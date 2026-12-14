/**
 * 개발 전달 티켓 (QA → 개발 핸드오프)
 *
 * 실패한 결과 하나를 "개발자가 그대로 재현하고, 고친 뒤 같은 조건으로 다시 검수할 수 있는" 티켓으로 만듭니다.
 * 캡처 한 장만 넘기면 화면 너비·계정·데이터·조작 순서를 다시 맞추느라 왕복이 생기므로,
 * 티켓에 항상 ① 재현 조건 ② 재현 순서 ③ 기대 결과 ④ 실제 결과 ⑤ 캡처 ⑥ 재검수 방법·통과 기준을 함께 남깁니다.
 *
 * 엑셀·DB 와 무관한 순수 로직입니다 (Jira·Slack 에 붙여 넣을 수 있는 Markdown 생성).
 */

export type HandoffStep = { order?: number; action: string; selector?: string; value?: unknown; metadata?: Record<string, unknown> };

export type HandoffHistory = {
  /** 이 결과 직전까지 연속으로 실패한 횟수 (이번 실패 제외) */
  previousFailCount: number;
  /** 연속 실패가 처음 시작된 시각 (없으면 이번이 최초) */
  firstFailedAt?: string;
  /** 이 결과 이후 같은 조건으로 다시 실행한 가장 최근 판정 */
  laterResult?: 'PASS' | 'FAIL' | 'OTHER';
  laterAt?: string;
  laterVersion?: string;
};

export type HandoffInput = {
  resultId: string;
  runId: string;
  caseTitle: string;
  externalId?: string | null;
  sheetName?: string | null;
  rowNumber?: number | null;
  menuPath?: string[];
  /** 시트의 "테스트 항목" 원문 (기대 동작) */
  item?: string | null;
  severity?: string | null;
  steps: HandoffStep[];
  actual?: string | null;
  /** 사람이 확정하며 남긴 메모 */
  reviewerNote?: string | null;
  /** 사람이 실패로 확정했는지 */
  confirmedByHuman?: boolean;
  environment: { name: string; url?: string | null; platform: string; appId?: string | null; deviceName?: string | null; isProduction?: boolean };
  /** 계정 역할·아이디만 (비밀번호는 절대 넣지 않음) */
  account?: { role?: string | null; username?: string | null } | null;
  viewport?: string | null;
  /** 배포 버전·빌드 번호 (실행할 때 입력) */
  version?: string | null;
  executedAt: string;
  screenshots?: string[];
  history?: HandoffHistory;
  /** 대시보드 주소 (있으면 결과 링크를 넣음) */
  dashboardUrl?: string | null;
};

export type HandoffStatus = 'NEW' | 'RECURRING' | 'FIXED_VERIFIED' | 'STILL_FAILING';
export const HANDOFF_STATUS_LABEL: Record<HandoffStatus, string> = {
  NEW: '신규',
  RECURRING: '계속 발생',
  FIXED_VERIFIED: '재검수 통과',
  STILL_FAILING: '재검수 실패'
};

export type HandoffTicket = { title: string; status: HandoffStatus; statusLabel: string; markdown: string };

const PLATFORM_LABEL: Record<string, string> = {
  PC_WEB: 'PC 웹', RESPONSIVE_WEB: '모바일 웹', BACK_OFFICE: '관리자(백오피스) 웹', ANDROID: 'Android 앱', IOS: 'iOS 앱'
};

const text = (v: unknown) => (v === null || v === undefined ? '' : String(v)).replace(/\s+/g, ' ').trim();

/** 실행 단계 하나를 사람이 따라 할 수 있는 문장으로 */
export function stepToText(step: HandoffStep): string {
  const value = text(step.value);
  const meta = step.metadata ?? {};
  const target = value || text(step.selector);
  switch (step.action) {
    case 'navigate': return `${value} 주소로 이동한다`;
    case 'tapText': return `「${value}」 을(를) 누른다`;
    case 'click': return `${text(meta.label) ? `「${text(meta.label)}」` : target} 을(를) 클릭한다`;
    case 'fillText': return `「${value}」 칸에 "${text(meta.data)}" 을(를) 입력한다`;
    case 'input': return `${text(meta.label) ? `「${text(meta.label)}」` : text(step.selector)} 칸에 "${value}" 을(를) 입력한다`;
    case 'select': return `${text(step.selector)} 에서 "${value}" 을(를) 선택한다`;
    case 'check': return `${text(step.selector)} 을(를) 체크한다`;
    case 'upload': return `${text(step.selector)} 에 파일을 첨부한다`;
    case 'wait': return `${Math.round(Number(step.value) / 100) / 10 || 1}초 기다린다`;
    case 'goBack': return '뒤로 가기를 누른다';
    case 'assertTextVisible':
      return meta.negate ? `"${value}" 이(가) 보이지 않는지 확인한다` : `"${value}" 이(가) 보이는지 확인한다`;
    case 'assertText': return `${text(step.selector)} 의 문구가 "${value}" 인지 확인한다`;
    case 'assertVisible': return `${target} 이(가) 보이는지 확인한다`;
    case 'assertHidden': return `${target} 이(가) 보이지 않는지 확인한다`;
    case 'assertUrl': return `주소가 ${value} 인지 확인한다`;
    case 'assertStatus': return `응답 상태가 ${value} 인지 확인한다`;
    case 'assertInvalid': return `${text(step.selector)} 입력값이 오류로 표시되는지 확인한다`;
    case 'assertValid': return `${text(step.selector)} 입력값이 정상으로 처리되는지 확인한다`;
    case 'assertValueLength': return `${text(step.selector)} 입력 길이를 확인한다`;
    case 'manualCheck': return `(사람 확인) ${value}`;
    default: return `${step.action} ${target}`.trim();
  }
}

/** 기대 결과 문장들: 시트의 테스트 항목 + 검증 단계에서 뽑은 통과 기준 */
export function expectedLines(input: Pick<HandoffInput, 'item' | 'steps'>): string[] {
  const lines: string[] = [];
  const item = text(input.item);
  if (item) lines.push(item);
  for (const s of input.steps) {
    if ((s.metadata ?? {}).phase !== 'verify' || s.action !== 'assertTextVisible') continue;
    const v = text(s.value);
    if (!v) continue;
    lines.push((s.metadata ?? {}).negate ? `"${v}" 이(가) 화면에 보이지 않아야 함` : `"${v}" 이(가) 화면에 보여야 함`);
  }
  return [...new Set(lines)];
}

export function handoffStatus(history?: HandoffHistory): HandoffStatus {
  if (history?.laterResult === 'PASS') return 'FIXED_VERIFIED';
  if (history?.laterResult === 'FAIL') return 'STILL_FAILING';
  if ((history?.previousFailCount ?? 0) > 0) return 'RECURRING';
  return 'NEW';
}

const day = (iso?: string) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');
/** Markdown 표·목록을 깨는 문자 정리 */
const md = (s: string) => s.replace(/\r?\n+/g, ' ').replace(/\|/g, '/').trim();

export function buildHandoffTicket(input: HandoffInput): HandoffTicket {
  const status = handoffStatus(input.history);
  const where = [input.sheetName, ...(input.menuPath ?? [])].map(text).filter(Boolean).join(' › ');
  const id = text(input.externalId);
  const rawTitle = text(input.caseTitle);
  const titleBody = id && rawTitle.startsWith(id) ? rawTitle : [id, rawTitle].filter(Boolean).join(' ');
  const title = `[QA] ${titleBody}`.slice(0, 160);

  const env = input.environment;
  const cond: Array<[string, string]> = [
    ['환경', `${text(env.name)}${env.isProduction ? ' (운영)' : ''}`],
    ['대상', PLATFORM_LABEL[env.platform] ?? env.platform]
  ];
  if (text(env.url)) cond.push(['주소', text(env.url)]);
  if (text(env.appId)) cond.push(['앱', text(env.appId)]);
  if (text(env.deviceName)) cond.push(['기기', text(env.deviceName)]);
  if (text(input.viewport)) cond.push(['화면 크기', text(input.viewport)]);
  if (input.account && (text(input.account.role) || text(input.account.username)))
    cond.push(['계정', [text(input.account.role), text(input.account.username)].filter(Boolean).join(' / ')]);
  cond.push(['배포 버전', text(input.version) || '기록 없음 (실행할 때 "배포 버전"을 적으면 남습니다)']);
  if (where) cond.push(['위치', where]);
  if (input.sheetName && input.rowNumber) cond.push(['시트 행', `${text(input.sheetName)} ${input.rowNumber}행`]);
  cond.push(['실행 시각', day(input.executedAt)]);

  const steps = input.steps.filter((s) => (s.metadata ?? {}).phase !== 'verify' || s.action === 'manualCheck');
  const expected = expectedLines(input);
  const h = input.history;

  const out: string[] = [];
  out.push(`# ${title}`, '');
  const meta = [`상태: **${HANDOFF_STATUS_LABEL[status]}**`];
  if (text(input.severity)) meta.push(`심각도: ${text(input.severity)}`);
  meta.push(input.confirmedByHuman ? '판정: 사람이 실패로 확정' : '판정: 자동 실패');
  out.push(meta.join(' · '), '');
  if (status === 'RECURRING' && h) out.push(`> 같은 조건에서 연속 ${h.previousFailCount + 1}회째 실패입니다${h.firstFailedAt ? ` (최초 ${day(h.firstFailedAt)})` : ''}. 새 이슈가 아니라 기존 이슈의 계속입니다.`, '');
  if (status === 'FIXED_VERIFIED' && h) out.push(`> 이후 같은 조건으로 다시 실행해 **통과**했습니다 (${day(h.laterAt)}${text(h.laterVersion) ? `, 버전 ${text(h.laterVersion)}` : ''}). 완료 처리해도 됩니다.`, '');
  if (status === 'STILL_FAILING' && h) out.push(`> 이후 같은 조건으로 다시 실행했지만 **여전히 실패**입니다 (${day(h.laterAt)}${text(h.laterVersion) ? `, 버전 ${text(h.laterVersion)}` : ''}).`, '');

  out.push('## 재현 조건', '', '| 항목 | 값 |', '|---|---|');
  for (const [k, v] of cond) out.push(`| ${k} | ${md(v)} |`);
  out.push('');

  out.push('## 재현 순서', '');
  if (steps.length) steps.forEach((s, i) => out.push(`${i + 1}. ${md(stepToText(s))}`));
  else out.push('(기록된 조작 단계가 없습니다)');
  out.push('');

  out.push('## 기대 결과', '');
  if (expected.length) expected.forEach((e) => out.push(`- ${md(e)}`));
  else out.push('- (기대 결과가 기록되지 않았습니다 — 기획 문서 확인 필요)');
  out.push('');

  out.push('## 실제 결과', '');
  out.push(text(input.actual) ? md(text(input.actual)) : '(기록 없음)');
  if (text(input.reviewerNote)) out.push('', `검수자 메모: ${md(text(input.reviewerNote))}`);
  out.push('');

  if (input.screenshots?.length) {
    out.push('## 캡처', '');
    input.screenshots.forEach((s) => out.push(`- ${s}`));
    out.push('');
  }

  out.push('## 재검수 방법', '');
  out.push('1. 수정본을 같은 환경에 배포합니다.');
  out.push('2. 대시보드에서 이 실행의 「FAIL 재테스트」를 누릅니다 (배포 버전을 함께 적어 주세요).');
  out.push('3. 같은 계정·같은 순서로 다시 실행되고, 위 기대 결과를 충족하면 이 티켓은 「재검수 통과」로 바뀝니다.');
  out.push('');
  if (text(input.dashboardUrl)) out.push(`결과 보기: ${text(input.dashboardUrl)}`, '');
  out.push(`<sub>AUTOHANDS QA · 실행 ${input.runId} · 결과 ${input.resultId}</sub>`);

  return { title, status, statusLabel: HANDOFF_STATUS_LABEL[status], markdown: out.join('\n') };
}

/** 실행 요약 메시지 (Slack 등 알림용 일반 텍스트) */
export function buildRunSummaryText(input: {
  projectName: string; environmentName: string; version?: string | null;
  counts: Record<string, number>; failures: Array<{ title: string; status: HandoffStatus }>; dashboardUrl?: string | null;
}): string {
  const c = input.counts;
  const n = (k: string) => c[k] ?? 0;
  const lines = [
    `[AUTOHANDS QA] ${input.projectName} · ${input.environmentName}${text(input.version) ? ` · 버전 ${text(input.version)}` : ''}`,
    `통과 ${n('PASS')} · 실패 ${n('FAIL')} · 재확인 ${n('REQUIREMENT_CHECK') + n('FLAKY')} · 테스트불가 ${n('SKIP') + n('BLOCKED')}`
  ];
  if (input.failures.length) {
    lines.push('', '실패 항목');
    input.failures.slice(0, 10).forEach((f) => lines.push(`• (${HANDOFF_STATUS_LABEL[f.status]}) ${f.title}`));
    if (input.failures.length > 10) lines.push(`…외 ${input.failures.length - 10}건`);
  } else {
    lines.push('', '실패 항목이 없습니다.');
  }
  if (text(input.dashboardUrl)) lines.push('', `결과: ${text(input.dashboardUrl)}`);
  return lines.join('\n');
}
