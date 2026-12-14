import { describe, expect, it } from 'vitest';
import { buildHandoffTicket, buildRunSummaryText, expectedLines, handoffStatus, stepToText } from './handoff.js';

const base = {
  resultId: 'r1', runId: 'run1', caseTitle: 'MY-0023 닉네임 변경', externalId: 'MY-0023', sheetName: '마이페이지', rowNumber: 41,
  menuPath: ['마이페이지', '프로필 편집'], item: '"저장되었습니다" 문구 노출', severity: 'HIGH',
  steps: [
    { order: 1, action: 'navigate', value: 'https://qa.example.com' },
    { order: 2, action: 'tapText', value: '마이페이지', metadata: { phase: 'navigate' } },
    { order: 3, action: 'fillText', value: '닉네임', metadata: { phase: 'navigate', data: '테스터01' } },
    { order: 4, action: 'assertTextVisible', value: '저장되었습니다', metadata: { phase: 'verify', strength: 'strong' } }
  ],
  actual: "검증 실패: '저장되었습니다' 이(가) 화면에 보이지 않습니다",
  environment: { name: '스테이징', url: 'https://qa.example.com', platform: 'PC_WEB' },
  account: { role: '일반 사용자', username: 'qa_tester' }, viewport: '1440x900', version: 'v1.4.2', executedAt: '2026-12-14T01:02:03.000Z',
  screenshots: ['01.png']
};

describe('개발 전달 티켓', () => {
  it('재현 조건·순서·기대·실제·재검수 방법이 모두 들어간다', () => {
    const t = buildHandoffTicket(base);
    expect(t.title).toBe('[QA] MY-0023 닉네임 변경');
    expect(t.status).toBe('NEW');
    for (const part of ['## 재현 조건', '## 재현 순서', '## 기대 결과', '## 실제 결과', '## 캡처', '## 재검수 방법', '1440x900', 'v1.4.2', 'qa_tester', '마이페이지 › 마이페이지 › 프로필 편집', '41행'])
      expect(t.markdown).toContain(part);
    // 검증 단계는 재현 순서가 아니라 기대 결과로
    expect(t.markdown).toContain('3. 「닉네임」 칸에 "테스터01" 을(를) 입력한다');
    expect(t.markdown).not.toContain('4. "저장되었습니다"');
    expect(t.markdown).toContain('"저장되었습니다" 이(가) 화면에 보여야 함');
  });
  it('비밀번호 같은 값은 입력을 받지 않으므로 티켓에 나오지 않는다', () => {
    const t = buildHandoffTicket({ ...base, account: { role: '관리자', username: 'admin', ...({ password: 'secret!' } as object) } });
    expect(t.markdown).not.toContain('secret!');
  });
  it('배포 버전이 없으면 없다고 적는다', () => {
    expect(buildHandoffTicket({ ...base, version: null }).markdown).toContain('기록 없음');
  });
  it('상태: 신규 / 계속 발생 / 재검수 통과 / 재검수 실패', () => {
    expect(handoffStatus(undefined)).toBe('NEW');
    expect(handoffStatus({ previousFailCount: 2 })).toBe('RECURRING');
    expect(handoffStatus({ previousFailCount: 2, laterResult: 'PASS' })).toBe('FIXED_VERIFIED');
    expect(handoffStatus({ previousFailCount: 0, laterResult: 'FAIL' })).toBe('STILL_FAILING');
    expect(buildHandoffTicket({ ...base, history: { previousFailCount: 2, firstFailedAt: '2026-12-10T00:00:00Z' } }).markdown).toContain('연속 3회째');
    expect(buildHandoffTicket({ ...base, history: { previousFailCount: 0, laterResult: 'PASS', laterAt: '2026-12-15T00:00:00Z', laterVersion: 'v1.4.3' } }).markdown).toContain('버전 v1.4.3');
  });
  it('표를 깨는 문자를 정리한다', () => {
    const t = buildHandoffTicket({ ...base, actual: 'a | b\nc' });
    expect(t.markdown).toContain('a / b c');
  });
  it('단계 문장', () => {
    expect(stepToText({ action: 'goBack' })).toBe('뒤로 가기를 누른다');
    expect(stepToText({ action: 'assertTextVisible', value: '오류', metadata: { negate: true } })).toBe('"오류" 이(가) 보이지 않는지 확인한다');
    expect(expectedLines({ item: null, steps: [] })).toEqual([]);
  });
  it('실행 요약 문구', () => {
    const s = buildRunSummaryText({ projectName: 'P', environmentName: '스테이징', version: 'v1', counts: { PASS: 8, FAIL: 1, FLAKY: 1 }, failures: [{ title: '[QA] A', status: 'RECURRING' }], dashboardUrl: 'https://x' });
    expect(s).toContain('통과 8 · 실패 1 · 재확인 1 · 테스트불가 0');
    expect(s).toContain('(계속 발생) [QA] A');
  });
});
