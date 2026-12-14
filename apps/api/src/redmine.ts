/**
 * Redmine 연동 — 개발 전달 티켓을 Redmine 일감으로 등록하고, 재검수 결과를 댓글로 남깁니다.
 *
 * 외부 라이브러리 없이 Redmine REST API 를 직접 호출합니다.
 *   POST /uploads.json        캡처 첨부 (토큰 발급)
 *   POST /issues.json         일감 등록
 *   PUT  /issues/:id.json     댓글(notes) 추가 · 상태 변경
 *
 * 설정(.env): REDMINE_URL, REDMINE_API_KEY, REDMINE_PROJECT_ID 가 모두 있어야 켜집니다.
 * API 키는 서버에서만 쓰고 화면·티켓·로그에 내보내지 않습니다.
 */

export type RedmineConfig = {
  baseUrl: string;
  apiKey: string;
  /** 프로젝트 식별자(영문) 또는 숫자 ID */
  projectId: string;
  trackerId?: number;
  priorityId?: number;
  assignedToId?: number;
  /** 재검수 통과 시 바꿀 상태 ID (비우면 상태는 그대로 두고 댓글만 남김) */
  doneStatusId?: number;
  /** 본문 서식: markdown(기본, Redmine 5 이상 CommonMark) 또는 textile */
  format: 'markdown' | 'textile';
};

const num = (v: string | undefined) => {
  const n = Number((v ?? '').trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

export function redmineConfig(env: Record<string, string | undefined> = process.env): RedmineConfig | null {
  const baseUrl = (env.REDMINE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = (env.REDMINE_API_KEY ?? '').trim();
  const projectId = (env.REDMINE_PROJECT_ID ?? '').trim();
  if (!baseUrl || !apiKey || !projectId) return null;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return {
    baseUrl, apiKey, projectId,
    trackerId: num(env.REDMINE_TRACKER_ID),
    priorityId: num(env.REDMINE_PRIORITY_ID),
    assignedToId: num(env.REDMINE_ASSIGNED_TO_ID),
    doneStatusId: num(env.REDMINE_DONE_STATUS_ID),
    format: (env.REDMINE_TEXT_FORMAT ?? '').trim().toLowerCase() === 'textile' ? 'textile' : 'markdown'
  };
}

/**
 * 티켓 Markdown → Textile (Redmine 서식이 Textile 인 경우).
 * 티켓 본문에 쓰는 문법(제목·굵게·표·목록·인용)만 바꿉니다.
 */
export function markdownToTextile(markdown: string): string {
  const out: string[] = [];
  for (const raw of markdown.split('\n')) {
    let line = raw;
    if (/^\|\s*-{3,}/.test(line)) continue; // 표 구분선(|---|---|)
    if (/^<sub>.*<\/sub>$/.test(line)) line = line.replace(/^<sub>(.*)<\/sub>$/, '$1');
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      out.push(`h${heading[1]!.length}. ${heading[2]}`, '');
      continue;
    }
    line = line.replace(/\*\*(.+?)\*\*/g, '*$1*');
    if (/^\d+\.\s+/.test(line)) line = line.replace(/^\d+\.\s+/, '# ');
    else if (/^-\s+/.test(line)) line = line.replace(/^-\s+/, '* ');
    else if (/^>\s?/.test(line)) line = line.replace(/^>\s?/, 'bq. ');
    else if (/^\|.*\|$/.test(line)) line = line.replace(/\s*\|\s*/g, '|');
    out.push(line);
  }
  return out.join('\n');
}

export type RedmineUpload = { token: string; filename: string; content_type: string };
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class RedmineClient {
  constructor(private readonly cfg: RedmineConfig, private readonly fetchImpl: FetchLike = fetch) {}

  issueUrl(id: number | string) {
    return `${this.cfg.baseUrl}/issues/${id}`;
  }
  body(markdown: string) {
    return this.cfg.format === 'textile' ? markdownToTextile(markdown) : markdown;
  }

  private async call(method: string, pathname: string, init: { json?: unknown; bytes?: Uint8Array } = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await this.fetchImpl(`${this.cfg.baseUrl}${pathname}`, {
        method,
        headers: {
          'X-Redmine-API-Key': this.cfg.apiKey,
          'Content-Type': init.bytes ? 'application/octet-stream' : 'application/json'
        },
        body: init.bytes ? (init.bytes as unknown as BodyInit) : init.json !== undefined ? JSON.stringify(init.json) : undefined,
        signal: controller.signal
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = '';
        try { detail = ((JSON.parse(text) as { errors?: string[] }).errors ?? []).join(', '); } catch { /* 본문이 JSON 이 아님 */ }
        const hint = res.status === 401 ? ' (API 키 확인)' : res.status === 403 ? ' (권한 확인)' : res.status === 404 ? ' (주소·프로젝트·일감 번호 확인)' : '';
        throw new Error(`Redmine 응답 ${res.status}${hint}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
      }
      return res;
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw new Error('Redmine 응답 시간 초과');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 파일 첨부 → 일감 등록 때 쓸 토큰 */
  async upload(filename: string, bytes: Uint8Array, contentType = 'image/png'): Promise<RedmineUpload> {
    const res = await this.call('POST', `/uploads.json?filename=${encodeURIComponent(filename)}`, { bytes });
    const data = (await res.json()) as { upload?: { token?: string } };
    if (!data.upload?.token) throw new Error('Redmine 첨부 토큰을 받지 못했습니다.');
    return { token: data.upload.token, filename, content_type: contentType };
  }

  async createIssue(input: { subject: string; markdown: string; uploads?: RedmineUpload[] }): Promise<{ id: number; url: string }> {
    const issue: Record<string, unknown> = {
      project_id: /^\d+$/.test(this.cfg.projectId) ? Number(this.cfg.projectId) : this.cfg.projectId,
      subject: input.subject.replace(/\s+/g, ' ').trim().slice(0, 255),
      description: this.body(input.markdown)
    };
    if (this.cfg.trackerId) issue.tracker_id = this.cfg.trackerId;
    if (this.cfg.priorityId) issue.priority_id = this.cfg.priorityId;
    if (this.cfg.assignedToId) issue.assigned_to_id = this.cfg.assignedToId;
    if (input.uploads?.length) issue.uploads = input.uploads;
    const res = await this.call('POST', '/issues.json', { json: { issue } });
    const data = (await res.json()) as { issue?: { id?: number } };
    if (!data.issue?.id) throw new Error('Redmine 일감 번호를 받지 못했습니다.');
    return { id: data.issue.id, url: this.issueUrl(data.issue.id) };
  }

  /** 댓글 추가 (close=true 이고 완료 상태가 설정돼 있으면 상태도 변경) */
  async addNote(issueId: string | number, markdown: string, opts: { close?: boolean } = {}): Promise<{ closed: boolean }> {
    const issue: Record<string, unknown> = { notes: this.body(markdown) };
    const closed = Boolean(opts.close && this.cfg.doneStatusId);
    if (closed) issue.status_id = this.cfg.doneStatusId;
    await this.call('PUT', `/issues/${encodeURIComponent(String(issueId))}.json`, { json: { issue } });
    return { closed };
  }
}
